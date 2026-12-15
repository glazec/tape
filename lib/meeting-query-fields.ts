import { currentRecordingCondition } from "@/lib/current-audio-asset";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { calendarEvents, meetingAttendees, meetings, recordings } from "@/db/schema";
import { buildSmartMeetingTitle } from "@/lib/meeting-intelligence";
import {
  EMPTY_MEETING_RELATION_OVERRIDES,
  type MeetingRelationOverrides,
} from "@/lib/meeting-relation-graph";
import { loadTeamMeetingRelationOverrides } from "@/lib/meeting-relations";

export const uuidSchema = z.uuid();

export function getTranscriptDurationMs(durationMs?: number | null) {
  return typeof durationMs === "number" && durationMs > 0
    ? durationMs
    : undefined;
}

export function latestRecordingDurationMsSubquery(meetingId: typeof meetings.id) {
  return sql<number | null>`(
    select ${recordings.durationMs}
    from ${recordings}
    where ${recordings.meetingId} = ${meetingId}
      and ${currentRecordingCondition(meetingId)}
      and ${recordings.durationMs} > 0
    order by ${recordings.createdAt} desc
    limit 1
  )`;
}

export function latestRecordingStartedAtSubquery(meetingId: typeof meetings.id) {
  return sql<Date | null>`(
    select ${recordings.startedAt}
    from ${recordings}
    where ${recordings.meetingId} = ${meetingId}
      and ${currentRecordingCondition(meetingId)}
    order by ${recordings.createdAt} desc
    limit 1
  )`.mapWith(recordings.startedAt);
}

export function latestRecordingEndedAtSubquery(meetingId: typeof meetings.id) {
  return sql<Date | null>`(
    select ${recordings.endedAt}
    from ${recordings}
    where ${recordings.meetingId} = ${meetingId}
      and ${currentRecordingCondition(meetingId)}
    order by ${recordings.createdAt} desc
    limit 1
  )`.mapWith(recordings.endedAt);
}

export function getMeetingDisplayTitle(input: {
  title: string;
  attendeeEmails: unknown;
  workspaceDomain?: string | null;
  workspaceName?: string | null;
}) {
  if (!input.workspaceDomain) {
    return input.title;
  }

  return buildSmartMeetingTitle({
    eventTitle: input.title,
    attendeeEmails: getStringAttendeeEmails(input.attendeeEmails),
    workspaceDomain: input.workspaceDomain,
    workspaceName: input.workspaceName,
  });
}

function getStringAttendeeEmails(attendeeEmails: unknown) {
  if (!Array.isArray(attendeeEmails)) {
    return [];
  }

  return attendeeEmails.filter(
    (email): email is string =>
      typeof email === "string" && email.trim().length > 0,
  );
}

export async function loadTeamMeetingRelationOverridesSafe(
  teamId: string,
): Promise<MeetingRelationOverrides> {
  try {
    return await loadTeamMeetingRelationOverrides(teamId);
  } catch {
    return EMPTY_MEETING_RELATION_OVERRIDES;
  }
}

export function getMeetingAttendeeEmailsSnapshot() {
  return sql<string[]>`coalesce(
    ${calendarEvents.attendeeEmails},
    (
      select jsonb_agg(${meetingAttendees.email} order by ${meetingAttendees.email})
      from ${meetingAttendees}
      where ${meetingAttendees.meetingId} = ${meetings.id}
    ),
    '[]'::jsonb
  )`;
}
