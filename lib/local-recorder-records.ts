import { and, eq, inArray, sql } from "drizzle-orm";
import { databaseSql, db } from "@/db/client";
import {
  localRecorderDevices,
  localRecordingAttempts,
  mediaAssets,
  meetings,
  teamMemberships,
  teams,
  transcriptJobs,
  users,
} from "@/db/schema";
import {
  getLocalRecorderEligibility,
  isWithinLocalRecorderAutoClaimWindow,
} from "@/lib/local-recorder-policy";
import { getMeetingManagerCondition } from "@/lib/meeting-write-policy";
import { reconcileMeetingSharingForMeeting } from "@/lib/meeting-share-rules";
import { createRecallDesktopSdkUpload, getRecallApiBaseUrl } from "@/lib/vendors/recall";
import type { WorkspaceContext } from "@/lib/workspace";
import {
  getStartedLocalRecorderAttempt,
  hashLocalRecorderValue,
  recallSdkFallbackNotificationState,
  createFallbackIntentId,
  activeAttemptStates,
  LocalRecorderUploadError,
} from "@/lib/local-recorder-attempts";
import {
  getLocalRecorderAutomaticMeetingCondition,
  getLatestRecallBotState,
} from "@/lib/local-recorder-monitoring";

export {
  type LocalRecorderMeetingItem,
  type LocalRecorderMonitoringStatus,
  isLocalRecorderCandidateVisibleInLookup,
  isLocalRecorderMonitoringMeetingCurrent,
  listMissedLocalRecorderMeetings,
  getLocalRecorderMonitoringWindowCondition,
  getLocalRecorderMonitoringStatus,
} from "@/lib/local-recorder-monitoring";
export {
  type LocalRecorderUploadAssetIds,
  buildLocalRecorderTranscriptionEvent,
  prepareLocalRecorderRecordingUpload,
  completeLocalRecorderRecordingUpload,
  authorizeLocalRecorderMultipartUpload,
} from "@/lib/local-recorder-uploads";
export {
  isRecallDesktopSdkFallbackIntent,
  LocalRecorderUploadError,
} from "@/lib/local-recorder-attempts";

export async function getLocalRecorderAccount(workspace: WorkspaceContext) {
  const [account] = await db
    .select({ email: users.email, workspaceName: teams.name })
    .from(teamMemberships)
    .innerJoin(users, eq(users.id, teamMemberships.userId))
    .innerJoin(teams, eq(teams.id, teamMemberships.teamId))
    .where(
      and(
        eq(teamMemberships.userId, workspace.userId),
        eq(teamMemberships.teamId, workspace.teamId),
      ),
    )
    .limit(1);

  return account ?? null;
}

const manualRecordingIntentTtlMs = 6 * 60 * 60 * 1000;

export async function createRecallDesktopSdkUploadForLocalRecorder(input: {
  clientRecordingId: string;
  deviceId: string;
  fallbackIntentId: string;
  requestUrl: string;
  workspace: WorkspaceContext;
}) {
  const attempt = await getStartedLocalRecorderAttempt({
    deviceId: input.deviceId,
    fallbackIntentId: input.fallbackIntentId,
    workspace: input.workspace,
  });
  const sdkUpload = await createRecallDesktopSdkUpload({
    webhookUrl: input.requestUrl,
    metadata: {
      clientRecordingId: input.clientRecordingId,
      ...(attempt.claimedAt ? { localRecordingStartedAt: attempt.claimedAt.toISOString() } : {}),
      fallbackIntentId: input.fallbackIntentId,
      meetingId: attempt.meetingId,
      source: "local_recorder_sdk",
      teamId: input.workspace.teamId,
      userId: input.workspace.userId,
    },
  });

  return {
    fallbackIntentId: input.fallbackIntentId,
    meetingId: attempt.meetingId,
    recallApiUrl: getRecallApiBaseUrl(),
    sdkUploadId: getSdkUploadId(sdkUpload),
    uploadToken: getSdkUploadToken(sdkUpload),
  };
}

