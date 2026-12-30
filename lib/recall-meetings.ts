import { and, eq, inArray, notInArray, sql } from "drizzle-orm";

import { db } from "@/db/client";
import { meetings } from "@/db/schema";
import { inngest } from "@/inngest/client";
import { fetchAndPersistRecallParticipantTimeline } from "@/lib/meeting-participant-timeline";
import { verifyOrClaimRecallBot } from "@/lib/meeting-bot-lineage";
import { getRecallRecordingReadiness } from "@/lib/recall-recording-readiness";
import { isRecallDesktopSdkFallbackIntent, resolveLocalRecorderSdkMeeting, markLocalRecorderSdkIntentTerminal } from "@/lib/local-recorder-records";
import { createRecallRecordingTranscription } from "@/lib/transcription-records";
import type { normalizeRecallWebhook } from "@/lib/vendors/recall";
import {
  findRecallRecordingMediaUrl,
  findRecallRecordingTiming,
  findRecallSpeakerTimelineUrl,
  retrieveRecallBot,
  retrieveRecallRecording,
} from "@/lib/vendors/recall";

type RecallWebhookEvent = ReturnType<typeof normalizeRecallWebhook>;

const terminalRecallStatusCodes = new Set([
  "failed",
  "fatal",
  "error",
  "cancel",
  "canceled",
  "cancelled",
]);
const completedRecallStatusCodes = new Set(["done", "complete", "completed"]);

type RecallMeetingUpdate =
  | {
      action: "update";
      meetingId: string;
      recallBotId: string | null;
      recallRecordingId: string | null;
      /** Undefined leaves the stored state alone; null clears it. */
      botState?: "joining" | "waiting_room" | "in_call" | null;
      status:
        | "scheduled"
        | "recording"
        | "processing"
        | "failed"
        | "missed"
        | null;
    }
  | {
      action: "skip";
      reason: "missing_meeting_id" | "recording_deleted";
    };

export function buildRecallMeetingUpdate(
  event: RecallWebhookEvent,
): RecallMeetingUpdate {
  if (event.eventType.toLowerCase() === "recording.deleted") {
    return { action: "skip", reason: "recording_deleted" };
  }

  const meetingId = getMetadataString(
    event.metadata,
    "meetingId",
    "meeting_id",
  );

  if (!meetingId) {
    return { action: "skip", reason: "missing_meeting_id" };
  }

  const status = mapRecallStatus(event);
  const code = (event.code ?? event.statusCode ?? "").toLowerCase();
  const eventType = event.eventType.toLowerCase();
  const isJoining = code === "joining_call" || eventType === "bot.joining_call";
  const botState = isRecallWaitingRoom(event)
    ? "waiting_room"
    : isJoining
      ? "joining"
      : isRecallInCallWithoutRecording(event)
        ? "in_call"
        : status
          ? null
          : undefined;

  return {
    action: "update",
    meetingId,
    recallBotId: event.botId,
    recallRecordingId: event.recordingId,
    ...(botState === undefined ? {} : { botState }),
    status,
  };
}

