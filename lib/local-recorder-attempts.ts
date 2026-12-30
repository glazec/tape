import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { localRecordingAttempts, meetings } from "@/db/schema";
import {
  canUploadLocalRecorderAttempt,
  isLocalRecorderUploadMatch,
} from "@/lib/local-recorder-policy";
import { getMeetingManagerCondition } from "@/lib/meeting-write-policy";
import type { WorkspaceContext } from "@/lib/workspace";

const intentTokenBytes = 18;
export const activeAttemptStates = ["started", "uploading", "uploaded"];
export const recallSdkFallbackNotificationState = "recall_sdk_fallback";

export async function isRecallDesktopSdkFallbackIntent(
  fallbackIntentId: string,
) {
  const fallbackIntentIdHash = await hashLocalRecorderValue(fallbackIntentId);
  const [attempt] = await db
    .select({ notificationState: localRecordingAttempts.notificationState })
    .from(localRecordingAttempts)
    .where(
      eq(localRecordingAttempts.fallbackIntentIdHash, fallbackIntentIdHash),
    )
    .limit(1);

  return attempt?.notificationState === recallSdkFallbackNotificationState;
}

export async function requireUploadableAttemptOrFailLateStart(input: {
  clientRecordingId: string;
  deviceId: string;
  fallbackIntentId: string;
  recordingStartedAt: Date;
  workspace: WorkspaceContext;
}) {
  const deviceIdHash = await hashLocalRecorderValue(input.deviceId);
  const fallbackIntentIdHash = await hashLocalRecorderValue(
    input.fallbackIntentId,
  );
  const [attempt] = await db
    .select({
      attemptState: localRecordingAttempts.attemptState,
      expiresAt: localRecordingAttempts.expiresAt,
      id: localRecordingAttempts.id,
      meetingId: localRecordingAttempts.meetingId,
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

  if (!attempt) {
    throw new LocalRecorderUploadError("No matching local recording intent");
  }

  if (
    !canUploadLocalRecorderAttempt({
      attemptState: attempt.attemptState,
      intentExpiresAt: attempt.expiresAt,
      intentMeetingId: attempt.meetingId,
      meetingId: attempt.meetingId,
      recordingStartedAt: input.recordingStartedAt,
    })
  ) {
    if (
      ["started", "sealed", "uploading"].includes(attempt.attemptState) &&
      input.recordingStartedAt > attempt.expiresAt
    ) {
      const now = new Date();
      const errorMessage =
        "Recording start time does not match the claimed intent";
      await failPendingRecordingAttempt(attempt, errorMessage, now);
      throw new LocalRecorderUploadError(errorMessage);
    }

    throw new LocalRecorderUploadError("No matching local recording intent");
  }

  return attempt;
}

// Failure belongs to this attempt even if its destination changed after the
// read. Only the row that actually transitioned may fail its current meeting.
export async function failPendingRecordingAttempt(
  attempt: { id: string },
  errorMessage: string | null,
  now: Date,
) {
  const [failed] = await db
    .update(localRecordingAttempts)
    .set({
      attemptState: "failed",
      errorMessage: errorMessage?.slice(0, 500) ?? null,
      updatedAt: now,
    })
    .where(and(
      eq(localRecordingAttempts.id, attempt.id),
      inArray(localRecordingAttempts.attemptState, ["started", "sealed", "uploading"]),
    ))
    .returning({ meetingId: localRecordingAttempts.meetingId });
  if (!failed) return { failed: false, reason: "expired_or_missing" as const };

  // Without this, a meeting whose recording failed client-side stays shown
  // as "Recording" on the dashboard forever.
  await db
    .update(meetings)
    .set({ status: "failed", updatedAt: now })
    .where(
      and(
        eq(meetings.id, failed.meetingId),
        inArray(meetings.status, ["recording", "processing"]),
        sql`${meetings.botState} is distinct from 'recording'`,
        sql`not exists (select 1 from local_recording_attempts other where other.meeting_id = ${meetings.id} and other.id <> ${attempt.id}::uuid and other.attempt_state in ('started', 'sealed', 'uploading', 'uploaded', 'completed'))`,
        sql`not exists (select 1 from recordings saved where saved.meeting_id = ${meetings.id})`,
      ),
    );

  return { failed: true };
}

export async function getRetryableLocalRecorderAttempt(input: {
  clientRecordingId: string;
  deviceId: string;
  fallbackIntentId: string;
  recordingStartedAt: Date;
  workspace: WorkspaceContext;
}) {
  const deviceIdHash = await hashLocalRecorderValue(input.deviceId);
  const fallbackIntentIdHash = await hashLocalRecorderValue(
    input.fallbackIntentId,
  );
  const [attempt] = await db
    .select({
      attemptState: localRecordingAttempts.attemptState,
      expiresAt: localRecordingAttempts.expiresAt,
      id: localRecordingAttempts.id,
      meetingId: localRecordingAttempts.meetingId,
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

  if (
    !attempt ||
    !["started", "sealed", "uploading", "uploaded", "completed"].includes(attempt.attemptState) ||
    !isLocalRecorderUploadMatch({
      intentExpiresAt: attempt.expiresAt,
      intentMeetingId: attempt.meetingId,
      meetingId: attempt.meetingId,
      recordingStartedAt: input.recordingStartedAt,
    })
  ) {
    throw new LocalRecorderUploadError("No matching local recording intent");
  }

  return attempt;
}

export async function getStartedLocalRecorderAttempt(input: {
  deviceId: string;
  fallbackIntentId: string;
  workspace: WorkspaceContext;
}) {
  const deviceIdHash = await hashLocalRecorderValue(input.deviceId);
  const fallbackIntentIdHash = await hashLocalRecorderValue(
    input.fallbackIntentId,
  );
  const [attempt] = await db
    .select({
      attemptState: localRecordingAttempts.attemptState,
      claimedAt: localRecordingAttempts.claimedAt,
      expiresAt: localRecordingAttempts.expiresAt,
      id: localRecordingAttempts.id,
      meetingId: localRecordingAttempts.meetingId,
    })
    .from(localRecordingAttempts)
    .where(
      and(
        eq(localRecordingAttempts.userId, input.workspace.userId),
        eq(localRecordingAttempts.deviceIdHash, deviceIdHash),
        eq(localRecordingAttempts.fallbackIntentIdHash, fallbackIntentIdHash),
      ),
    )
    .limit(1);

  if (
    !attempt ||
    attempt.expiresAt < new Date() ||
    attempt.attemptState !== "started"
  ) {
    throw new LocalRecorderUploadError("No active local recording intent");
  }

  return attempt;
}

export class LocalRecorderUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalRecorderUploadError";
  }
}

export async function findLocalRecorderAttempt(input: {
  deviceIdHash: string;
  meetingId: string;
  userId: string;
}) {
  const rows = await db
    .select({ id: localRecordingAttempts.id })
    .from(localRecordingAttempts)
    .where(
      and(
        eq(localRecordingAttempts.meetingId, input.meetingId),
        eq(localRecordingAttempts.userId, input.userId),
        eq(localRecordingAttempts.deviceIdHash, input.deviceIdHash),
        inArray(localRecordingAttempts.attemptState, [
          "notified",
          "started",
          "uploading",
          "uploaded",
        ]),
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

export function createFallbackIntentId() {
  const bytes = crypto.getRandomValues(new Uint8Array(intentTokenBytes));

  return Buffer.from(bytes).toString("base64url");
}

export async function hashLocalRecorderValue(value: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );

  return Buffer.from(digest).toString("base64url");
}
