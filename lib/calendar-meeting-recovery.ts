import { and, eq, isNotNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db/client";
import { auditEvents, calendarEvents, meetings } from "@/db/schema";
import type { MeetingLinkPlatform, SupportedMeetingPlatform } from "@/lib/meeting-links";
import { cancelLocationRemindersForMeeting } from "@/lib/location-reminders";
import { RecallBotRetrievalError, retrieveRecallBot } from "@/lib/vendors/recall";
import { createTelemetryErrorContext } from "@/lib/telemetry/error-context";
import {
  selectCurrentMeetingOccurrence,
  type CalendarEventRow,
  isSupportedMeetingUrl,
  type SyncedCalendarEvent,
  type ExistingMeeting,
  hasPhysicalCalendarLocation,
  getCalendarAttendeeEmails,
  isMeetingOwnedByActiveSiblingCalendarEvent,
  shouldRecoverCalendarMeeting,
  isPastCalendarEvent,
  hasCalendarMeetingRecordChange,
  getCalendarMeetingTitle,
  getCalendarMeetingTitleSource,
  isCalendarOccurrenceActiveOrUpcoming,
  hasScheduledBotChange,
} from "@/lib/calendar-event-matching";
import {
  calendarRecordingWork,
  unchangedCalendarSchedule,
  getRecallCalendarEventBotDeduplicationKey,
  isExistingBotOutsideRecallCalendarEvent,
  hasConflictingRecallCalendarEventBot,
} from "@/lib/calendar-bot-scheduling";

export const calendarOccurrenceRemoved = sql<boolean>`app_private.calendar_occurrence_removed(
  ${calendarEvents.teamId}, ${calendarEvents.id}, ${calendarEvents.startsAt}, ${calendarEvents.teamMeetingKey}
)`;

export async function findExistingMeeting(input: {
  teamId: string;
  calendarEventId: string;
  externalEventId: string;
  teamMeetingKey?: string | null;
}) {
  const matchesSiblingCalendarCopy = sql<boolean>`exists (
    select 1
    from ${calendarEvents} as sibling_calendar_event
    where sibling_calendar_event.id = ${meetings.calendarEventId}
      and sibling_calendar_event.team_id = ${input.teamId}
      and sibling_calendar_event.external_event_id = ${input.externalEventId}
  )`;
  const existing = await db
    .select({
      id: meetings.id,
      ownerUserId: meetings.ownerUserId,
      calendarEventId: meetings.calendarEventId,
      linkedCalendarEventMeetingUrl: sql<string | null>`(
        select linked_calendar_event.meeting_url
        from ${calendarEvents} as linked_calendar_event
        where linked_calendar_event.id = ${meetings.calendarEventId}
        limit 1
      )`,
      linkedCalendarEventTeamMeetingKey: sql<string | null>`(
        select linked_calendar_event.team_meeting_key
        from ${calendarEvents} as linked_calendar_event
        where linked_calendar_event.id = ${meetings.calendarEventId}
        limit 1
      )`,
      teamMeetingKey: meetings.teamMeetingKey,
      title: meetings.title,
      titleSource: meetings.titleSource,
      platform: meetings.platform,
      botOrganizationDomain: meetings.botOrganizationDomain,
      botState: meetings.botState,
      recallBotId: meetings.recallBotId,
      recallRecordingId: meetings.recallRecordingId,
      hasRecordingWork: calendarRecordingWork,
      meetingUrl: meetings.meetingUrl,
      meetingUrlSource: meetings.meetingUrlSource,
      startedAt: meetings.startedAt,
      endedAt: meetings.endedAt,
      status: meetings.status,
    })
    .from(meetings)
    .where(
      and(
        eq(meetings.teamId, input.teamId),
        or(
          eq(meetings.calendarEventId, input.calendarEventId),
          matchesSiblingCalendarCopy,
          ...(input.teamMeetingKey
            ? [eq(meetings.teamMeetingKey, input.teamMeetingKey)]
            : []),
        ),
      ),
    )
    .limit(25);

  return selectCurrentMeetingOccurrence(existing, input.teamMeetingKey);
}

export async function findCalendarEvent(input: {
  connectionId: string;
  externalEventId: string;
}) {
  const [event] = await db
    .select({
      id: calendarEvents.id,
      removed: calendarOccurrenceRemoved,
      teamMeetingKey: calendarEvents.teamMeetingKey,
    })
    .from(calendarEvents)
    .where(
      and(
        eq(calendarEvents.connectionId, input.connectionId),
        eq(calendarEvents.externalEventId, input.externalEventId),
      ),
    )
    .limit(1);

  return event ?? null;
}

export async function hasOtherActiveCalendarEventForTeamMeeting(input: {
  teamId: string;
  calendarEvent: CalendarEventRow;
  teamMeetingKey?: string | null;
}) {
  if (!input.teamMeetingKey) {
    return false;
  }

  const active = await db
    .select({
      id: calendarEvents.id,
      meetingUrl: calendarEvents.meetingUrl,
    })
    .from(calendarEvents)
    .where(
      and(
        eq(calendarEvents.teamId, input.teamId),
        eq(calendarEvents.teamMeetingKey, input.teamMeetingKey),
        ne(calendarEvents.id, input.calendarEvent.id),
        isNotNull(calendarEvents.meetingUrl),
      ),
    )
    .limit(25);

  return active.some((event) => isSupportedMeetingUrl(event.meetingUrl));
}

export function isTeamMeetingKeyUniqueConflict(error: unknown) {
  if (!error || typeof error !== "object") {
    return false;
  }

  const candidate = error as {
    code?: unknown;
    constraint?: unknown;
    message?: unknown;
  };

  return (
    candidate.code === "23505" &&
    (candidate.constraint === "meetings_team_meeting_key_unique" ||
      (typeof candidate.message === "string" &&
        candidate.message.includes("meetings_team_meeting_key_unique")))
  );
}

export async function markMeetingFailed(meetingId: string, recallBotId: string | null) {
  await db
    .update(meetings)
    .set({
      status: "failed",
      updatedAt: new Date(),
    })
    .where(unchangedCalendarSchedule({ id: meetingId, recallBotId, status: "scheduled" }));
}

export async function recordCalendarAutoJoinFailure(input: {
  calendarEventId: string;
  error: unknown;
  event: SyncedCalendarEvent;
  meetingId: string;
  meetingUrl: string;
  reason: "schedule_bot_failed";
  startsAt: Date;
  teamId: string;
  title: string;
  userId?: string;
}) {
  const metadata = {
    calendarEventId: input.calendarEventId,
    errorMessage: getErrorMessage(input.error),
    externalEventId: input.event.externalEventId,
    meetingId: input.meetingId,
    meetingUrl: input.meetingUrl,
    reason: input.reason,
    recallCalendarEventId: input.event.recallCalendarEventId ?? null,
    startsAt: input.startsAt.toISOString(),
    telemetry: createTelemetryErrorContext({
      error: input.error,
      eventName: "calendar_auto_join_failure",
      handled: false,
      operation: "calendar.auto_join.schedule_bot",
      scope: input.reason,
      source: "server",
    }),
    title: input.title,
  };

  console.error("calendar_auto_join_failure", metadata);

  try {
    await db.insert(auditEvents).values({
      action: "calendar_auto_join_failure",
      actorUserId: input.userId ?? null,
      metadata,
      targetId: input.meetingId,
      targetType: "meeting",
      teamId: input.teamId,
    });
  } catch {
    // Keep the original scheduling error as the authoritative failure.
  }
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Unknown calendar sync error";
}

export async function markMeetingMissedFromCalendar(input: {
  meetingId: string;
  title: string;
  titleSource?: string | null;
  platform: SupportedMeetingPlatform;
  meetingUrl: string;
  startsAt: Date;
  endsAt: Date | null;
  teamMeetingKey?: string | null;
  recallBotId?: string | null;
}) {
  await db
    .update(meetings)
    .set({
      title: input.title,
      titleSource: input.titleSource === "manual" ? "manual" : "calendar",
      platform: input.platform,
      teamMeetingKey: input.teamMeetingKey,
      meetingUrl: input.meetingUrl,
      startedAt: input.startsAt,
      endedAt: input.endsAt,
      recallBotId: input.recallBotId,
      status: "missed",
      updatedAt: new Date(),
    })
    .where(unchangedCalendarSchedule({
      id: input.meetingId, recallBotId: input.recallBotId ?? null, status: "failed",
    }));
  await cancelLocationRemindersForMeeting(input.meetingId);
}

export function shouldPreserveIgnoredCalendarMeeting(meeting: ExistingMeeting) {
  return (
    meeting.status === "processing" ||
    meeting.status === "ready" ||
    meeting.status === "missed" ||
    meeting.status === "cancelled"
  );
}

export function needsUnchangedCalendarEventRepair(input: {
  calendarEventId: string;
  event: SyncedCalendarEvent;
  existingMeeting: ExistingMeeting;
  forceBotConfigRefresh?: boolean;
  meetingUrl: string | null;
  platform: MeetingLinkPlatform | null;
  recoverRescheduledRecording?: boolean;
  startsAt: Date;
  endsAt: Date | null;
  teamMeetingKey?: string | null;
  title: string;
}) {
  if (
    !input.event.isDeleted &&
    (hasPhysicalCalendarLocation(input.event.location) ||
      (!input.event.isAllDay &&
        !input.meetingUrl && getCalendarAttendeeEmails(input.event).length > 1)) &&
    input.existingMeeting.platform !== "in_person"
  ) {
    return true;
  }

  const ownedByActiveSiblingCalendarEvent =
    isMeetingOwnedByActiveSiblingCalendarEvent({
      currentCalendarEventId: input.calendarEventId,
      meeting: input.existingMeeting,
      teamMeetingKey: input.teamMeetingKey,
    });

  if (input.forceBotConfigRefresh && !ownedByActiveSiblingCalendarEvent) {
    return true;
  }

  if (input.meetingUrl && input.platform) {
    if (
      input.recoverRescheduledRecording ||
      shouldRecoverCalendarMeeting({
        endsAt: input.endsAt,
        meeting: input.existingMeeting,
        meetingUrl: input.meetingUrl,
        startsAt: input.startsAt,
      })
    ) {
      return true;
    }

    if (
      input.platform === "microsoft_teams" &&
      input.existingMeeting.status === "scheduled" &&
      isPastCalendarEvent({
        endsAt: input.endsAt,
        startsAt: input.startsAt,
      })
    ) {
      return true;
    }

    if (
      input.existingMeeting.status === "scheduled" &&
      !input.existingMeeting.recallBotId &&
      input.platform !== "microsoft_teams"
    ) {
      return true;
    }

    const deduplicationKey = getRecallCalendarEventBotDeduplicationKey({
      event: input.event,
      teamMeetingKey: input.teamMeetingKey,
    });

    if (
      input.event.recallCalendarEventId &&
      !ownedByActiveSiblingCalendarEvent &&
      (input.existingMeeting.calendarEventId !== input.calendarEventId ||
        isExistingBotOutsideRecallCalendarEvent(
          input.event,
          input.existingMeeting.recallBotId,
        ) ||
        hasConflictingRecallCalendarEventBot(
          input.event,
          deduplicationKey,
        ))
    ) {
      return true;
    }
  }

  if (input.existingMeeting.status !== "scheduled") {
    return false;
  }

  return hasCalendarMeetingRecordChange(input.existingMeeting, {
    calendarEventId:
      ownedByActiveSiblingCalendarEvent &&
      input.existingMeeting.calendarEventId
        ? input.existingMeeting.calendarEventId
        : input.calendarEventId,
    endedAt: input.endsAt,
    meetingUrl: input.meetingUrl,
    platform: input.platform ?? input.existingMeeting.platform,
    recallBotId: input.existingMeeting.recallBotId,
    startsAt: input.startsAt,
    teamMeetingKey: input.teamMeetingKey,
    title: getCalendarMeetingTitle(input.existingMeeting, input.title),
    titleSource: getCalendarMeetingTitleSource(input.existingMeeting),
  });
}

export async function canSafelyRecoverRescheduledRecording(input: {
  endsAt: Date | null;
  meeting: ExistingMeeting;
  meetingUrl: string | null;
  startsAt: Date;
}) {
  if (
    input.meeting.status !== "recording" ||
    !input.meetingUrl ||
    !isCalendarOccurrenceActiveOrUpcoming(input.startsAt, input.endsAt) ||
    !hasScheduledBotChange(input.meeting, {
      meetingUrl: input.meetingUrl,
      startsAt: input.startsAt,
    })
  ) {
    return false;
  }

  return canReplaceCalendarBot(input.meeting);
}

const unrecordedBot = z.object({
  recordings: z.array(z.unknown()).length(0),
  status_changes: z.array(z.object({ code: z.string() })),
});

export async function canReplaceCalendarBot(meeting: ExistingMeeting) {
  if (!meeting.recallBotId || meeting.recallRecordingId || meeting.hasRecordingWork) return false;

  try {
    const bot = unrecordedBot.safeParse(await retrieveRecallBot(meeting.recallBotId));
    if (!bot.success) return false;
    const statusCodes = bot.data.status_changes.map(({ code }) => code.toLowerCase());
    if (!statusCodes.length) {
      return meeting.status === "scheduled" && !meeting.botState;
    }
    const latestStatus = statusCodes.at(-1);

    return Boolean(
      latestStatus &&
        !statusCodes.includes("in_call_recording") &&
        new Set([
          "joining_call",
          "in_waiting_room",
          "call_ended",
          "done",
          "fatal",
        ]).has(latestStatus),
    );
  } catch (error) {
    return (
      meeting.status === "scheduled" &&
      error instanceof RecallBotRetrievalError &&
      error.status === 404
    );
  }
}
