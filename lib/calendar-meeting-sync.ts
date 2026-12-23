import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { localRecordingAttempts, meetings } from "@/db/schema";
import { getDatabaseClaimsJson } from "@/db/rls-context";
import {
  buildAppUrl,
  type MeetingLinkPlatform,
  type SupportedMeetingPlatform,
} from "@/lib/meeting-links";
import { syncMeetingParticipantAccess } from "@/lib/meeting-participant-access";
import { applyMeetingShareRules } from "@/lib/meeting-share-rules";
import {
  cancelLocationRemindersForMeeting,
  scheduleLocationReminder,
} from "@/lib/location-reminders";
import {
  getMeetingBotMetadata,
  getMeetingBotRecallCreateInput,
  getMeetingBotRecallUpdateInput,
} from "@/lib/meeting-bot-profile";
import { resolveBotProfileForMeeting } from "@/lib/meeting-bot-record-profile";
import { retireScheduledRecallBot } from "@/lib/meeting-bot-retirement";
import {
  scheduleRecallBot,
  updateScheduledRecallBot,
} from "@/lib/vendors/recall";
import {
  type CalendarEventRow,
  type CalendarConnection,
  type SyncedCalendarEvent,
  type ExistingMeeting,
  shouldRecoverCalendarMeeting,
  getCalendarMeetingTitle,
  getCalendarMeetingTitleSource,
  type MeetingStatus,
  isCalendarOccurrenceActiveOrUpcoming,
  isPastCalendarEvent,
  isMeetingOwnedByActiveSiblingCalendarEvent,
  isMeetingOwnedByAnotherUser,
  hasCalendarMeetingRecordChange,
  hasScheduledBotChange,
} from "@/lib/calendar-event-matching";
import {
  canReplaceCalendarBot,
  isTeamMeetingKeyUniqueConflict,
  findExistingMeeting,
  recordCalendarAutoJoinFailure,
  markMeetingFailed,
} from "@/lib/calendar-meeting-recovery";
import {
  getRecallCalendarEventBotDeduplicationKey,
  isExistingBotOutsideRecallCalendarEvent,
  hasConflictingRecallCalendarEventBot,
  type ScheduledRecallBot,
  removeCalendarMeetingBot,
  unrecordedCalendarBot,
  scheduleBotForCalendarEvent,
  getRecallBotResponseId,
  cleanupScheduledRecallBot,
} from "@/lib/calendar-bot-scheduling";

