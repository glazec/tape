import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { meetings } from "@/db/schema";
import { buildAppUrl } from "@/lib/meeting-links";
import {
  getMeetingBotMetadata,
  getCalendarMeetingBotProfile,
  getMeetingBotProfile,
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
  type SyncedCalendarEvent,
  getCalendarAttendeeEmails,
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

export async function cancelScheduledMeetingBotFromCalendar(input: {
  botId?: string | null;
  durableBotCleanup?: boolean;
  // Bots scheduled by a manual link replacement are not owned by Recall
  // Calendar V2, so deleting the calendar event never removes them.
  manualBot?: boolean;
  meetingId: string;
  title: string;
  titleSource?: string | null;
  meetingUrl: string | null;
  nextStatus?: "cancelled" | "failed";
  recallCalendarEventId?: string | null;
  skipVendorDelete?: boolean;
  startsAt: Date;
  endsAt: Date | null;
}) {
  if (input.manualBot && input.botId) {
    await retireScheduledRecallBot(input.botId);
  } else if (input.skipVendorDelete) {
    // Recall Calendar V2 automatically removes scheduled bots for deleted events.
  } else if (
    input.durableBotCleanup &&
    input.botId &&
    input.recallCalendarEventId
  ) {
    await retireRecallCalendarEventBot({
      botId: input.botId,
      calendarEventId: input.recallCalendarEventId,
    });
  } else if (input.durableBotCleanup && input.botId) {
    await retireScheduledRecallBot(input.botId);
  } else if (input.botId && input.recallCalendarEventId) {
    await deleteRecallCalendarEventBot({
      calendarEventId: input.recallCalendarEventId,
    });
  } else if (input.botId) {
    await deleteScheduledRecallBot({ botId: input.botId });
  }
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
      status:
        input.nextStatus ?? (input.skipVendorDelete ? "cancelled" : "failed"),
      updatedAt: new Date(),
    })
    .where(eq(meetings.id, input.meetingId));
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
    ? await getMeetingBotProfile(input.teamId, input.organizationDomain || undefined)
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