export async function applyRecallMeetingEvent(event: RecallWebhookEvent) {
  const isLocalSdk = getMetadataString(event.metadata, "source") === "local_recorder_sdk";
  if (isLocalSdk) {
    const token = getMetadataString(event.metadata, "fallbackIntentId", "fallback_intent_id");
    if (token && await isRecallDesktopSdkFallbackIntent(token)) {
      return { action: "skip" as const, reason: "local_fallback_active" as const };
    }
    if (!["sdk_upload.complete", "sdk_upload.failed"].includes(event.eventType.toLowerCase())) {
      return { action: "skip" as const, reason: "awaiting_sdk_completion" as const };
    }
    const meetingId = token ? await resolveLocalRecorderSdkMeeting(token) : null;
    if (!meetingId) return { action: "skip" as const, reason: "missing_recording_attempt" as const };
    event = { ...event, metadata: { ...event.metadata, meetingId } };
  }
  const update = buildRecallMeetingUpdate(event);

  if (update.action === "skip") {
    return update;
  }

  const bot = update.recallBotId
    ? { botId: update.recallBotId, meetingId: update.meetingId }
    : null;
  if (bot && !(await verifyOrClaimRecallBot(bot))) {
    return { action: "skip" as const, reason: "stale_bot" as const };
  }

  const status =
    update.status === "missed" && (await hasRecordingEvidence(update.meetingId))
      ? null
      : update.status;

  const confirmedCapture = bot && !isLocalSdk && status === "recording" && (
    event.eventType.toLowerCase() === "bot.in_call_recording" ||
    (event.code ?? event.statusCode)?.toLowerCase() === "in_call_recording"
  );
  const result = await db
    .update(meetings)
    .set({
      recallRecordingId: update.recallRecordingId ?? undefined,
      botState: confirmedCapture
        ? "recording"
        : update.botState === "joining"
          ? sql`case when ${meetings.botState} in ('waiting_room', 'in_call') then ${meetings.botState} else 'joining' end`
          : update.botState === "waiting_room"
            ? sql`case when ${meetings.botState} = 'in_call' then 'in_call' else 'waiting_room' end`
            : update.botState,
      status: status ?? undefined,
      updatedAt: new Date(),
    })
    .where(and(
      eq(meetings.id, update.meetingId),
      bot ? eq(meetings.recallBotId, bot.botId) : undefined,
      notInArray(meetings.status, ["ready", "cancelled"]),
      ...(status === "scheduled" || update.botState
        ? [eq(meetings.status, "scheduled")]
        : []),
      ...(status === "recording" ? [inArray(meetings.status, ["scheduled", "recording"])] : []),
      ...(isLocalSdk && status === "failed" ? [
        sql`not exists (select 1 from local_recording_attempts active where active.meeting_id = ${meetings.id} and active.attempt_state = 'started')`,
        sql`not exists (select 1 from recordings saved where saved.meeting_id = ${meetings.id})`,
      ] : []),
    ));

  // A calendar sync may replace the bot after verification. A late media
  // event on the same bot can still be useful even when status is final.
  if (bot && result?.rowCount === 0 && !(await verifyOrClaimRecallBot(bot))) {
    return { action: "skip" as const, reason: "stale_bot" as const };
  }

  const shouldQueueTranscription =
    status === "processing" && shouldQueueRecallRecordingTranscription(event);
  const shouldQueueVideoFrames = shouldQueueRecallVideoFrames(event);

  if (
    update.recallRecordingId &&
    (shouldQueueTranscription || shouldQueueVideoFrames)
  ) {
    const queued = await queueRecallRecordingProcessing(update, event.metadata, {
      shouldQueueTranscription,
      shouldQueueVideoFrames,
      videoFrameReadiness: getVideoFrameReadiness(event),
    });
    const token = getMetadataString(event.metadata, "fallbackIntentId", "fallback_intent_id");
    if (isLocalSdk && queued !== undefined && token) {
      await markLocalRecorderSdkIntentTerminal(token, queued ? "completed" : "failed");
    }
  }
  if (isLocalSdk && status === "failed") {
    const token = getMetadataString(event.metadata, "fallbackIntentId", "fallback_intent_id");
    if (token) await markLocalRecorderSdkIntentTerminal(token, "failed");
  }

  return update;
}

function shouldQueueRecallRecordingTranscription(event: RecallWebhookEvent) {
  const eventType = event.eventType.toLowerCase();
  const subCode = event.subCode?.toLowerCase() ?? "";

  return (
    eventType === "recording.done" ||
    eventType === "sdk_upload.complete" ||
    subCode === "recording_done"
  );
}

function getVideoFrameReadiness(event: RecallWebhookEvent) {
  return event.eventType.toLowerCase() === "video_mixed.done" ||
    event.subCode?.toLowerCase() === "video_mixed_done"
    ? "video-mixed"
    : "recording";
}

function shouldQueueRecallVideoFrames(event: RecallWebhookEvent) {
  const eventType = event.eventType.toLowerCase();
  const subCode = event.subCode?.toLowerCase() ?? "";

  return (
    eventType === "recording.done" ||
    eventType === "sdk_upload.complete" ||
    eventType === "video_mixed.done" ||
    subCode === "recording_done"
  );
}