export async function syncLocalRecorderCalendarMeeting(input: {
  attendeeEmails: string[];
  calendarEvent: CalendarEventRow;
  connection: CalendarConnection;
  endsAt: Date | null;
  event: SyncedCalendarEvent;
  existingMeeting: ExistingMeeting | null;
  isPastRepairEvent: boolean;
  meetingUrl: string;
  startsAt: Date;
  teamMeetingKey?: string | null;
  title: string;
}) {
  let meeting = input.existingMeeting;
  let meetingIdentity: { id: string; ownerUserId: string } | undefined;
  let reconciledManualRecording = false;

  if (!meeting && input.isPastRepairEvent) {
    meeting = await findMatchingManualLocalRecorderMeeting({
      endsAt: input.endsAt,
      ownerUserId: input.connection.userId,
      startsAt: input.startsAt,
      teamId: input.connection.teamId,
    });
    reconciledManualRecording = Boolean(meeting);
  }

  if (
    meeting &&
    !reconciledManualRecording &&
    meeting.status !== "scheduled" &&
    !shouldRecoverCalendarMeeting({
      endsAt: input.endsAt,
      meeting,
      meetingUrl: input.meetingUrl,
      startsAt: input.startsAt,
    })
  ) {
    return {
      action: "skipped" as const,
      calendarEventId: input.calendarEvent.id,
      meetingId: meeting.id,
      meetingUrl: input.meetingUrl,
      reason: "already_scheduled" as const,
    };
  }

  const title = getCalendarMeetingTitle(meeting, input.title);
  const titleSource = getCalendarMeetingTitleSource(meeting);
  const status: MeetingStatus = reconciledManualRecording
    ? meeting?.status ?? "processing"
    : isPastCalendarEvent({
          endsAt: input.endsAt,
          startsAt: input.startsAt,
        })
      ? "missed"
      : "scheduled";

  if (!meeting) {
    const meetingId = randomUUID();

    try {
      await db.insert(meetings).values({
        id: meetingId,
        calendarEventId: input.calendarEvent.id,
        endedAt: input.endsAt,
        meetingUrl: input.meetingUrl,
        ownerUserId: input.connection.userId,
        platform: "microsoft_teams",
        startedAt: input.startsAt,
        status,
        teamId: input.connection.teamId,
        teamMeetingKey: input.teamMeetingKey,
        title,
        titleSource,
      });
      meetingIdentity = {
        id: meetingId,
        ownerUserId: input.connection.userId,
      };
    } catch (error) {
      if (!isTeamMeetingKeyUniqueConflict(error) || !input.teamMeetingKey) {
        throw error;
      }

      meeting = await findExistingMeeting({
        calendarEventId: input.calendarEvent.id,
        externalEventId: input.event.externalEventId,
        teamId: input.connection.teamId,
        teamMeetingKey: input.teamMeetingKey,
      });

      if (!meeting) {
        return {
          action: "skipped" as const,
          calendarEventId: input.calendarEvent.id,
          meetingUrl: input.meetingUrl,
          reason: "already_scheduled" as const,
        };
      }

      if (
        getDatabaseClaimsJson() &&
        (isMeetingOwnedByActiveSiblingCalendarEvent({
          currentCalendarEventId: input.calendarEvent.id,
          meeting,
          teamMeetingKey: input.teamMeetingKey,
        }) ||
          isMeetingOwnedByAnotherUser(meeting, input.connection.userId))
      ) {
        return {
          action: "skipped" as const,
          calendarEventId: input.calendarEvent.id,
          meetingId: meeting.id,
          meetingUrl: input.meetingUrl,
          reason: "already_scheduled" as const,
        };
      }

      meetingIdentity = meeting;
    }
  } else {
    meetingIdentity = meeting;

    await removeCalendarMeetingBot({
      meeting,
      recallCalendarEventId: input.event.recallCalendarEventId,
    });

    const applied = await updateMeetingFromCalendar({
      calendarEventId: input.calendarEvent.id,
      endsAt: input.endsAt,
      meetingId: meeting.id,
      meetingUrl: input.meetingUrl,
      platform: "microsoft_teams",
      recallBotId: null,
      replacedBotId: meeting.status === "scheduled" ? meeting.recallBotId : null,
      startsAt: input.startsAt,
      status,
      teamMeetingKey: input.teamMeetingKey,
      title,
      titleSource,
    });
    if (!applied) {
      return {
        action: "skipped" as const,
        calendarEventId: input.calendarEvent.id,
        meetingId: meeting.id,
        meetingUrl: input.meetingUrl,
        reason: "already_scheduled" as const,
      };
    }
  }

  if (!meetingIdentity) {
    throw new Error("Microsoft Teams meeting creation failed");
  }

  await cancelLocationRemindersForMeeting(meetingIdentity.id);
  await syncMeetingParticipantAccess({
    attendeeEmails: input.attendeeEmails,
    meetingId: meetingIdentity.id,
    ownerUserId: meetingIdentity.ownerUserId,
    teamId: input.connection.teamId,
  });

  if (input.connection.workspaceDomain) {
    await applyMeetingShareRules({
      connectionId: input.connection.id,
      externalEventId: input.event.externalEventId,
      attendeeEmails: input.attendeeEmails,
      meetingId: meetingIdentity.id,
      ownerUserId: meetingIdentity.ownerUserId,
      teamId: input.connection.teamId,
      title,
      workspaceDomain: input.connection.workspaceDomain,
    });
  }

  return {
    action: "scheduled" as const,
    calendarEventId: input.calendarEvent.id,
    meetingId: meetingIdentity.id,
    meetingUrl: input.meetingUrl,
    platform: "microsoft_teams" as const,
  };
}

