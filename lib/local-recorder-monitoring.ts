import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { db } from "@/db/client";
import {
  localRecorderDevices,
  localRecordingAttempts,
  mediaAssets,
  meetingAccess,
  meetingAccessSources,
  meetings,
  transcriptJobs,
  users,
} from "@/db/schema";
import {
  getLocalRecorderEligibility,
  type LocalRecorderCandidate,
} from "@/lib/local-recorder-policy";
import { getMeetingManagerCondition } from "@/lib/meeting-write-policy";
import { retrieveRecallBot } from "@/lib/vendors/recall";
import type { WorkspaceContext } from "@/lib/workspace";
import {
  hashLocalRecorderValue,
  findLocalRecorderAttempt,
  createFallbackIntentId,
} from "@/lib/local-recorder-attempts";

export type LocalRecorderMeetingItem = {
  displayTimeWindow: {
    endsAt: string | null;
    startsAt: string;
  };
  expiresAt: string;
  fallbackIntentId: string;
  title: string;
};

type LocalRecorderBotStatus =
  | "not_planned"
  | "planned"
  | "in_meeting_room"
  | "joined"
  | "recording"
  | "done"
  | "failed"
  | "cancelled";

type LocalRecorderMonitoringMeeting = {
  botStatus: LocalRecorderBotStatus;
  botStatusDetail: string;
  botStatusLabel: string;
  endsAt: string | null;
  meetingId: string;
  startsAt: string;
  title: string;
};

export type LocalRecorderMonitoringStatus = {
  missedMeetings: LocalRecorderMeetingItem[];
  nextMeeting: LocalRecorderMonitoringMeeting | null;
};

const scheduleLookbackMs = 30 * 60 * 1000;

export function isLocalRecorderCandidateVisibleInLookup(input: {
  now: Date;
  startedAt: Date | null;
}) {
  return Boolean(input.startedAt && input.startedAt <= input.now);
}

export function isLocalRecorderMonitoringMeetingCurrent(input: {
  endedAt: Date | null;
  now: Date;
  startedAt: Date | null;
}) {
  return Boolean(
    input.startedAt &&
      input.startedAt <= input.now &&
      (input.endedAt ? input.endedAt >= input.now : input.startedAt.getTime() >= input.now.getTime() - scheduleLookbackMs),
  );
}

export function pendingOrCompletedTranscriptJobExists() {
  return sql<boolean>`exists (
    select 1 from ${transcriptJobs}
    where ${transcriptJobs.meetingId} = ${meetings.id}
      and ${transcriptJobs.status} in ('queued', 'running', 'completed')
  )`;
}