async function queueRecallRecordingProcessing(
  update: Extract<RecallMeetingUpdate, { action: "update" }>,
  metadata: Record<string, unknown>,
  options: {
    shouldQueueTranscription: boolean;
    shouldQueueVideoFrames: boolean;
    videoFrameReadiness: string;
  },
) {
  if (!update.recallRecordingId) {
    return;
  }

  const recallArtifact = update.recallBotId
    ? await retrieveRecallBot(update.recallBotId)
    : update.recallRecordingId
      ? await retrieveRecallRecording(update.recallRecordingId)
      : null;

  if (!recallArtifact) {
    throw new Error("Recall recording is not available");
  }

  const readiness = update.recallBotId
    ? await getRecallRecordingReadiness(
        recallArtifact,
        update.recallRecordingId,
      )
    : null;

  if (readiness?.action === "wait") {
    if (
      readiness.reason === "media_unavailable" &&
      hasTerminalRecallMediaFailure(recallArtifact, update.recallRecordingId)
    ) {
      await db
        .update(meetings)
        .set({
          status: "failed",
          updatedAt: new Date(),
        })
        .where(eq(meetings.id, update.meetingId));
      return;
    }

    throw new Error(`Recall recording is not ready: ${readiness.reason}`);
  }

  const audioUrl =
    readiness?.action === "ready"
      ? readiness.audioUrl
      : findRecallRecordingMediaUrl(recallArtifact, update.recallRecordingId);
  const speakerTimelineUrl = findRecallSpeakerTimelineUrl(
    recallArtifact,
    update.recallRecordingId,
  );

  if (!audioUrl) {
    if (
      hasTerminalRecallMediaFailure(recallArtifact, update.recallRecordingId)
    ) {
      await db
        .update(meetings)
        .set({
          status: "failed",
          updatedAt: new Date(),
        })
        .where(and(
          eq(meetings.id, update.meetingId),
          ...(getMetadataString(metadata, "source") === "local_recorder_sdk" ? [
            notInArray(meetings.status, ["ready", "cancelled"]),
            sql`not exists (select 1 from local_recording_attempts active where active.meeting_id = ${meetings.id} and active.attempt_state = 'started')`,
            sql`not exists (select 1 from recordings saved where saved.meeting_id = ${meetings.id})`,
          ] : []),
        ));
      return false;
    }

    if (getMetadataString(metadata, "source") === "local_recorder_sdk") {
      throw new Error("Recall SDK recording media is not ready");
    }
    return;
  }

  if (options.shouldQueueVideoFrames) {
    await inngest.send({
      id: `video-frames:${update.recallRecordingId}:${options.videoFrameReadiness}`,
      name: "meeting/extract.video-frames",
      data: {
        meetingId: update.meetingId,
        recallRecordingId: update.recallRecordingId,
        ...(update.recallBotId
          ? { recallBotId: update.recallBotId }
          : {}),
      },
    });
  }

  if (options.shouldQueueTranscription && speakerTimelineUrl) {
    if (update.recallBotId) {
      try {
        await fetchAndPersistRecallParticipantTimeline({
          meetingId: update.meetingId,
          timelineUrl: speakerTimelineUrl,
        });
      } catch {
        // Preserve legacy bot behavior when speaker media is not ready yet.
      }
    } else {
      await fetchAndPersistRecallParticipantTimeline({
        meetingId: update.meetingId,
        timelineUrl: speakerTimelineUrl,
      });
    }
  }

  if (!options.shouldQueueTranscription) {
    return;
  }

  const recordingTiming =
    readiness?.action === "ready"
      ? {
          durationMs: readiness.durationMs,
          endedAt: readiness.endedAt,
          startedAt: readiness.startedAt,
        }
      : findRecallRecordingTiming(recallArtifact, update.recallRecordingId);
  const localStartedAtValue = getMetadataString(metadata, "localRecordingStartedAt");
  const localStartedAt = localStartedAtValue ? new Date(localStartedAtValue) : null;
  const transcription = await createRecallRecordingTranscription({
    ...(localStartedAt && Number.isFinite(localStartedAt.getTime()) ? { startedAt: localStartedAt } : {}),
    ...(recordingTiming ?? {}),
    externalBotId: update.recallBotId ?? undefined,
    externalRecordingId: update.recallRecordingId,
    meetingId: update.meetingId,
  });

  if (transcription.shouldQueue === false) {
    return true;
  }

  await inngest.send({
    id: `recall-transcription:${transcription.transcriptJobId}`,
    name: "meeting/transcribe.audio",
    data: {
      audioUrl,
      ...transcription,
    },
  });
  return true;
}