async function findMatchingManualLocalRecorderMeeting(input: {
  endsAt: Date | null;
  ownerUserId: string;
  startsAt: Date;
  teamId: string;
}) {
  const matchPaddingMs = 15 * 60 * 1000;
  const windowStart = new Date(input.startsAt.getTime() - matchPaddingMs);
  const windowEnd = new Date(
    (input.endsAt?.getTime() ??
      input.startsAt.getTime() + 2 * 60 * 60 * 1000) + matchPaddingMs,
  );
  const candidates = await db
    .select({
      id: meetings.id,
      ownerUserId: meetings.ownerUserId,
      calendarEventId: meetings.calendarEventId,
      teamMeetingKey: meetings.teamMeetingKey,
      title: meetings.title,
      titleSource: meetings.titleSource,
      platform: meetings.platform,
      botOrganizationDomain: meetings.botOrganizationDomain,
      recallBotId: meetings.recallBotId,
      recallRecordingId: meetings.recallRecordingId,
      meetingUrl: meetings.meetingUrl,
      meetingUrlSource: meetings.meetingUrlSource,
      startedAt: meetings.startedAt,
      endedAt: meetings.endedAt,
      status: meetings.status,
    })
    .from(meetings)
    .innerJoin(
      localRecordingAttempts,
      eq(localRecordingAttempts.meetingId, meetings.id),
    )
    .where(
      and(
        eq(meetings.teamId, input.teamId),
        eq(meetings.ownerUserId, input.ownerUserId),
        eq(meetings.platform, "in_person"),
        isNull(meetings.calendarEventId),
        isNotNull(meetings.startedAt),
        lte(meetings.startedAt, windowEnd),
        gte(meetings.startedAt, windowStart),
      ),
    )
    .orderBy(asc(meetings.startedAt))
    .limit(2);

  return candidates.length === 1 ? candidates[0] : null;
}

export async function syncLocationCalendarMeeting(input: {
  connection: CalendarConnection;
  calendarEvent: CalendarEventRow;
  attendeeEmails: string[];
  externalEventId: string;
  existingMeeting: ExistingMeeting | null;
  title: string;
  startsAt: Date;
  endsAt: Date | null;
  teamMeetingKey?: string | null;
}) {
  let meeting = input.existingMeeting;
  const title = getCalendarMeetingTitle(meeting, input.title);
  const titleSource = getCalendarMeetingTitleSource(meeting);

  if (!meeting) {
    const meetingId = randomUUID();

    try {
      await db.insert(meetings).values({
        id: meetingId,
        teamId: input.connection.teamId,
        ownerUserId: input.connection.userId,
        calendarEventId: input.calendarEvent.id,
        teamMeetingKey: input.teamMeetingKey,
        title,
        titleSource,
        platform: "in_person",
        status: "scheduled",
        startedAt: input.startsAt,
        endedAt: input.endsAt,
      });
      meeting = {
        id: meetingId,
        ownerUserId: input.connection.userId,
        calendarEventId: input.calendarEvent.id,
        teamMeetingKey: input.teamMeetingKey ?? null,
        title,
        titleSource,
        platform: "in_person",
        recallBotId: null,
        recallRecordingId: null,
        meetingUrl: null,
        startedAt: input.startsAt,
        endedAt: input.endsAt,
        status: "scheduled",
      };
    } catch (error) {
      if (!isTeamMeetingKeyUniqueConflict(error) || !input.teamMeetingKey) {
        throw error;
      }

      meeting = await findExistingMeeting({
        calendarEventId: input.calendarEvent.id,
        externalEventId: input.externalEventId,
        teamId: input.connection.teamId,
        teamMeetingKey: input.teamMeetingKey,
      });

      if (!meeting) {
        return {
          action: "skipped" as const,
          calendarEventId: input.calendarEvent.id,
          reason: "already_scheduled" as const,
        };
      }

      if (
        getDatabaseClaimsJson() &&
        (isMeetingOwnedByActiveSiblingCalendarEvent({
          currentCalendarEventId: input.calendarEvent.id,
          meeting,
          teamMeetingKey: input.teamMeetingKey,
        }) ||
          isMeetingOwnedByAnotherUser(meeting, input.connection.userId))
      ) {
        return {
          action: "skipped" as const,
          calendarEventId: input.calendarEvent.id,
          meetingId: meeting.id,
          reason: "already_scheduled" as const,
        };
      }
    }
  } else {
    if (
      hasCalendarMeetingRecordChange(meeting, {
        calendarEventId: input.calendarEvent.id,
        endedAt: input.endsAt,
        meetingUrl: null,
        platform: "in_person",
        recallBotId: null,
        startsAt: input.startsAt,
        teamMeetingKey: input.teamMeetingKey,
        title,
        titleSource,
      }) ||
      meeting.status !== "scheduled"
    ) {
      await db
        .update(meetings)
        .set({
          calendarEventId: input.calendarEvent.id,
          teamMeetingKey: input.teamMeetingKey,
          title,
          titleSource,
          platform: "in_person",
          status: "scheduled",
          recallBotId: null,
          meetingUrl: null,
          startedAt: input.startsAt,
          endedAt: input.endsAt,
          updatedAt: new Date(),
        })
        .where(eq(meetings.id, meeting.id));
    }
  }

  if (!meeting) {
    throw new Error("Location meeting creation failed");
  }

  await syncMeetingParticipantAccess({
    attendeeEmails: input.attendeeEmails,
    meetingId: meeting.id,
    ownerUserId: meeting.ownerUserId,
    teamId: input.connection.teamId,
  });

  if (input.connection.workspaceDomain) {
    await applyMeetingShareRules({
      connectionId: input.connection.id,
      externalEventId: input.externalEventId,
      attendeeEmails: input.attendeeEmails,
      meetingId: meeting.id,
      ownerUserId: meeting.ownerUserId,
      teamId: input.connection.teamId,
      title,
      workspaceDomain: input.connection.workspaceDomain,
    });
  }

  const reminderScheduledFor = new Date(input.startsAt.getTime() - 2 * 60 * 1000);

  await scheduleLocationReminder({
    meetingId: meeting.id,
    scheduledFor: reminderScheduledFor,
    userId: input.connection.userId,
  });

  return {
    action: "scheduled" as const,
    calendarEventId: input.calendarEvent.id,
    meetingId: meeting.id,
    platform: "in_person" as const,
    reminderScheduledFor: reminderScheduledFor.toISOString(),
  };
}

