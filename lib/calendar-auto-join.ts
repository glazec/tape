import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { calendarEvents, meetings } from "@/db/schema";
import { getDatabaseClaimsJson } from "@/db/rls-context";
import { detectMeetingPlatform } from "@/lib/meeting-links";
import { syncMeetingParticipantAccess } from "@/lib/meeting-participant-access";
import { applyMeetingShareRules } from "@/lib/meeting-share-rules";
import {
  cancelLocationRemindersForMeeting,
  hasUndispatchedLocationReminder,
} from "@/lib/location-reminders";
import {
  retireRecallCalendarEventBot,
  retireScheduledRecallBot,
} from "@/lib/meeting-bot-retirement";
import {
  findActiveMeetingBot,
  shareActiveMeetingBot,
  withMeetingBotRoomLock,
} from "@/lib/meeting-bot-room";
import {
  type AutoJoinInput,
  detectCalendarEventPlatform,
  findCalendarMeetingUrl,
  parseEventDate,
  getCalendarAttendeeEmails,
  isDeclinedByAllExternalAttendees,
  getIgnoredCalendarEventSource,
  normalizeEventTitle,
  buildTeamMeetingKey,
  buildLocationMeetingKey,
  buildParticipantMeetingKey,
  type ExistingMeeting,
  hasCalendarCapture,
  isPastCalendarEvent,
  getCalendarMeetingTitle,
  shouldCreateNewRecordedMeetingOccurrence,
  isMeetingOwnedByActiveSiblingCalendarEvent,
  isMeetingOwnedByAnotherUser,
  getCalendarMeetingTitleSource,
} from "@/lib/calendar-event-matching";
import {
  calendarOccurrenceRemoved,
  findCalendarEvent,
  findExistingMeeting,
  canSafelyRecoverRescheduledRecording,
  needsUnchangedCalendarEventRepair,
  shouldPreserveIgnoredCalendarMeeting,
  hasOtherActiveCalendarEventForTeamMeeting,
  markMeetingMissedFromCalendar,
  isTeamMeetingKeyUniqueConflict,
  markMeetingFailed,
  recordCalendarAutoJoinFailure,
} from "@/lib/calendar-meeting-recovery";
import {
  syncManualLinkCalendarMeeting,
  syncLocationCalendarMeeting,
  syncLocalRecorderCalendarMeeting,
  syncExistingCalendarMeeting,
} from "@/lib/calendar-meeting-sync";
import {
  cancelScheduledMeetingBotFromCalendar,
  retireUnclaimedCalendarBot,
  unchangedCalendarSchedule,
  type ScheduledRecallBot,
  scheduleBotForCalendarEvent,
  getRecallBotResponseId,
  getRecallCalendarEventBotDeduplicationKey,
  cleanupScheduledRecallBot,
} from "@/lib/calendar-bot-scheduling";

export {
  type SyncedCalendarEvent,
  findCalendarMeetingUrl,
  hasPhysicalCalendarLocation,
  getIgnoredCalendarEventSource,
} from "@/lib/calendar-event-matching";

export async function autoJoinCalendarEvent(input: AutoJoinInput) {
  const startedAt = Date.now();
  const detectedPlatform = detectCalendarEventPlatform(input.event);

  try {
    const meetingUrl = input.event.isDeleted ? null : findCalendarMeetingUrl(input.event);
    const eventStart = parseEventDate(input.event.startsAt).getTime();
    const eventEnd = input.event.endsAt
      ? parseEventDate(input.event.endsAt).getTime()
      : eventStart + 60 * 60 * 1_000;
    const result =
      input.connection.autoJoinEnabled &&
      !input.historicalRepair &&
      meetingUrl &&
      (detectedPlatform === "zoom" || detectedPlatform === "google_meet") &&
      eventStart <= startedAt + 2 * 60 * 1_000 &&
      eventEnd >= startedAt
        ? await withMeetingBotRoomLock(
            { teamId: input.connection.teamId, meetingUrl },
            (client) => autoJoinCalendarEventInternal(input, client),
          )
        : await autoJoinCalendarEventInternal(input);
    const outcome = result as {
      action: string;
      platform?: unknown;
      reason?: unknown;
    };

    await emitAutoJoinOutcome({
      attributes: {
        action: outcome.action,
        duration_ms: Date.now() - startedAt,
        platform:
          typeof outcome.platform === "string"
            ? outcome.platform
            : detectedPlatform,
        reason:
          typeof outcome.reason === "string" ? outcome.reason : "completed",
      },
      eventName: "calendar.auto_join.outcome",
    });

    return result;
  } catch (error) {
    await emitAutoJoinOutcome({
      attributes: {
        action: "failed",
        duration_ms: Date.now() - startedAt,
        platform: detectedPlatform,
        reason: "unhandled_error",
      },
      eventName: "calendar.auto_join.outcome",
      severity: "ERROR",
    });
    throw error;
  }
}