export async function markRecallDesktopSdkFallback(input: {
  deviceId: string;
  fallbackIntentId: string;
  workspace: WorkspaceContext;
}) {
  const deviceIdHash = await hashLocalRecorderValue(input.deviceId);
  const fallbackIntentIdHash = await hashLocalRecorderValue(
    input.fallbackIntentId,
  );
  const [attempt] = await db
    .select({ id: localRecordingAttempts.id })
    .from(localRecordingAttempts)
    .where(
      and(
        eq(localRecordingAttempts.userId, input.workspace.userId),
        eq(localRecordingAttempts.deviceIdHash, deviceIdHash),
        eq(localRecordingAttempts.fallbackIntentIdHash, fallbackIntentIdHash),
        eq(localRecordingAttempts.attemptState, "started"),
      ),
    )
    .limit(1);

  if (!attempt) {
    return { marked: false };
  }

  await db
    .update(localRecordingAttempts)
    .set({
      notificationState: recallSdkFallbackNotificationState,
      updatedAt: new Date(),
    })
    .where(eq(localRecordingAttempts.id, attempt.id));

  return { marked: true };
}

export async function createManualLocalRecorderIntent(input: {
  deviceId: string;
  now: Date;
  title?: string | null;
  workspace: WorkspaceContext;
}) {
  const deviceIdHash = await hashLocalRecorderValue(input.deviceId);
  const title = input.title?.trim() || "Manual recording";
  const fallbackIntentId = createFallbackIntentId();
  const fallbackIntentIdHash = await hashLocalRecorderValue(fallbackIntentId);

  await db
    .insert(localRecorderDevices)
    .values({
      appVersion: null,
      deviceIdHash,
      lastSeenAt: input.now,
      teamId: input.workspace.teamId,
      userId: input.workspace.userId,
    })
    .onConflictDoUpdate({
      target: [
        localRecorderDevices.teamId,
        localRecorderDevices.userId,
        localRecorderDevices.deviceIdHash,
      ],
      set: { lastSeenAt: input.now },
    });

  const [meeting] = await db
    .insert(meetings)
    .values({
      ownerUserId: input.workspace.userId,
      platform: "in_person",
      startedAt: input.now,
      status: "recording",
      teamId: input.workspace.teamId,
      title,
    })
    .returning({ id: meetings.id, title: meetings.title });

  await reconcileMeetingSharingForMeeting(meeting.id);

  await db.insert(localRecordingAttempts).values({
    attemptState: "started",
    claimedAt: input.now,
    deviceIdHash,
    expiresAt: new Date(input.now.getTime() + manualRecordingIntentTtlMs),
    fallbackIntentIdHash,
    meetingId: meeting.id,
    notificationState: "manual",
    userId: input.workspace.userId,
  });

  return {
    fallbackIntentId,
    meetingTitle: meeting.title,
  };
}