export async function syncExistingCalendarMeeting(input: {
  accountDomain?: string | null;
  meeting: ExistingMeeting;
  event: SyncedCalendarEvent;
  calendarEvent: CalendarEventRow;
  title: string;
  platform: SupportedMeetingPlatform;
  meetingUrl: string;
  startsAt: Date;
  endsAt: Date | null;
  teamId: string;
  creditLimitUsdMicros?: number | null;
  teamMeetingKey?: string | null;
  forceScheduleBot?: boolean;
  recoverRescheduledRecording?: boolean;
}) {
  const canRecoverCalendarMeeting =
    input.recoverRescheduledRecording ||
    shouldRecoverCalendarMeeting(input);
  const ownedByActiveSiblingCalendarEvent =
    isMeetingOwnedByActiveSiblingCalendarEvent({
      currentCalendarEventId: input.calendarEvent.id,
      meeting: input.meeting,
      teamMeetingKey: input.teamMeetingKey,
    });
  const canonicalCalendarEventId =
    ownedByActiveSiblingCalendarEvent && input.meeting.calendarEventId
      ? input.meeting.calendarEventId
      : input.calendarEvent.id;

  const alreadyScheduled = {
    action: "skipped",
    calendarEventId: input.calendarEvent.id,
    meetingId: input.meeting.id,
    meetingUrl: input.meetingUrl,
    reason: "already_scheduled",
  } as const;
  if (input.meeting.status !== "scheduled" && !canRecoverCalendarMeeting) {
    return alreadyScheduled;
  }

  const shouldUpdateBot = hasScheduledBotChange(input.meeting, {
    meetingUrl: input.meetingUrl,
    startsAt: input.startsAt,
  });
  const recallCalendarEventDeduplicationKey =
    getRecallCalendarEventBotDeduplicationKey({
      event: input.event,
      teamMeetingKey: input.teamMeetingKey,
    });
  const shouldLinkRecallCalendarEvent = Boolean(
    input.event.recallCalendarEventId &&
      input.meeting.calendarEventId !== canonicalCalendarEventId,
  );
  const outsideCalendar = isExistingBotOutsideRecallCalendarEvent(
    input.event,
    input.meeting.recallBotId,
  );
  const shouldReplaceRecallCalendarEventBot = Boolean(
    input.event.recallCalendarEventId &&
      !ownedByActiveSiblingCalendarEvent &&
      (outsideCalendar ||
        hasConflictingRecallCalendarEventBot(
          input.event,
          recallCalendarEventDeduplicationKey,
        )),
  );
  const shouldScheduleBot =
    !ownedByActiveSiblingCalendarEvent &&
    (input.forceScheduleBot ||
      shouldUpdateBot ||
      shouldLinkRecallCalendarEvent ||
      shouldReplaceRecallCalendarEventBot ||
      canRecoverCalendarMeeting);

  // A waiting bot is still "scheduled". A reschedule can even arrive before
  // the first presence webhook. Calendar unlinking alone won't make it leave.
  const movedAfterStart =
    shouldUpdateBot &&
    input.meeting.startedAt &&
    input.meeting.startedAt.getTime() <= Date.now() &&
    isCalendarOccurrenceActiveOrUpcoming(input.startsAt, input.endsAt);
  const waitingBotId =
    input.meeting.status === "scheduled" &&
    input.event.recallCalendarEventId &&
    (input.meeting.botState || movedAfterStart)
      ? input.meeting.recallBotId
      : null;
  if (
    shouldScheduleBot &&
    waitingBotId &&
    (!shouldUpdateBot || !(await canReplaceCalendarBot(input.meeting)))
  ) {
    return alreadyScheduled;
  }

  const dispatchedBotId = input.meeting.status === "recording"
    ? input.meeting.recallBotId
    : waitingBotId;
  let recallBotId = input.meeting.recallBotId;
  let botCleanup: ScheduledRecallBot["cleanup"] = null;
  let applied = true;

  try {
    if (shouldScheduleBot) {
      const scheduledBot = await scheduleBotForCalendarEvent({
        creditLimitUsdMicros: input.creditLimitUsdMicros,
        accountDomain: input.accountDomain,
        organizationDomain: input.meeting.botOrganizationDomain,
        event: input.event,
        meetingUrl: input.meetingUrl,
        startsAt: input.startsAt,
        teamId: input.teamId,
        teamMeetingKey: input.teamMeetingKey,
        calendarEventId: input.calendarEvent.id,
        meetingId: input.meeting.id,
        // A dispatched bot can disappear from the event snapshot. Do not
        // delete it by ID until its replacement is bound to this meeting.
        existingBotId: dispatchedBotId && outsideCalendar
          ? undefined
          : input.meeting.recallBotId ?? undefined,
      });
      botCleanup = scheduledBot.cleanup;
      recallBotId = getRecallBotResponseId(
        scheduledBot.response,
        recallCalendarEventDeduplicationKey,
      );

      if (!recallBotId && input.event.recallCalendarEventId) {
        throw new Error("Recall bot response missing id");
      }

      recallBotId = recallBotId ?? input.meeting.recallBotId;
      if (botCleanup?.kind === "calendar_event" && recallBotId) {
        botCleanup = { ...botCleanup, botId: recallBotId };
      }
    }

    const title = getCalendarMeetingTitle(input.meeting, input.title);
    const titleSource = getCalendarMeetingTitleSource(input.meeting);

    if (
      canRecoverCalendarMeeting ||
      hasCalendarMeetingRecordChange(input.meeting, {
        calendarEventId: canonicalCalendarEventId,
        endedAt: input.endsAt,
        meetingUrl: input.meetingUrl,
        platform: input.platform,
        recallBotId,
        startsAt: input.startsAt,
        teamMeetingKey: input.teamMeetingKey,
        title,
        titleSource,
        clearRecallRecordingId: true,
      })
    ) {
      applied = await updateMeetingFromCalendar({
        calendarEventId: canonicalCalendarEventId,
        meetingId: input.meeting.id,
        title,
        titleSource,
        platform: input.platform,
        meetingUrl: input.meetingUrl,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        teamMeetingKey: input.teamMeetingKey,
        recallBotId,
        replacedBotId:
          input.meeting.status === "scheduled" && recallBotId !== input.meeting.recallBotId
            ? input.meeting.recallBotId
            : null,
        status: canRecoverCalendarMeeting ? "scheduled" : undefined,
      });
    }
    botCleanup = null;
  } catch (error) {
    await cleanupScheduledRecallBot(botCleanup);
    await recordCalendarAutoJoinFailure({
      calendarEventId: input.calendarEvent.id,
      error,
      event: input.event,
      meetingId: input.meeting.id,
      meetingUrl: input.meetingUrl,
      reason: "schedule_bot_failed",
      startsAt: input.startsAt,
      teamId: input.teamId,
      title: input.title,
    });
    if (canRecoverCalendarMeeting) {
      await updateMeetingFromCalendar({
        calendarEventId: input.calendarEvent.id,
        meetingId: input.meeting.id,
        title: getCalendarMeetingTitle(input.meeting, input.title),
        titleSource: getCalendarMeetingTitleSource(input.meeting),
        platform: input.platform,
        meetingUrl: input.meetingUrl,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        teamMeetingKey: input.teamMeetingKey,
        recallBotId: null,
        status: "scheduled",
      });
    } else if (!waitingBotId) {
      await markMeetingFailed(input.meeting.id);
    }
    throw error;
  }

  if (!applied) {
    // A recording or another sync won the race. Never delete the whole
    // calendar entry or a bot that the winning sync also selected.
    const [winner] = await db
      .select({ recallBotId: meetings.recallBotId })
      .from(meetings)
      .where(eq(meetings.id, input.meeting.id))
      .limit(1);
    if (recallBotId && winner?.recallBotId !== recallBotId) {
      await retireScheduledRecallBot(recallBotId);
    }
    return alreadyScheduled;
  }
  if (dispatchedBotId && recallBotId !== dispatchedBotId) {
    await retireScheduledRecallBot(dispatchedBotId);
  }

  if (shouldUpdateBot && !input.forceScheduleBot) {
    return {
      action: "updated" as const,
      calendarEventId: input.calendarEvent.id,
      meetingId: input.meeting.id,
      meetingUrl: input.meetingUrl,
      platform: input.platform,
      recallBotId,
    };
  }

  if (
    !ownedByActiveSiblingCalendarEvent &&
    (shouldLinkRecallCalendarEvent ||
      input.forceScheduleBot ||
      canRecoverCalendarMeeting)
  ) {
    return {
      action: "scheduled" as const,
      calendarEventId: input.calendarEvent.id,
      meetingId: input.meeting.id,
      meetingUrl: input.meetingUrl,
      platform: input.platform,
      recallBotId,
    };
  }

  return alreadyScheduled;
}

