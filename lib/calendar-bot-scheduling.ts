import { and, eq, inArray, isNull, not, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { meetings } from "@/db/schema";
import { buildAppUrl } from "@/lib/meeting-links";
import {
  getMeetingBotMetadata,
  getCalendarMeetingBotProfile,
  getTeamBotProfile,
  getMeetingBotRecallCreateInput,
  getMeetingBotRecallUpdateInput,
} from "@/lib/meeting-bot-profile";
import {
  retireRecallCalendarEventBot,
  retireScheduledRecallBot,
} from "@/lib/meeting-bot-retirement";
import {
  deleteRecallCalendarEventBot,
  deleteScheduledRecallBot,
  scheduleRecallCalendarEventBot,
  scheduleRecallBot,
  updateScheduledRecallBot,
} from "@/lib/vendors/recall";
import { assertWorkspaceHasProviderCredit } from "@/lib/provider-credit";
import {
  type ExistingMeeting,
  type SyncedCalendarEvent,
  getCalendarAttendeeEmails,
  isCalendarOccurrenceActiveOrUpcoming,
} from "@/lib/calendar-event-matching";

type RecallBotResponse = {
  id?: unknown;
  bots?: Array<{
    bot_id?: unknown;
    deduplication_key?: unknown;
  }>;
};

export type ScheduledRecallBot = {
  cleanup:
    | {
        botId?: string;
        calendarEventId: string;
        kind: "calendar_event";
      }
    | {
        botId: string;
        kind: "scheduled_bot";
      }
    | null;
  response: RecallBotResponse;
};

type CalendarBotRemoval = {
  meeting: ExistingMeeting;
  durableBotCleanup?: boolean;
  recallCalendarEventId?: string | null;
  calendarEventDeleted?: boolean;
};

// Selecting a meeting on the recorder does not change its scheduled status.
// A failed transcription can also have recoverable media without a Recall ID.
export const calendarRecordingWork = sql<boolean>`(
  exists (select 1 from local_recording_attempts a where a.meeting_id = meetings.id
    and (a.attempt_state in ('sealed', 'uploading', 'uploaded', 'completed')
      or (a.attempt_state = 'started' and a.expires_at > now())))
  or exists (select 1 from transcript_jobs j where j.meeting_id = meetings.id)
  or exists (select 1 from recordings r where r.meeting_id = meetings.id)
)`;

// A displaced bot can report its exit during the vendor call. Other
// callbacks or a concurrent sync must keep their recording and bot identity.
export function unchangedCalendarSchedule(
  meeting: Pick<ExistingMeeting, "id" | "recallBotId" | "status">,
  allowBotExit = false,
) {
  return and(
    eq(meetings.id, meeting.id),
    meeting.recallBotId
      ? eq(meetings.recallBotId, meeting.recallBotId)
      : isNull(meetings.recallBotId),
    isNull(meetings.recallRecordingId),
    not(calendarRecordingWork),
    allowBotExit && meeting.status === "scheduled" && meeting.recallBotId
      ? inArray(meetings.status, ["scheduled", "missed", "failed"])
      : eq(meetings.status, meeting.status),
  );
}

export async function removeCalendarMeetingBot(input: CalendarBotRemoval) {
  const { meeting, recallCalendarEventId } = input;
  const botId = meeting.recallBotId;
  if (!botId) return;
  if (meeting.meetingUrlSource === "manual") {
    return retireScheduledRecallBot(botId);
  }
  if (input.durableBotCleanup && !input.calendarEventDeleted) {
    return recallCalendarEventId
      ? retireRecallCalendarEventBot({ botId, calendarEventId: recallCalendarEventId })
      : retireScheduledRecallBot(botId);
  }

  // Deleting a calendar event only cancels undispatched bots. Presence
  // webhooks can lag dispatch, so also cover the current occurrence.
  const mayBeDispatched = Boolean(
    meeting.status === "scheduled" &&
      (meeting.botState ||
        (meeting.startedAt &&
          meeting.startedAt.getTime() <= Date.now() &&
          isCalendarOccurrenceActiveOrUpcoming(meeting.startedAt, meeting.endedAt))),
  );
  if (mayBeDispatched) await retireScheduledRecallBot(botId);
  if (input.calendarEventDeleted) return;
  if (recallCalendarEventId) {
    await deleteRecallCalendarEventBot({ calendarEventId: recallCalendarEventId });
  } else if (!mayBeDispatched) {
    await deleteScheduledRecallBot({ botId });
  }
}

export async function cancelScheduledMeetingBotFromCalendar(input: CalendarBotRemoval & {
  title: string;
  titleSource?: string | null;
  meetingUrl: string | null;
  nextStatus?: "cancelled" | "failed";
  startsAt: Date;
  endsAt: Date | null;
}) {
  await removeCalendarMeetingBot(input);
  const { meeting } = input;
  await db
    .update(meetings)
    .set({
      title: input.title,
      titleSource: input.titleSource === "manual" ? "manual" : "calendar",
      meetingUrl: input.meetingUrl,
      teamMeetingKey: null,
      startedAt: input.startsAt,
      endedAt: input.endsAt,
      recallBotId: null,
      botState: null,
      status:
        input.nextStatus ?? (input.calendarEventDeleted ? "cancelled" : "failed"),
      updatedAt: new Date(),
    })
    .where(unchangedCalendarSchedule(meeting, true));
}

export async function scheduleBotForCalendarEvent(input: {
  accountDomain?: string | null;
  organizationDomain?: string | null;
  creditLimitUsdMicros?: number | null;
  event: SyncedCalendarEvent;
  meetingUrl: string;
  startsAt: Date;
  teamMeetingKey?: string | null;
  calendarEventId: string;
  meetingId: string;
  teamId: string;
  existingBotId?: string;
}) {
  await assertWorkspaceHasProviderCredit(input);
  const botProfile = input.organizationDomain != null
    ? await getTeamBotProfile(input.teamId, input.organizationDomain || undefined)
    : await getCalendarMeetingBotProfile({ teamId: input.teamId, accountDomain: input.accountDomain, attendeeEmails: getCalendarAttendeeEmails(input.event) });
  const metadata = {
    ...getMeetingBotMetadata(botProfile),
    calendarEventId: input.calendarEventId,
    meetingId: input.meetingId,
  };

  if (input.event.recallCalendarEventId) {
    const deduplicationKey = getRecallCalendarEventBotDeduplicationKey({
      event: input.event,
      teamMeetingKey: input.teamMeetingKey,
    });
    const hasEventBotSnapshot = Array.isArray(input.event.recallCalendarEventBots);
    const existingBotIsCalendarEventBot =
      input.existingBotId && hasEventBotSnapshot
        ? input.event.recallCalendarEventBots?.some(
            (bot) => bot.botId === input.existingBotId,
          )
        : null;
    const hasConflictingEventBot = hasConflictingRecallCalendarEventBot(
      input.event,
      deduplicationKey,
    );

    if (input.existingBotId && existingBotIsCalendarEventBot === false) {
      await deleteScheduledRecallBot({ botId: input.existingBotId });
    }

    if (
      (input.existingBotId && existingBotIsCalendarEventBot !== false) ||
      hasConflictingEventBot
    ) {
      await deleteRecallCalendarEventBot({
        calendarEventId: input.event.recallCalendarEventId,
      });
    }

    const response = (await scheduleRecallCalendarEventBot({
      calendarEventId: input.event.recallCalendarEventId,
      deduplicationKey: deduplicationKey ?? input.event.recallCalendarEventId,
      ...getMeetingBotRecallCreateInput(botProfile),
      metadata,
    })) as RecallBotResponse;

    return {
      cleanup: {
        calendarEventId: input.event.recallCalendarEventId,
        kind: "calendar_event",
      },
      response,
    } satisfies ScheduledRecallBot;
  }

  if (input.existingBotId) {
    try {
      const response = (await updateScheduledRecallBot({
        botId: input.existingBotId,
        meetingUrl: input.meetingUrl,
        ...getMeetingBotRecallUpdateInput(botProfile),
        startAt: input.startsAt.toISOString(),
        metadata,
      })) as RecallBotResponse;

      return {
        cleanup: null,
        response,
      } satisfies ScheduledRecallBot;
    } catch (error) {
      if (!isMissingRecallBotUpdateError(error)) {
        throw error;
      }
    }
  }

  const response = (await scheduleRecallBot({
    meetingUrl: input.meetingUrl,
    ...getMeetingBotRecallCreateInput(botProfile),
    startAt: input.startsAt.toISOString(),
    webhookUrl: buildAppUrl("/api/recall/webhook"),
    metadata,
  })) as RecallBotResponse;

  return {
    cleanup:
      typeof response.id === "string"
        ? { botId: response.id, kind: "scheduled_bot" }
        : null,
    response,
  } satisfies ScheduledRecallBot;
}

export async function cleanupScheduledRecallBot(
  cleanup: ScheduledRecallBot["cleanup"],
) {
  if (cleanup?.kind === "calendar_event") {
    await retireRecallCalendarEventBot({
      botId: cleanup.botId,
      calendarEventId: cleanup.calendarEventId,
    }).catch(() => undefined);
  } else if (cleanup?.kind === "scheduled_bot") {
    await retireScheduledRecallBot(cleanup.botId).catch(
      () => undefined,
    );
  }
}

// Two calendar syncs can receive the same bot from Recall. Never retire
// the whole event or a bot that the other sync already bound.
export async function retireUnclaimedCalendarBot(meetingId: string, botId: string | null) {
  const [winner] = await db
    .select({ recallBotId: meetings.recallBotId })
    .from(meetings)
    .where(eq(meetings.id, meetingId))
    .limit(1);
  if (botId && winner?.recallBotId !== botId) {
    await retireScheduledRecallBot(botId);
  }
  return winner;
}

export function getRecallCalendarEventBotDeduplicationKey(input: {
  event: SyncedCalendarEvent;
  teamMeetingKey?: string | null;
}) {
  if (!input.event.recallCalendarEventId) {
    return null;
  }

  return (
    input.teamMeetingKey ??
    input.event.recallCalendarEventDeduplicationKey ??
    input.event.recallCalendarEventId
  );
}

export function getRecallBotResponseId(
  bot: RecallBotResponse,
  deduplicationKey?: string | null,
) {
  if (deduplicationKey) {
    const botEntry = bot.bots?.find(
      (candidate) =>
        candidate.deduplication_key === deduplicationKey &&
        typeof candidate.bot_id === "string",
    );

    return typeof botEntry?.bot_id === "string" ? botEntry.bot_id : null;
  }

  const botEntry = bot.bots?.find(
    (candidate) => typeof candidate.bot_id === "string",
  );

  if (typeof botEntry?.bot_id === "string") {
    return botEntry.bot_id;
  }

  return typeof bot.id === "string" ? bot.id : null;
}

function isMissingRecallBotUpdateError(error: unknown) {
  return (
    error instanceof Error &&
    error.message.startsWith("Recall bot update failed with 404 ")
  );
}

export function hasConflictingRecallCalendarEventBot(
  event: SyncedCalendarEvent,
  deduplicationKey: string | null,
) {
  return Boolean(
    deduplicationKey &&
      event.recallCalendarEventBots?.length &&
      !event.recallCalendarEventBots.some(
        (bot) => bot.deduplicationKey === deduplicationKey,
      ),
  );
}

export function isExistingBotOutsideRecallCalendarEvent(
  event: SyncedCalendarEvent,
  existingBotId: string | null,
) {
  return Boolean(
    existingBotId &&
      Array.isArray(event.recallCalendarEventBots) &&
      !event.recallCalendarEventBots.some((bot) => bot.botId === existingBotId),
  );
}