export async function registerDeviceAndCreateFallbackIntents(input: {
  appVersion?: string | null;
  deviceId: string;
  now: Date;
  permissionReadiness?: Record<string, unknown>;
  workspace: WorkspaceContext;
}): Promise<LocalRecorderMeetingItem[]> {
  const deviceIdHash = await hashLocalRecorderValue(input.deviceId);

  await db
    .insert(localRecorderDevices)
    .values({
      appVersion: input.appVersion ?? null,
      deviceIdHash,
      lastSeenAt: input.now,
      permissionReadiness: input.permissionReadiness ?? {},
      teamId: input.workspace.teamId,
      userId: input.workspace.userId,
    })
    .onConflictDoUpdate({
      target: [
        localRecorderDevices.teamId,
        localRecorderDevices.userId,
        localRecorderDevices.deviceIdHash,
      ],
      set: {
        appVersion: input.appVersion ?? null,
        lastSeenAt: input.now,
        permissionReadiness: input.permissionReadiness ?? {},
        updatedAt: input.now,
      },
    });

  const rows = await db
    .select({
      hasPendingOrCompletedTranscriptJob: pendingOrCompletedTranscriptJobExists(),
      endedAt: meetings.endedAt,
      id: meetings.id,
      meetingUrl: meetings.meetingUrl,
      recallBotId: meetings.recallBotId,
      recallAudioAsset: sql<boolean>`exists (
        select 1 from ${mediaAssets}
        where ${mediaAssets.meetingId} = ${meetings.id}
          and ${mediaAssets.source} = 'recall'
          and ${mediaAssets.type} = 'audio'
      )`,
      recallRecordingId: meetings.recallRecordingId,
      startedAt: meetings.startedAt,
      status: meetings.status,
      title: meetings.title,
    })
    .from(meetings)
    .where(
      and(
        eq(meetings.teamId, input.workspace.teamId),
        getLocalRecorderAutomaticMeetingCondition(input.workspace),
        isNotNull(meetings.meetingUrl),
        isNotNull(meetings.startedAt),
        lte(meetings.startedAt, input.now),
      ),
    )
    .orderBy(desc(meetings.startedAt))
    .limit(50);
  const items: LocalRecorderMeetingItem[] = [];
  const recallLookupDeadline = AbortSignal.timeout(3_000);

  for (const row of rows) {
    if (!isLocalRecorderCandidateVisibleInLookup({ now: input.now, startedAt: row.startedAt })) {
      continue;
    }

    const candidate: LocalRecorderCandidate = {
      hasPendingOrCompletedTranscriptJob: row.hasPendingOrCompletedTranscriptJob,
      endedAt: row.endedAt,
      latestRecallCode: null,
      latestRecallStatus: null,
      meetingId: row.id,
      meetingUrl: row.meetingUrl,
      recallAudioAsset: row.recallAudioAsset,
      recallRecordingId: row.recallRecordingId,
      startedAt: row.startedAt,
      status: row.status,
    };
    let eligibility = getLocalRecorderEligibility(candidate, {
      now: input.now,
    });

    if (!eligibility.eligible || !row.startedAt) {
      continue;
    }

    if (row.recallBotId) {
      if (recallLookupDeadline.aborted) continue;
      const recallState = await getLatestRecallBotState(
        row.recallBotId,
        recallLookupDeadline,
      );
      // Recheck next poll if there was no time to confirm the bot's status.
      if (recallLookupDeadline.aborted) continue;
      eligibility = getLocalRecorderEligibility(
        { ...candidate, ...recallState },
        { now: input.now },
      );
      if (!eligibility.eligible) continue;
    }

    const activeAttempt = await findLocalRecorderAttempt({
      deviceIdHash,
      meetingId: row.id,
      userId: input.workspace.userId,
    });

    if (activeAttempt) {
      continue;
    }

    const fallbackIntentId = createFallbackIntentId();
    const fallbackIntentIdHash =
      await hashLocalRecorderValue(fallbackIntentId);

    await db.insert(localRecordingAttempts).values({
      attemptState: "notified",
      deviceIdHash,
      expiresAt: eligibility.expiresAt,
      fallbackIntentIdHash,
      meetingId: row.id,
      notificationState: "pending",
      userId: input.workspace.userId,
    });

    items.push({
      displayTimeWindow: {
        endsAt: row.endedAt?.toISOString() ?? null,
        startsAt: row.startedAt.toISOString(),
      },
      expiresAt: eligibility.expiresAt.toISOString(),
      fallbackIntentId,
      title: row.title,
    });
  }

  return items;
}

// Automatic monitoring follows personal participation, not workspace admin visibility.
export function getLocalRecorderAutomaticMeetingCondition(workspace: WorkspaceContext) {
  return and(
    getMeetingManagerCondition(workspace),
    or(
      eq(meetings.ownerUserId, workspace.userId),
      sql`exists (
        select 1 from ${meetingAccess}
        join ${users} on ${users.id} = ${meetingAccess.userId}
        join ${meetingAccessSources}
          on ${meetingAccessSources.meetingId} = ${meetingAccess.meetingId}
          and ${meetingAccessSources.recipientEmail} = lower(${users.email})
        where ${meetingAccess.meetingId} = ${meetings.id}
          and ${meetingAccess.userId} = ${workspace.userId}
          and ${meetingAccessSources.source} = 'participant'
          and ${meetingAccessSources.revokedAt} is null
          and ${meetingAccess.revokedAt} is null
      )`,
    ),
  );
}

export function getLocalRecorderMonitoringWindowCondition(now: Date) {
  return or(
    gte(meetings.startedAt, now),
    and(
      lte(meetings.startedAt, now),
      or(
        gte(meetings.endedAt, now),
        and(isNull(meetings.endedAt), gte(meetings.startedAt, new Date(now.getTime() - scheduleLookbackMs))),
      ),
    ),
  );
}

export async function pollLocalRecorderAndPrepareFallbacks(input: {
  appVersion?: string | null;
  deviceId: string;
  now: Date;
  permissionReadiness?: Record<string, unknown>;
  workspace: WorkspaceContext;
}): Promise<LocalRecorderMonitoringStatus> {
  const missedMeetings = await registerDeviceAndCreateFallbackIntents(input);
  const [row] = await db
    .select({
      endedAt: meetings.endedAt,
      id: meetings.id,
      recallBotId: meetings.recallBotId,
      recallRecordingId: meetings.recallRecordingId,
      startedAt: meetings.startedAt,
      status: meetings.status,
      title: meetings.title,
    })
    .from(meetings)
    .where(
      and(
        eq(meetings.teamId, input.workspace.teamId),
        getLocalRecorderAutomaticMeetingCondition(input.workspace),
        isNotNull(meetings.startedAt),
        inArray(meetings.status, ["scheduled", "recording"]),
        getLocalRecorderMonitoringWindowCondition(input.now),
      ),
    )
    .orderBy(
      desc(sql`case when ${meetings.status} = 'recording' then 1 else 0 end`),
      desc(sql`case when ${meetings.startedAt} <= ${input.now} and (${meetings.endedAt} >= ${input.now} or (${meetings.endedAt} is null and ${meetings.startedAt} >= ${new Date(input.now.getTime() - scheduleLookbackMs)})) then 1 else 0 end`),
      asc(meetings.startedAt),
    )
    .limit(1);

  return {
    missedMeetings,
    nextMeeting: row?.startedAt
      ? {
          botStatus: getLocalRecorderBotStatus(row, input.now),
          botStatusDetail: getLocalRecorderBotStatusDetail(row, input.now),
          botStatusLabel: getLocalRecorderBotStatusLabel(row, input.now),
          endsAt: row.endedAt?.toISOString() ?? null,
          meetingId: row.id,
          startsAt: row.startedAt.toISOString(),
          title: row.title,
        }
      : null,
  };
}