// Recall needs lead time to move a join; closer than this the bot is already
// on its way and keeps its original time.
const MANUAL_LINK_RESCHEDULE_MIN_LEAD_MS = 10 * 60 * 1_000;

export async function syncManualLinkCalendarMeeting(input: {
  calendarEventId: string;
  endsAt: Date | null;
  existingMeeting: ExistingMeeting & { meetingUrl: string };
  startsAt: Date;
  title: string;
}) {
  const meeting = input.existingMeeting;
  const nextTitle = getCalendarMeetingTitle(meeting, input.title);

  // Once the bot is recording or the meeting is processed, the real start and
  // end times belong to the recording, not to later calendar edits.
  if (meeting.status !== "scheduled") {
    return {
      action: "skipped" as const,
      calendarEventId: input.calendarEventId,
      meetingId: meeting.id,
      meetingUrl: meeting.meetingUrl,
      reason: "already_scheduled" as const,
    };
  }

  const startChanged =
    meeting.startedAt?.getTime() !== input.startsAt.getTime();
  const endChanged =
    (meeting.endedAt?.getTime() ?? null) !== (input.endsAt?.getTime() ?? null);

  if (!startChanged && !endChanged && nextTitle === meeting.title) {
    return {
      action: "skipped" as const,
      calendarEventId: input.calendarEventId,
      meetingId: meeting.id,
      meetingUrl: meeting.meetingUrl,
      reason: "already_scheduled" as const,
    };
  }

  const leadMs = input.startsAt.getTime() - Date.now();
  const movedEarlier =
    meeting.startedAt !== null &&
    input.startsAt.getTime() < meeting.startedAt.getTime();
  let recallBotId = meeting.recallBotId;

  if (
    startChanged &&
    meeting.recallBotId &&
    leadMs <= MANUAL_LINK_RESCHEDULE_MIN_LEAD_MS &&
    movedEarlier
  ) {
    // Too close to move the scheduled join, and the old join time is now too
    // late: send a bot that joins immediately and retire the old one.
    const botProfile = await resolveBotProfileForMeeting(meeting.id);
    const response = (await scheduleRecallBot({
      meetingUrl: meeting.meetingUrl,
      ...getMeetingBotRecallCreateInput(botProfile),
      webhookUrl: buildAppUrl("/api/recall/webhook"),
      metadata: {
        ...getMeetingBotMetadata(botProfile),
        calendarEventId: input.calendarEventId,
        meetingId: meeting.id,
      },
    })) as { id?: unknown };

    if (typeof response.id !== "string") {
      throw new Error("Recall bot response missing id");
    }

    const replaced = await db
      .update(meetings)
      .set({ recallBotId: response.id, updatedAt: new Date() })
      .where(
        and(
          eq(meetings.id, meeting.id),
          eq(meetings.status, "scheduled"),
          eq(meetings.recallBotId, meeting.recallBotId),
        ),
      )
      .returning({ id: meetings.id });

    if (replaced.length === 0) {
      await retireScheduledRecallBot(response.id).catch(() => undefined);
    } else {
      recallBotId = response.id;
      await retireScheduledRecallBot(meeting.recallBotId).catch(() => undefined);
    }
  } else if (
    startChanged &&
    meeting.recallBotId &&
    leadMs > MANUAL_LINK_RESCHEDULE_MIN_LEAD_MS
  ) {
    const botProfile = await resolveBotProfileForMeeting(meeting.id);
    await updateScheduledRecallBot({
      botId: meeting.recallBotId,
      meetingUrl: meeting.meetingUrl,
      ...getMeetingBotRecallUpdateInput(botProfile),
      startAt: input.startsAt.toISOString(),
      metadata: {
        ...getMeetingBotMetadata(botProfile),
        calendarEventId: input.calendarEventId,
        meetingId: meeting.id,
      },
    });
  }

  await db
    .update(meetings)
    .set({
      endedAt: input.endsAt,
      ...(startChanged ? { startedAt: input.startsAt } : {}),
      title: nextTitle,
      titleSource: getCalendarMeetingTitleSource(meeting),
      updatedAt: new Date(),
    })
    .where(eq(meetings.id, meeting.id));

  return {
    action: "updated" as const,
    calendarEventId: input.calendarEventId,
    meetingId: meeting.id,
    meetingUrl: meeting.meetingUrl,
    platform: meeting.platform,
    recallBotId,
  };
}