async function emitAutoJoinOutcome(input: {
  attributes: Record<string, unknown>;
  eventName: string;
  severity?: "ERROR";
}) {
  try {
    const { emitTelemetryLog } = await import("@/lib/telemetry/server");
    emitTelemetryLog(input);
  } catch {
    // Telemetry must not change the calendar sync result.
  }
}

async function autoJoinCalendarEventInternal(
  input: AutoJoinInput,
  roomClient?: PoolClient,
) {
  const attendeeEmails = getCalendarAttendeeEmails(input.event);
  const canonicalAttendeeEmails = [...attendeeEmails].sort();
  const declinedByExternalAttendees =
    isDeclinedByAllExternalAttendees(input);
  const ignoredCalendarEventSource = input.event.isDeleted
    ? null
    : getIgnoredCalendarEventSource(input.event);
  const ignoredImportedEvent = ignoredCalendarEventSource !== null;
  const autoJoinSuppressed =
    declinedByExternalAttendees || ignoredImportedEvent;
  const meetingUrl = input.event.isDeleted
    ? null
    : autoJoinSuppressed
      ? null
      : findCalendarMeetingUrl(input.event);
  const platform = meetingUrl ? detectMeetingPlatform(meetingUrl) : null;
  const title = normalizeEventTitle(
    { ...input.event, attendeeEmails: canonicalAttendeeEmails },
    platform,
    input.connection.workspaceDomain,
    input.connection.workspaceName,
  );
  const startsAt = parseEventDate(input.event.startsAt);
  const endsAt = input.event.endsAt ? parseEventDate(input.event.endsAt) : null;
  const location = input.event.location?.trim() || null;
  // A timed invitation with multiple participants is still a meeting without a venue.
  const hasParticipantMeetingDetails =
    !input.event.isAllDay && !meetingUrl && attendeeEmails.length > 1;
  const hasLocalMeetingDetails = Boolean(location || hasParticipantMeetingDetails);
  const description = input.event.description?.trim() || null;
  const teamMeetingKey =
    meetingUrl && platform
      ? buildTeamMeetingKey({
          teamId: input.connection.teamId,
          startsAt,
          meetingUrl,
        })
      : location && !input.event.isDeleted && !autoJoinSuppressed
        ? buildLocationMeetingKey({
            teamId: input.connection.teamId,
            startsAt,
            location,
          })
        : hasParticipantMeetingDetails && !input.event.isDeleted && !autoJoinSuppressed
        ? buildParticipantMeetingKey(input, startsAt, canonicalAttendeeEmails)
        : null;
  // A removed guest-matched copy must stop claiming the shared occurrence.
  const retainedKey = sql`case when ${calendarEvents.teamMeetingKey} like '%:guests:%'
    then null else ${calendarEvents.teamMeetingKey} end`;
  const teamMeetingKeyUpdate = ignoredImportedEvent ? null : teamMeetingKey ?? retainedKey;
  const teamMeetingKeyComparison = ignoredImportedEvent
    ? sql`excluded.team_meeting_key`
    : sql`coalesce(excluded.team_meeting_key, ${retainedKey})`;
  const [persistedCalendarEvent] = await db
    .insert(calendarEvents)
    .values({
      teamId: input.connection.teamId,
      connectionId: input.connection.id,
      externalEventId: input.event.externalEventId,
      title,
      teamMeetingKey,
      meetingUrl,
      location,
      description,
      startsAt,
      endsAt,
      attendeeEmails: canonicalAttendeeEmails,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [calendarEvents.connectionId, calendarEvents.externalEventId],
      set: {
        title,
        teamMeetingKey: teamMeetingKeyUpdate,
        meetingUrl,
        location,
        description,
        startsAt,
        endsAt,
        attendeeEmails: canonicalAttendeeEmails,
        updatedAt: new Date(),
      },
      setWhere: sql`(
        ${calendarEvents.title},
        ${calendarEvents.meetingUrl},
        ${calendarEvents.location},
        ${calendarEvents.description},
        ${calendarEvents.startsAt},
        ${calendarEvents.endsAt},
        ${calendarEvents.attendeeEmails}
      ) is distinct from (
        excluded.title,
        excluded.meeting_url,
        excluded.location,
        excluded.description,
        excluded.starts_at,
        excluded.ends_at,
        excluded.attendee_emails
      ) or ${calendarEvents.teamMeetingKey} is distinct from ${teamMeetingKeyComparison}`,
    })
    .returning({
      id: calendarEvents.id,
      removed: calendarOccurrenceRemoved,
      teamMeetingKey: calendarEvents.teamMeetingKey,
    });
  const calendarEventChanged = Boolean(persistedCalendarEvent);
  const calendarEvent =
    persistedCalendarEvent ??
    (await findCalendarEvent({
      connectionId: input.connection.id,
      externalEventId: input.event.externalEventId,
    }));

  if (!calendarEvent) {
    throw new Error("Calendar event persistence failed");
  }
  if (calendarEvent.removed) {
    return {
      action: "skipped" as const,
      calendarEventId: calendarEvent.id,
      reason: "ignored_event" as const,
    };
  }

  const activeTeamMeetingKey =
    teamMeetingKey ?? calendarEvent.teamMeetingKey ?? null;

  if (
    !input.connection.autoJoinEnabled &&
    !ignoredImportedEvent &&
    !input.historicalRepair
  ) {
    return {
      action: "skipped" as const,
      calendarEventId: calendarEvent.id,
      reason: "auto_join_disabled" as const,
    };
  }

  let existingMeeting: ExistingMeeting | null = await findExistingMeeting({
    teamId: input.connection.teamId,
    calendarEventId: calendarEvent.id,
    externalEventId: input.event.externalEventId,
    teamMeetingKey: activeTeamMeetingKey,
  });
  if (
    existingMeeting?.calendarEventId === calendarEvent.id &&
    existingMeeting.teamMeetingKey?.includes(":guests:") &&
    existingMeeting.teamMeetingKey !== activeTeamMeetingKey
  ) {
    const [sibling] = await db.select({ id: calendarEvents.id }).from(calendarEvents)
      .where(and(
        eq(calendarEvents.teamId, input.connection.teamId),
        eq(calendarEvents.teamMeetingKey, existingMeeting.teamMeetingKey),
        ne(calendarEvents.id, calendarEvent.id),
      )).limit(1);
    if (sibling) {
      await db.update(meetings).set({ calendarEventId: sibling.id, updatedAt: new Date() })
        .where(and(eq(meetings.id, existingMeeting.id), eq(meetings.calendarEventId, calendarEvent.id)));
      existingMeeting = null;
    }
  }
  // Historical repair only restores the library record; it never schedules capture.
  if (input.historicalRepair) {
    if (
      !isPastCalendarEvent({ startsAt, endsAt }) ||
      input.event.isDeleted ||
      autoJoinSuppressed ||
      (!hasLocalMeetingDetails && !platform)
    ) {
      return {
        action: "skipped" as const,
        calendarEventId: calendarEvent.id,
        reason: "ignored_event" as const,
      };
    }
    if (!existingMeeting) {
      await db.insert(meetings).values({
        id: randomUUID(),
        teamId: input.connection.teamId,
        ownerUserId: input.connection.userId,
        calendarEventId: calendarEvent.id,
        teamMeetingKey: activeTeamMeetingKey,
        title,
        titleSource: "calendar",
        platform: platform ?? "in_person",
        status: "missed",
        meetingUrl,
        startedAt: startsAt,
        endedAt: endsAt,
      }).onConflictDoNothing();
      existingMeeting = await findExistingMeeting({
        teamId: input.connection.teamId,
        calendarEventId: calendarEvent.id,
        externalEventId: input.event.externalEventId,
        teamMeetingKey: activeTeamMeetingKey,
      });
      if (!existingMeeting) {
        throw new Error("Historical calendar meeting creation failed");
      }
    }
    // Also complete access writes on a retry after a partially successful insert.
    await syncMeetingParticipantAccess({
      attendeeEmails,
      meetingId: existingMeeting.id,
      ownerUserId: existingMeeting.ownerUserId,
      teamId: input.connection.teamId,
    });
    if (input.connection.workspaceDomain) {
      await applyMeetingShareRules({
        connectionId: input.connection.id,
        externalEventId: input.event.externalEventId,
        attendeeEmails,
        meetingId: existingMeeting.id,
        ownerUserId: existingMeeting.ownerUserId,
        teamId: input.connection.teamId,
        title: getCalendarMeetingTitle(existingMeeting, title),
        workspaceDomain: input.connection.workspaceDomain,
      });
    }
    return {
      action: "repaired" as const,
      calendarEventId: calendarEvent.id,
      meetingId: existingMeeting.id,
    };
  }
  let participantAccessSynced = false;
  let shareRulesApplied = false;
  const isPastRepairEvent =
    input.repairMode && isPastCalendarEvent({ startsAt, endsAt });
  const localMeeting =
    !meetingUrl && hasLocalMeetingDetails && !input.event.isDeleted && !autoJoinSuppressed;
  const hasSchedulableNextOccurrence = Boolean((meetingUrl && platform) || localMeeting);
  const locationReminderNeedsRepair = Boolean(
    existingMeeting &&
      localMeeting &&
      (await hasUndispatchedLocationReminder({
        meetingId: existingMeeting.id,
        userId: input.connection.userId,
      })),
  );

  if (
    existingMeeting &&
    hasSchedulableNextOccurrence &&
    shouldCreateNewRecordedMeetingOccurrence({
      meeting: existingMeeting,
      startsAt,
      endsAt,
    })
  ) {
    existingMeeting = null;
  }
  const recoverRescheduledRecording = existingMeeting
    ? await canSafelyRecoverRescheduledRecording({
        endsAt,
        meeting: existingMeeting,
        meetingUrl,
        startsAt,
      })
    : false;
  const ownedByActiveSiblingCalendarEvent = Boolean(
    existingMeeting &&
      isMeetingOwnedByActiveSiblingCalendarEvent({
        currentCalendarEventId: calendarEvent.id,
        meeting: existingMeeting,
        teamMeetingKey: activeTeamMeetingKey,
      }),
  );
  const isAuthenticatedSync = Boolean(getDatabaseClaimsJson());

  if (
    existingMeeting &&
    isAuthenticatedSync &&
    (ownedByActiveSiblingCalendarEvent ||
      isMeetingOwnedByAnotherUser(
        existingMeeting,
        input.connection.userId,
      ))
  ) {
    return {
      action: "skipped" as const,
      calendarEventId: calendarEvent.id,
      meetingId: existingMeeting.id,
      meetingUrl: meetingUrl ?? undefined,
      reason: "already_scheduled" as const,
    };
  }

  if (existingMeeting && !ignoredImportedEvent) {
    await syncMeetingParticipantAccess({
      attendeeEmails,
      meetingId: existingMeeting.id,
      ownerUserId: existingMeeting.ownerUserId,
      teamId: input.connection.teamId,
    });
    participantAccessSynced = true;
  }

  if (
    existingMeeting &&
    !ignoredImportedEvent &&
    calendarEventChanged &&
    input.connection.workspaceDomain
  ) {
    await applyMeetingShareRules({
      connectionId: input.connection.id,
      externalEventId: input.event.externalEventId,
      attendeeEmails,
      meetingId: existingMeeting.id,
      ownerUserId: existingMeeting.ownerUserId,
      teamId: input.connection.teamId,
      title: getCalendarMeetingTitle(existingMeeting, title),
      workspaceDomain: input.connection.workspaceDomain,
    });
    shareRulesApplied = true;
  }

  // Someone replaced this meeting's link by hand. Keep that link and its bot,
  // but still follow the calendar's time and title. Cancelling, declining or
  // ignoring the event still flows through below.
  if (
    existingMeeting?.meetingUrlSource === "manual" &&
    existingMeeting.meetingUrl &&
    !input.event.isDeleted &&
    !autoJoinSuppressed
  ) {
    return syncManualLinkCalendarMeeting({
      calendarEventId: calendarEvent.id,
      endsAt,
      existingMeeting: { ...existingMeeting, meetingUrl: existingMeeting.meetingUrl },
      startsAt,
      title,
    });
  }

  if (existingMeeting && ownedByActiveSiblingCalendarEvent) {
    return {
      action: "skipped" as const,
      calendarEventId: calendarEvent.id,
      meetingId: existingMeeting.id,
      meetingUrl: meetingUrl ?? undefined,
      reason: "already_scheduled" as const,
    };
  }

  if (
    existingMeeting &&
    !ignoredImportedEvent &&
    !calendarEventChanged &&
    !locationReminderNeedsRepair &&
    !needsUnchangedCalendarEventRepair({
      calendarEventId: calendarEvent.id,
      event: input.event,
      existingMeeting,
      forceBotConfigRefresh: input.forceBotConfigRefresh,
      meetingUrl,
      platform,
      recoverRescheduledRecording,
      startsAt,
      endsAt,
      teamMeetingKey: activeTeamMeetingKey,
      title,
    })
  ) {
    return {
      action: "skipped" as const,
      calendarEventId: calendarEvent.id,
      meetingId: existingMeeting.id,
      meetingUrl: meetingUrl ?? undefined,
      reason: "already_scheduled" as const,
    };
  }

  // Local capture protects the record, but a pending cloud bot still has
  // to leave when its invitation or supported link goes away.
  const removePendingBot =
    existingMeeting?.status === "scheduled" &&
    existingMeeting.recallBotId &&
    !existingMeeting.recallRecordingId &&
    existingMeeting.botState !== "in_call" &&
    (!platform || platform === "microsoft_teams");
  if (
    existingMeeting &&
    !ignoredImportedEvent &&
    !localMeeting &&
    !removePendingBot &&
    !recoverRescheduledRecording &&
    hasCalendarCapture(existingMeeting)
  ) {
    await cancelLocationRemindersForMeeting(existingMeeting.id);
    return {
      action: "skipped" as const,
      calendarEventId: calendarEvent.id,
      meetingId: existingMeeting.id,
      meetingUrl: meetingUrl ?? undefined,
      reason: "already_scheduled" as const,
    };
  }

  if (!meetingUrl) {
    if (isPastRepairEvent && !existingMeeting) {
      return {
        action: "skipped" as const,
        calendarEventId: calendarEvent.id,
        reason: "missing_meeting_link" as const,
      };
    }

    if (localMeeting) {
      if (
        existingMeeting &&
        ((!removePendingBot && hasCalendarCapture(existingMeeting)) ||
          ((existingMeeting.status === "missed" ||
            existingMeeting.status === "cancelled") &&
            isPastCalendarEvent({ startsAt, endsAt })))
      ) {
        if (existingMeeting.platform !== "in_person") {
          await db.update(meetings).set({
            platform: "in_person",
            updatedAt: new Date(),
          }).where(eq(meetings.id, existingMeeting.id));
        }
        return {
          action: "skipped" as const,
          calendarEventId: calendarEvent.id,
          meetingId: existingMeeting.id,
          reason: "already_scheduled" as const,
        };
      }
      if (existingMeeting?.recallBotId) {
        if (input.event.recallCalendarEventId) {
          await retireRecallCalendarEventBot({
            botId: existingMeeting.recallBotId,
            calendarEventId: input.event.recallCalendarEventId,
          });
        } else {
          await retireScheduledRecallBot(existingMeeting.recallBotId);
        }
      }
      return syncLocationCalendarMeeting({
        connection: input.connection,
        calendarEvent,
        attendeeEmails,
        externalEventId: input.event.externalEventId,
        existingMeeting,
        title,
        startsAt,
        endsAt,
        teamMeetingKey: activeTeamMeetingKey,
      });
    }

    if (autoJoinSuppressed) {
      if (
        ignoredImportedEvent &&
        existingMeeting &&
        (shouldPreserveIgnoredCalendarMeeting(existingMeeting) ||
          (existingMeeting.status === "recording" &&
            (ignoredCalendarEventSource === "flight" ||
              ignoredCalendarEventSource === "reservation")))
      ) {
        await cancelLocationRemindersForMeeting(existingMeeting.id);

        return {
          action: "skipped" as const,
          calendarEventId: calendarEvent.id,
          meetingId: existingMeeting.id,
          reason: "ignored_event" as const,
        };
      }

      if (existingMeeting) {
        await cancelScheduledMeetingBotFromCalendar({
          meeting: existingMeeting,
          endsAt,
          meetingUrl: null,
          nextStatus: "cancelled",
          recallCalendarEventId: input.event.recallCalendarEventId,
          startsAt,
          title: getCalendarMeetingTitle(existingMeeting, title),
          titleSource: getCalendarMeetingTitleSource(existingMeeting),
          durableBotCleanup: ignoredImportedEvent,
        });

        if (ignoredImportedEvent) {
          await cancelLocationRemindersForMeeting(existingMeeting.id);
        }

        return {
          action: "skipped" as const,
          calendarEventId: calendarEvent.id,
          meetingId: existingMeeting.id,
          reason: ignoredImportedEvent
            ? ("ignored_event" as const)
            : ("missing_meeting_link" as const),
        };
      }

      return {
        action: "skipped" as const,
        calendarEventId: calendarEvent.id,
        reason: ignoredImportedEvent
          ? ("ignored_event" as const)
          : ("missing_meeting_link" as const),
      };
    }

    if (existingMeeting?.status === "scheduled") {
      if (
        await hasOtherActiveCalendarEventForTeamMeeting({
          teamId: input.connection.teamId,
          calendarEvent,
          teamMeetingKey: activeTeamMeetingKey,
        })
      ) {
        return {
          action: "skipped" as const,
          calendarEventId: calendarEvent.id,
          meetingId: existingMeeting.id,
          reason: "shared_meeting_still_scheduled" as const,
        };
      }

      await cancelScheduledMeetingBotFromCalendar({
        meeting: existingMeeting,
        endsAt,
        meetingUrl: null,
        recallCalendarEventId: input.event.recallCalendarEventId,
        calendarEventDeleted: input.event.isDeleted === true,
        startsAt,
        title: getCalendarMeetingTitle(existingMeeting, title),
        titleSource: getCalendarMeetingTitleSource(existingMeeting),
      });

      return {
        action: "skipped" as const,
        calendarEventId: calendarEvent.id,
        meetingId: existingMeeting.id,
        reason: "missing_meeting_link" as const,
      };
    }

    return {
      action: "skipped" as const,
      calendarEventId: calendarEvent.id,
      reason: "missing_meeting_link" as const,
    };
  }

  if (!platform) {
    if (existingMeeting?.status === "scheduled") {
      if (
        await hasOtherActiveCalendarEventForTeamMeeting({
          teamId: input.connection.teamId,
          calendarEvent,
          teamMeetingKey: activeTeamMeetingKey,
        })
      ) {
        return {
          action: "skipped" as const,
          calendarEventId: calendarEvent.id,
          meetingId: existingMeeting.id,
          meetingUrl,
          reason: "shared_meeting_still_scheduled" as const,
        };
      }

      await cancelScheduledMeetingBotFromCalendar({
        meeting: existingMeeting,
        endsAt,
        meetingUrl,
        recallCalendarEventId: input.event.recallCalendarEventId,
        startsAt,
        title: getCalendarMeetingTitle(existingMeeting, title),
        titleSource: getCalendarMeetingTitleSource(existingMeeting),
      });

      return {
        action: "skipped" as const,
        calendarEventId: calendarEvent.id,
        meetingId: existingMeeting.id,
        meetingUrl,
        reason: "unsupported_meeting_link" as const,
      };
    }

    return {
      action: "skipped" as const,
      calendarEventId: calendarEvent.id,
      meetingUrl,
      reason: "unsupported_meeting_link" as const,
    };
  }

  if (platform === "microsoft_teams") {
    return syncLocalRecorderCalendarMeeting({
      attendeeEmails,
      calendarEvent,
      connection: input.connection,
      endsAt,
      event: input.event,
      existingMeeting,
      isPastRepairEvent: Boolean(isPastRepairEvent),
      meetingUrl,
      startsAt,
      teamMeetingKey: activeTeamMeetingKey,
      title,
    });
  }

  if (existingMeeting) {
    await cancelLocationRemindersForMeeting(existingMeeting.id);
  }

  if (isPastRepairEvent && !existingMeeting) {
    return {
      action: "skipped" as const,
      calendarEventId: calendarEvent.id,
      meetingUrl,
      reason: "already_scheduled" as const,
    };
  }

  if (existingMeeting?.status === "failed" && isPastCalendarEvent({ startsAt, endsAt })) {
    await markMeetingMissedFromCalendar({
      meetingId: existingMeeting.id,
      title: getCalendarMeetingTitle(existingMeeting, title),
      platform,
      meetingUrl,
      startsAt,
      endsAt,
      teamMeetingKey: activeTeamMeetingKey,
      recallBotId: existingMeeting.recallBotId,
      titleSource: getCalendarMeetingTitleSource(existingMeeting),
    });

    return {
      action: "skipped" as const,
      calendarEventId: calendarEvent.id,
      meetingId: existingMeeting.id,
      meetingUrl,
      reason: "already_scheduled" as const,
    };
  }

  if (isPastRepairEvent && existingMeeting && !existingMeeting.recallBotId) {
    return {
      action: "skipped" as const,
      calendarEventId: calendarEvent.id,
      meetingId: existingMeeting.id,
      meetingUrl,
      reason: "already_scheduled" as const,
    };
  }

  if (roomClient) {
    const room = { teamId: input.connection.teamId, meetingUrl };
    const activeBot = await findActiveMeetingBot(roomClient, {
      ...room,
      standaloneOnly: true,
    });
    if (activeBot) {
      const shared = await shareActiveMeetingBot(roomClient, activeBot, {
        ...room,
        userId: input.connection.userId,
      });
      return {
        action: "skipped" as const,
        calendarEventId: calendarEvent.id,
        ...(shared ? { meetingId: activeBot.id } : {}),
        meetingUrl,
        reason: "already_scheduled" as const,
      };
    }
  }

  if (existingMeeting?.recallBotId) {
    return syncExistingCalendarMeeting({
      meeting: existingMeeting,
      accountDomain: input.connection.workspaceDomain,
      event: input.event,
      calendarEvent,
      title,
      platform,
      meetingUrl,
      startsAt,
      endsAt,
      teamId: input.connection.teamId,
      creditLimitUsdMicros: input.connection.creditLimitUsdMicros,
      teamMeetingKey: activeTeamMeetingKey,
      forceScheduleBot: input.forceBotConfigRefresh,
      recoverRescheduledRecording,
    });
  }

  let meeting: ExistingMeeting | { id: string; ownerUserId: string } | null =
    existingMeeting;
  if (!meeting) {
    const meetingId = randomUUID();

    try {
      await db.insert(meetings).values({
        id: meetingId,
        teamId: input.connection.teamId,
        ownerUserId: input.connection.userId,
        calendarEventId: calendarEvent.id,
        teamMeetingKey: activeTeamMeetingKey,
        title,
        titleSource: "calendar",
        platform,
        status: "scheduled",
        meetingUrl,
        startedAt: startsAt,
        endedAt: endsAt,
      });
      meeting = { id: meetingId, ownerUserId: input.connection.userId };
    } catch (error) {
      if (!isTeamMeetingKeyUniqueConflict(error) || !activeTeamMeetingKey) {
        throw error;
      }

      existingMeeting = await findExistingMeeting({
        teamId: input.connection.teamId,
        calendarEventId: calendarEvent.id,
        externalEventId: input.event.externalEventId,
        teamMeetingKey: activeTeamMeetingKey,
      });

      if (!existingMeeting) {
        return {
          action: "skipped" as const,
          calendarEventId: calendarEvent.id,
          meetingUrl,
          reason: "already_scheduled" as const,
        };
      }

      if (
        hasCalendarCapture(existingMeeting) ||
        (getDatabaseClaimsJson() &&
          (isMeetingOwnedByActiveSiblingCalendarEvent({
            currentCalendarEventId: calendarEvent.id,
            meeting: existingMeeting,
            teamMeetingKey: activeTeamMeetingKey,
          }) ||
            isMeetingOwnedByAnotherUser(existingMeeting, input.connection.userId)))
      ) {
        return {
          action: "skipped" as const,
          calendarEventId: calendarEvent.id,
          meetingId: existingMeeting.id,
          meetingUrl,
          reason: "already_scheduled" as const,
        };
      }

      meeting = existingMeeting;
    }
  }

  if (existingMeeting?.recallBotId) {
    return syncExistingCalendarMeeting({
      meeting: existingMeeting,
      accountDomain: input.connection.workspaceDomain,
      event: input.event,
      calendarEvent,
      title,
      platform,
      meetingUrl,
      startsAt,
      endsAt,
      teamId: input.connection.teamId,
      creditLimitUsdMicros: input.connection.creditLimitUsdMicros,
      teamMeetingKey: activeTeamMeetingKey,
      forceScheduleBot: true,
      recoverRescheduledRecording,
    });
  }

  if (!meeting) {
    throw new Error("Meeting creation failed");
  }

  if (!participantAccessSynced) {
    await syncMeetingParticipantAccess({
      attendeeEmails,
      meetingId: meeting.id,
      ownerUserId: meeting.ownerUserId,
      teamId: input.connection.teamId,
    });
  }

  if (input.connection.workspaceDomain && !shareRulesApplied) {
    await applyMeetingShareRules({
      connectionId: input.connection.id,
      externalEventId: input.event.externalEventId,
      attendeeEmails,
      meetingId: meeting.id,
      ownerUserId: meeting.ownerUserId,
      teamId: input.connection.teamId,
      title: getCalendarMeetingTitle(
        existingMeeting,
        title,
      ),
      workspaceDomain: input.connection.workspaceDomain,
    });
  }

  let botCleanup: ScheduledRecallBot["cleanup"] = null;

  try {
    const scheduledBot = await scheduleBotForCalendarEvent({
      creditLimitUsdMicros: input.connection.creditLimitUsdMicros,
      accountDomain: input.connection.workspaceDomain,
      organizationDomain: existingMeeting?.botOrganizationDomain,
      event: input.event,
      meetingUrl,
      startsAt,
      teamId: input.connection.teamId,
      teamMeetingKey: activeTeamMeetingKey,
      calendarEventId: calendarEvent.id,
      meetingId: meeting.id,
    });
    botCleanup = scheduledBot.cleanup;
    const recallBotId = getRecallBotResponseId(
      scheduledBot.response,
      getRecallCalendarEventBotDeduplicationKey({
        event: input.event,
        teamMeetingKey: activeTeamMeetingKey,
      }),
    );

    if (!recallBotId) {
      throw new Error("Recall bot response missing id");
    }

    if (botCleanup?.kind === "calendar_event") {
      botCleanup = { ...botCleanup, botId: recallBotId };
    }

    const updateResult = await db
      .update(meetings)
      .set({
        recallBotId,
        teamMeetingKey: activeTeamMeetingKey,
        title: getCalendarMeetingTitle(
          "titleSource" in meeting ? meeting : null,
          title,
        ),
        titleSource:
          existingMeeting?.titleSource === "manual"
            ? "manual"
            : "calendar",
        platform,
        meetingUrl,
        startedAt: startsAt,
        endedAt: endsAt,
        status: "scheduled",
        updatedAt: new Date(),
      })
      .where(unchangedCalendarSchedule(existingMeeting ?? {
        id: meeting.id, recallBotId: null, status: "scheduled",
      }));

    botCleanup = null;
    if (updateResult?.rowCount === 0) {
      const winner = await retireUnclaimedCalendarBot(meeting.id, recallBotId);
      if (!winner) throw new Error("Calendar meeting update failed");
      return {
        action: "skipped" as const,
        calendarEventId: calendarEvent.id,
        meetingId: meeting.id,
        meetingUrl,
        reason: "already_scheduled" as const,
      };
    }

    return {
      action: "scheduled" as const,
      calendarEventId: calendarEvent.id,
      meetingId: meeting.id,
      meetingUrl,
      platform,
      recallBotId,
    };
  } catch (error) {
    await cleanupScheduledRecallBot(botCleanup);
    await markMeetingFailed(meeting.id, null);
    await recordCalendarAutoJoinFailure({
      calendarEventId: calendarEvent.id,
      error,
      event: input.event,
      meetingId: meeting.id,
      meetingUrl,
      reason: "schedule_bot_failed",
      startsAt,
      teamId: input.connection.teamId,
      title,
      userId: input.connection.userId,
    });

    throw error;
  }
}