export async function claimLocalRecorderIntent(input: {
  deviceId: string;
  explicit?: boolean;
  fallbackIntentId: string;
  now: Date;
  workspace: WorkspaceContext;
}) {
  const deviceIdHash = await hashLocalRecorderValue(input.deviceId);
  const fallbackIntentIdHash = await hashLocalRecorderValue(
    input.fallbackIntentId,
  );
  const [attempt] = await db
    .select({
      attemptState: localRecordingAttempts.attemptState,
      activeTranscriptJob: sql<boolean>`exists (
        select 1 from ${transcriptJobs}
        where ${transcriptJobs.meetingId} = ${meetings.id}
          and ${transcriptJobs.status} in ('queued', 'running', 'completed')
      )`,
      endedAt: meetings.endedAt,
      expiresAt: localRecordingAttempts.expiresAt,
      id: localRecordingAttempts.id,
      meetingUrl: meetings.meetingUrl,
      meetingId: localRecordingAttempts.meetingId,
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
    .from(localRecordingAttempts)
    .innerJoin(meetings, eq(meetings.id, localRecordingAttempts.meetingId))
    .where(
      and(
        eq(meetings.teamId, input.workspace.teamId),
        getMeetingManagerCondition(input.workspace),
        eq(localRecordingAttempts.userId, input.workspace.userId),
        eq(localRecordingAttempts.deviceIdHash, deviceIdHash),
        eq(localRecordingAttempts.fallbackIntentIdHash, fallbackIntentIdHash),
      ),
    )
    .limit(1);

  if (!attempt || attempt.expiresAt < input.now || !["notified", "started"].includes(attempt.attemptState)) {
    return { claimed: false, reason: "expired_or_missing" as const };
  }

  const eligibility = getLocalRecorderEligibility(
    {
      activeTranscriptJob: attempt.activeTranscriptJob,
      endedAt: attempt.endedAt,
      latestRecallCode: null,
      latestRecallStatus: null,
      meetingId: attempt.meetingId,
      meetingUrl: attempt.meetingUrl,
      recallAudioAsset: attempt.recallAudioAsset,
      recallRecordingId: attempt.recallRecordingId,
      startedAt: attempt.startedAt,
      status: attempt.status,
    },
    { now: input.now },
  );

  if (!eligibility.eligible) {
    return { claimed: false, reason: "no_longer_eligible" as const };
  }

  // Server-authoritative ad-hoc policy: an auto (non-explicit) claim only
  // attaches to a meeting that is live now. Explicit claims (the user tapped a
  // specific meeting or its notification) are always honored within the
  // eligibility window above. `explicit` defaults to true so older clients,
  // which send no flag, keep their existing behavior.
  if (
    input.explicit === false &&
    !isWithinLocalRecorderAutoClaimWindow({
      startedAt: attempt.startedAt,
      endedAt: attempt.endedAt,
      now: input.now,
    })
  ) {
    return { claimed: false, reason: "ad_hoc_recommended" as const };
  }

  const activePrimary = await db
    .select({ id: localRecordingAttempts.id })
    .from(localRecordingAttempts)
    .where(
      and(
        eq(localRecordingAttempts.meetingId, attempt.meetingId),
        inArray(localRecordingAttempts.attemptState, activeAttemptStates),
      ),
    )
    .limit(1);

  if (activePrimary[0] && activePrimary[0].id !== attempt.id) {
    return { claimed: false, reason: "already_recording" as const };
  }

  try {
    const [, claimed] = await databaseSql.transaction((tx) => [
      tx`select pg_advisory_xact_lock(hashtextextended(${`recording-timeline:${attempt.meetingId}`}, 0))`,
      tx`update local_recording_attempts a
        set attempt_state = 'started', claimed_at = ${input.now}, updated_at = ${input.now}
        from meetings m
        where a.id = ${attempt.id}::uuid and a.meeting_id = ${attempt.meetingId}::uuid
          and a.user_id = ${input.workspace.userId}::uuid
          and a.device_id_hash = ${deviceIdHash} and a.fallback_intent_id_hash = ${fallbackIntentIdHash}
          and a.attempt_state in ('notified', 'started') and a.expires_at >= ${input.now}
          and m.id = a.meeting_id and m.team_id = ${input.workspace.teamId}::uuid
          and (m.owner_user_id = ${input.workspace.userId}::uuid or exists (
            select 1 from team_memberships membership where membership.team_id = m.team_id
              and membership.user_id = ${input.workspace.userId}::uuid and membership.role in ('owner', 'admin')
          ))
          and (m.status in ('scheduled', 'missed', 'failed') or (m.status = 'processing'
            and not exists (select 1 from transcript_jobs j where j.meeting_id = m.id and j.status in ('queued', 'running', 'completed'))))
          and m.recall_recording_id is null
          and not exists (select 1 from media_assets asset where asset.meeting_id = m.id and asset.source = 'recall' and asset.type = 'audio')
        returning a.id`,
    ]);
    if (!claimed.length) {
      return { claimed: false, reason: "expired_or_missing" as const };
    }
  } catch (error) {
    if (isLocalRecorderPrimaryClaimConflict(error)) {
      return { claimed: false, reason: "already_recording" as const };
    }

    throw error;
  }

  return {
    claimed: true, meetingTitle: attempt.title, meetingId: attempt.meetingId,
    startsAt: attempt.startedAt?.toISOString() ?? null,
    endsAt: attempt.endedAt?.toISOString() ?? null,
  };
}

export function isLocalRecorderPrimaryClaimConflict(error: unknown) {
  if (!error || typeof error !== "object") {
    return false;
  }

  const candidate = error as { code?: unknown; constraint?: unknown };

  return (
    candidate.code === "23505" &&
    candidate.constraint === "local_recording_attempts_primary_active_unique"
  );
}

export async function authorizeLocalRecorderNotification(input: {
  deviceId: string;
  fallbackIntentId: string;
  now: Date;
  workspace: WorkspaceContext;
}) {
  const deviceIdHash = await hashLocalRecorderValue(input.deviceId);
  const fallbackIntentIdHash = await hashLocalRecorderValue(
    input.fallbackIntentId,
  );
  const [attempt] = await db
    .select({
      activeTranscriptJob: sql<boolean>`exists (
        select 1 from ${transcriptJobs}
        where ${transcriptJobs.meetingId} = ${meetings.id}
          and ${transcriptJobs.status} in ('queued', 'running', 'completed')
      )`,
      endedAt: meetings.endedAt,
      expiresAt: localRecordingAttempts.expiresAt,
      id: localRecordingAttempts.id,
      meetingId: localRecordingAttempts.meetingId,
      meetingUrl: meetings.meetingUrl,
      recallAudioAsset: sql<boolean>`exists (
        select 1 from ${mediaAssets}
        where ${mediaAssets.meetingId} = ${meetings.id}
          and ${mediaAssets.source} = 'recall'
          and ${mediaAssets.type} = 'audio'
      )`,
      recallBotId: meetings.recallBotId,
      recallRecordingId: meetings.recallRecordingId,
      startedAt: meetings.startedAt,
      status: meetings.status,
    })
    .from(localRecordingAttempts)
    .innerJoin(meetings, eq(meetings.id, localRecordingAttempts.meetingId))
    .where(
      and(
        eq(meetings.teamId, input.workspace.teamId),
        getLocalRecorderAutomaticMeetingCondition(input.workspace),
        eq(localRecordingAttempts.userId, input.workspace.userId),
        eq(localRecordingAttempts.deviceIdHash, deviceIdHash),
        eq(localRecordingAttempts.fallbackIntentIdHash, fallbackIntentIdHash),
        eq(localRecordingAttempts.attemptState, "notified"),
      ),
    )
    .limit(1);

  if (!attempt || attempt.expiresAt < input.now) {
    return { allowed: false, reason: "expired_or_missing" as const };
  }

  const recallState = await getLatestRecallBotState(attempt.recallBotId);
  const eligibility = getLocalRecorderEligibility(
    {
      activeTranscriptJob: attempt.activeTranscriptJob,
      endedAt: attempt.endedAt,
      latestRecallCode: recallState.latestRecallCode,
      latestRecallStatus: recallState.latestRecallStatus,
      meetingId: attempt.meetingId,
      meetingUrl: attempt.meetingUrl,
      recallAudioAsset: attempt.recallAudioAsset,
      recallRecordingId: attempt.recallRecordingId,
      startedAt: attempt.startedAt,
      status: attempt.status,
    },
    { now: input.now },
  );

  if (!eligibility.eligible) {
    await db
      .update(localRecordingAttempts)
      .set({ notificationState: "cancelled", updatedAt: input.now })
      .where(eq(localRecordingAttempts.id, attempt.id));

    return { allowed: false, reason: eligibility.reason };
  }

  await db
    .update(localRecordingAttempts)
    .set({ notificationState: "authorized", updatedAt: input.now })
    .where(eq(localRecordingAttempts.id, attempt.id));

  return { allowed: true };
}

export async function markLocalRecorderNotificationDelivered(input: {
  deviceId: string;
  fallbackIntentId: string;
  now: Date;
  workspace: WorkspaceContext;
}) {
  const deviceIdHash = await hashLocalRecorderValue(input.deviceId);
  const fallbackIntentIdHash = await hashLocalRecorderValue(
    input.fallbackIntentId,
  );
  const [attempt] = await db
    .select({
      expiresAt: localRecordingAttempts.expiresAt,
      id: localRecordingAttempts.id,
    })
    .from(localRecordingAttempts)
    .where(
      and(
        eq(localRecordingAttempts.userId, input.workspace.userId),
        eq(localRecordingAttempts.deviceIdHash, deviceIdHash),
        eq(localRecordingAttempts.fallbackIntentIdHash, fallbackIntentIdHash),
        eq(localRecordingAttempts.attemptState, "notified"),
      ),
    )
    .limit(1);

  if (!attempt || attempt.expiresAt < input.now) {
    return { marked: false, reason: "expired_or_missing" as const };
  }

  await db
    .update(localRecordingAttempts)
    .set({ notificationState: "shown", updatedAt: input.now })
    .where(eq(localRecordingAttempts.id, attempt.id));

  return { marked: true };
}

export async function failLocalRecorderIntent(input: {
  deviceId: string;
  errorMessage: string | null;
  fallbackIntentId: string;
  now: Date;
  workspace: WorkspaceContext;
}) {
  const deviceIdHash = await hashLocalRecorderValue(input.deviceId);
  const fallbackIntentIdHash = await hashLocalRecorderValue(
    input.fallbackIntentId,
  );
  const [attempt] = await db
    .select({
      id: localRecordingAttempts.id,
      meetingId: localRecordingAttempts.meetingId,
    })
    .from(localRecordingAttempts)
    .where(
      and(
        eq(localRecordingAttempts.userId, input.workspace.userId),
        eq(localRecordingAttempts.deviceIdHash, deviceIdHash),
        eq(localRecordingAttempts.fallbackIntentIdHash, fallbackIntentIdHash),
        inArray(localRecordingAttempts.attemptState, ["started", "sealed", "uploading"]),
      ),
    )
    .limit(1);

  if (!attempt) {
    return { failed: false, reason: "expired_or_missing" as const };
  }

  await db
    .update(localRecordingAttempts)
    .set({
      attemptState: "failed",
      errorMessage: input.errorMessage?.slice(0, 500) ?? null,
      updatedAt: input.now,
    })
    .where(eq(localRecordingAttempts.id, attempt.id));

  // Without this, a meeting whose recording failed client-side stays shown
  // as "Recording" on the dashboard forever.
  await db
    .update(meetings)
    .set({ status: "failed", updatedAt: input.now })
    .where(
      and(
        eq(meetings.id, attempt.meetingId),
        inArray(meetings.status, ["recording", "processing"]),
        sql`not exists (select 1 from local_recording_attempts other where other.meeting_id = ${meetings.id} and other.id <> ${attempt.id}::uuid and other.attempt_state in ('started', 'sealed', 'uploading', 'uploaded', 'completed'))`,
        sql`not exists (select 1 from recordings saved where saved.meeting_id = ${meetings.id})`,
      ),
    );

  return { failed: true };
}

function getSdkUploadId(value: unknown) {
  if (!value || typeof value !== "object") {
    throw new LocalRecorderUploadError("Recall Desktop SDK upload is invalid");
  }

  const id = (value as { id?: unknown }).id;

  if (typeof id !== "string" || !id.trim()) {
    throw new LocalRecorderUploadError("Recall Desktop SDK upload is invalid");
  }

  return id.trim();
}

function getSdkUploadToken(value: unknown) {
  if (!value || typeof value !== "object") {
    throw new LocalRecorderUploadError("Recall Desktop SDK upload is invalid");
  }

  const uploadToken = (value as { upload_token?: unknown; uploadToken?: unknown })
    .upload_token ?? (value as { uploadToken?: unknown }).uploadToken;

  if (typeof uploadToken !== "string" || !uploadToken.trim()) {
    throw new LocalRecorderUploadError("Recall Desktop SDK upload is invalid");
  }

  return uploadToken.trim();
}

// Metadata records the meeting at SDK upload creation time. The attempt is the
// authoritative destination and is frozen before any completed artifact writes.
export async function resolveLocalRecorderSdkMeeting(fallbackIntentId: string) {
  const tokenHash = await hashLocalRecorderValue(fallbackIntentId);
  const [attempt] = await databaseSql`
    update local_recording_attempts
    set attempt_state = case when attempt_state in ('started', 'uploading') then 'sealed' else attempt_state end,
      updated_at = now()
    where fallback_intent_id_hash = ${tokenHash}
      and attempt_state in ('started', 'sealed', 'uploading', 'uploaded', 'completed')
      and notification_state <> 'recall_sdk_fallback'
    returning meeting_id
  ` as Array<{ meeting_id: string }>;
  return attempt?.meeting_id ?? null;
}

export async function markLocalRecorderSdkIntentTerminal(
  fallbackIntentId: string,
  state: "completed" | "failed",
) {
  const tokenHash = await hashLocalRecorderValue(fallbackIntentId);
  await databaseSql`
    update local_recording_attempts
    set attempt_state = ${state}, updated_at = now()
    where fallback_intent_id_hash = ${tokenHash}
      and attempt_state in ('sealed', 'uploading', 'uploaded')
      and notification_state <> 'recall_sdk_fallback'
  `;
}