async function updateMeetingFromCalendar(input: {
  calendarEventId: string;
  meetingId: string;
  title: string;
  titleSource: string;
  platform: MeetingLinkPlatform;
  meetingUrl: string;
  startsAt: Date;
  endsAt: Date | null;
  teamMeetingKey?: string | null;
  recallBotId?: string | null;
  replacedBotId?: string | null;
  status?: MeetingStatus;
}) {
  const updates = {
    calendarEventId: input.calendarEventId,
    title: input.title,
    titleSource: input.titleSource,
    platform: input.platform,
    teamMeetingKey: input.teamMeetingKey,
    meetingUrl: input.meetingUrl,
    startedAt: input.startsAt,
    endedAt: input.endsAt,
    recallBotId: input.recallBotId,
    recallRecordingId: null,
    ...(input.replacedBotId || input.recallBotId === null ? { botState: null } : {}),
    ...(input.replacedBotId ? { status: "scheduled" as const } : {}),
    ...(input.status ? { status: input.status } : {}),
    updatedAt: new Date(),
  };

  const result = await db
    .update(meetings)
    .set(updates)
    .where(and(
      eq(meetings.id, input.meetingId),
      input.replacedBotId ? unrecordedCalendarBot(input.replacedBotId) : undefined,
      input.replacedBotId && input.recallBotId
        ? sql`${meetings.botState} is distinct from 'in_call'`
        : undefined,
    ));

  if (result?.rowCount === 0) {
    if (input.replacedBotId) return false;
    throw new Error("Calendar meeting update failed");
  }
  return true;
}