function hasTerminalRecallMediaFailure(
  recallArtifact: unknown,
  recordingId: string | null,
) {
  if (!recordingId) {
    return false;
  }

  const recording = findRecallRecordingRecord(recallArtifact, recordingId);

  if (!recording) {
    return false;
  }

  const recordingStatus = getRecallStatusCode(recording.status);

  if (terminalRecallStatusCodes.has(recordingStatus)) {
    return true;
  }

  if (!completedRecallStatusCodes.has(recordingStatus)) {
    return false;
  }

  const mediaShortcuts = getUnknownRecord(recording.media_shortcuts);

  return ["audio_mixed", "video_mixed"].some((shortcut) =>
    terminalRecallStatusCodes.has(
      getRecallStatusCode(getUnknownRecord(mediaShortcuts?.[shortcut])?.status),
    ),
  );
}

function findRecallRecordingRecord(
  recallArtifact: unknown,
  recordingId: string,
) {
  const artifact = getUnknownRecord(recallArtifact);

  if (!artifact) {
    return null;
  }

  if (artifact.id === recordingId) {
    return artifact;
  }

  const recordings = Array.isArray(artifact.recordings)
    ? artifact.recordings
    : [];
  return (
    recordings
      .map(getUnknownRecord)
      .find((recording) => recording?.id === recordingId) ?? null
  );
}

function getRecallStatusCode(value: unknown) {
  const status = getUnknownRecord(value);
  const code = status?.code;

  return typeof code === "string" ? code.toLowerCase() : "";
}

function getUnknownRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

async function hasRecordingEvidence(meetingId: string) {
  const rows = await db
    .select({
      recallRecordingId: meetings.recallRecordingId,
      status: meetings.status,
    })
    .from(meetings)
    .where(eq(meetings.id, meetingId))
    .limit(1);

  const row = rows[0];

  if (!row) {
    return false;
  }

  if (row.recallRecordingId) {
    return true;
  }

  // A recording already carried this meeting past capture — most commonly a
  // local-recorder fallback upload, which sets status without ever setting
  // recallRecordingId. A late or out-of-order bot.done (no recording id) must
  // not revert such a meeting to "missed".
  return row.status === "processing" || row.status === "ready";
}

function getMetadataString(
  metadata: Record<string, unknown>,
  ...keys: string[]
) {
  for (const key of keys) {
    const value = metadata[key];

    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }

  return null;
}

function mapRecallStatus(event: RecallWebhookEvent) {
  const statusText = [
    event.statusCode,
    event.code,
    event.subCode,
    event.eventType,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (isRecallMissedRecording(event)) {
    return "missed";
  }

  if (/(fatal|fail|error)/.test(statusText)) {
    return "failed";
  }

  if (/recording_done|\bdone\b|complete/.test(statusText)) {
    if (!event.recordingId && event.eventType === "bot.done") {
      return "missed";
    }

    return "processing";
  }

  // Bot presence is tracked separately from capture status.
  if (isRecallWaitingRoom(event) || /joining/.test(statusText) || isRecallInCallWithoutRecording(event)) {
    return null;
  }

  if (/recording|in_call|joined/.test(statusText)) {
    return "recording";
  }

  return null;
}

function isRecallWaitingRoom(event: RecallWebhookEvent) {
  const code = (event.code ?? event.statusCode ?? "").toLowerCase();

  return (
    code === "in_waiting_room" ||
    event.eventType.toLowerCase() === "bot.in_waiting_room"
  );
}

function isRecallInCallWithoutRecording(event: RecallWebhookEvent) {
  const code = (event.code ?? event.statusCode ?? "").toLowerCase();
  return code === "in_call_not_recording" ||
    event.eventType.toLowerCase() === "bot.in_call_not_recording";
}

function isRecallMissedRecording(event: RecallWebhookEvent) {
  if (event.recordingId) {
    return false;
  }

  const code = (event.code ?? event.statusCode ?? "").toLowerCase();
  const eventType = event.eventType.toLowerCase();

  return (
    code === "call_ended" ||
    code === "fatal" ||
    eventType === "bot.call_ended" ||
    eventType === "bot.fatal"
  );
}