export async function getLatestRecallBotState(
  recallBotId: string | null,
  signal?: AbortSignal,
) {
  if (!recallBotId) {
    return {
      latestRecallCode: null,
      latestRecallStatus: null,
    };
  }

  try {
    const bot = signal
      ? await retrieveRecallBot(recallBotId, signal)
      : await retrieveRecallBot(recallBotId);
    return extractLatestRecallBotState(bot);
  } catch {
    return {
      latestRecallCode: null,
      latestRecallStatus: null,
    };
  }
}

function extractLatestRecallBotState(bot: unknown) {
  const record = getRecord(bot);
  const statusChange = getLatestRecallStatusChange(record?.status_changes);

  return {
    latestRecallCode:
      getString(record?.sub_code) ??
      getString(record?.subCode) ??
      getString(statusChange?.sub_code) ??
      getString(statusChange?.subCode),
    latestRecallStatus:
      getString(record?.status) ??
      getString(record?.status_code) ??
      getString(record?.statusCode) ??
      getString(record?.code) ??
      getString(statusChange?.status) ??
      getString(statusChange?.status_code) ??
      getString(statusChange?.statusCode) ??
      getString(statusChange?.code),
  };
}

function getLatestRecallStatusChange(value: unknown) {
  if (!Array.isArray(value)) {
    return null;
  }

  for (const item of value.slice().reverse()) {
    const record = getRecord(item);

    if (record) {
      return record;
    }
  }

  return null;
}

function getRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function getString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function getLocalRecorderBotStatus(
  meeting: {
    endedAt: Date | null;
    recallBotId: string | null;
    recallRecordingId: string | null;
    startedAt: Date | null;
    status: string;
  },
  now: Date,
): LocalRecorderBotStatus {
  if (meeting.status === "cancelled") {
    return "cancelled";
  }

  if (meeting.status === "failed" || meeting.status === "missed") {
    return "failed";
  }

  if (meeting.status === "recording" && meeting.recallBotId) {
    return meeting.recallRecordingId ? "recording" : "joined";
  }

  if (
    meeting.status === "processing" ||
    meeting.status === "ready" ||
    meeting.recallRecordingId
  ) {
    return "done";
  }

  if (!meeting.recallBotId) {
    return "not_planned";
  }

  if (
    meeting.startedAt &&
    meeting.startedAt <= now &&
    (!meeting.endedAt || meeting.endedAt >= now)
  ) {
    return "in_meeting_room";
  }

  return "planned";
}

function getLocalRecorderBotStatusLabel(
  meeting: {
    endedAt: Date | null;
    recallBotId: string | null;
    recallRecordingId: string | null;
    startedAt: Date | null;
    status: string;
  },
  now: Date,
) {
  switch (getLocalRecorderBotStatus(meeting, now)) {
    case "cancelled":
      return "Cancelled";
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    case "in_meeting_room":
      return "In meeting room";
    case "joined":
      return "Joined";
    case "not_planned":
      return "Not planned";
    case "planned":
      return "Planned";
    case "recording":
      return "Recording";
  }
}

function getLocalRecorderBotStatusDetail(
  meeting: {
    endedAt: Date | null;
    recallBotId: string | null;
    recallRecordingId: string | null;
    startedAt: Date | null;
    status: string;
  },
  now: Date,
) {
  switch (getLocalRecorderBotStatus(meeting, now)) {
    case "cancelled":
      return "Meeting was cancelled";
    case "done":
      return "Bot recording finished";
    case "failed":
      return "Bot could not record";
    case "in_meeting_room":
      return "Bot is waiting or joining";
    case "joined":
      return "Bot joined the call";
    case "not_planned":
      return "No bot is scheduled";
    case "planned":
      return "Bot is scheduled";
    case "recording":
      return "Bot is recording";
  }
}
