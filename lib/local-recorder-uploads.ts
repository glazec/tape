import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { recordingTimelineRebaseQuery } from "@/lib/recording-timeline-rebase";
import { databaseSql, db } from "@/db/client";
import {
  localRecordingAttempts,
  localRecordings,
  mediaAssets,
  meetings,
  transcriptJobs,
} from "@/db/schema";
import { inngest } from "@/inngest/client";
import {
  buildMeetingObjectKey,
  createUploadUrl,
  getObjectMetadata,
  parseR2Env,
} from "@/lib/r2";
import type { WorkspaceContext } from "@/lib/workspace";
import {
  requireUploadableAttemptOrFailLateStart,
  LocalRecorderUploadError,
  getRetryableLocalRecorderAttempt,
} from "@/lib/local-recorder-attempts";

export type LocalRecorderUploadAssetIds = {
  audioFormat?: "wav" | "m4a";
  screenshots?: Array<{ assetId: string; timestampMs: number }>;
  computerAudioAssetId: string;
  microphoneAudioAssetId: string;
  synthesizedAudioAssetId: string;
};

type LocalRecorderTranscriptionEventInput = {
  mediaAssetId: string;
  meetingId: string;
  objectKey: string;
  recordingId: string;
  transcriptJobId: string;
};

const localRecorderAudioContentType = "audio/wav";

export function buildLocalRecorderTranscriptionEvent(
  input: LocalRecorderTranscriptionEventInput,
) {
  return {
    id: `local-recorder-transcribe-${input.transcriptJobId}`,
    name: "meeting/transcribe.audio" as const,
    data: {
      mediaAssetId: input.mediaAssetId,
      meetingId: input.meetingId,
      objectKey: input.objectKey,
      recordingId: input.recordingId,
      transcriptJobId: input.transcriptJobId,
    },
  };
}

export async function prepareLocalRecorderRecordingUpload(input: {
  clientRecordingId: string;
  deviceId: string;
  fallbackIntentId: string;
  manifest: unknown;
  recordingStartedAt: Date;
  recordingStoppedAt: Date;
  workspace: WorkspaceContext;
}, options: {
  authorizeUpload?: () => Promise<void>;
} = {}) {
  const now = new Date();
  const attempt = await requireUploadableAttemptOrFailLateStart(input);

  if (await findExistingLocalRecording({
    clientRecordingId: input.clientRecordingId,
    ownerUserId: input.workspace.userId,
  })) {
    throw new LocalRecorderUploadError("Local recording already uploaded");
  }

  await options.authorizeUpload?.();

  const [frozenAttempt] = await db
    .update(localRecordingAttempts)
    .set({ attemptState: "sealed", updatedAt: now })
    .where(and(
      eq(localRecordingAttempts.id, attempt.id),
      eq(localRecordingAttempts.meetingId, attempt.meetingId),
      inArray(localRecordingAttempts.attemptState, ["started", "sealed", "uploading"]),
    ))
    .returning({ id: localRecordingAttempts.id });
  if (!frozenAttempt) {
    throw new LocalRecorderUploadError("Recording target changed or capture already stopped; retry upload");
  }
  await db
    .update(meetings)
    .set({ status: "processing", updatedAt: now })
    .where(
      and(
        eq(meetings.id, attempt.meetingId),
        eq(meetings.status, "recording"),
      ),
    );

  const assetIds = createLocalRecorderAssetIds();
  const keys = buildLocalRecorderObjectKeys({
    assetIds,
    meetingId: attempt.meetingId,
    teamId: input.workspace.teamId,
  });

  const [computerUploadUrl, microphoneUploadUrl, synthesizedUploadUrl] =
    await Promise.all([
      createUploadUrl({
        contentType: localRecorderAudioContentType,
        key: keys.computerAudioKey,
      }),
      createUploadUrl({
        contentType: localRecorderAudioContentType,
        key: keys.microphoneAudioKey,
      }),
      createUploadUrl({
        contentType: localRecorderAudioContentType,
        key: keys.synthesizedAudioKey,
      }),
    ]);

  return {
    assets: {
      computerAudio: {
        assetId: assetIds.computerAudioAssetId,
        contentType: localRecorderAudioContentType,
        uploadUrl: computerUploadUrl,
      },
      microphoneAudio: {
        assetId: assetIds.microphoneAudioAssetId,
        contentType: localRecorderAudioContentType,
        uploadUrl: microphoneUploadUrl,
      },
      synthesizedAudio: {
        assetId: assetIds.synthesizedAudioAssetId,
        contentType: localRecorderAudioContentType,
        uploadUrl: synthesizedUploadUrl,
      },
    },
  };
}

export async function completeLocalRecorderRecordingUpload(input: {
  assets: LocalRecorderUploadAssetIds;
  clientRecordingId: string;
  deviceId: string;
  fallbackIntentId: string;
  manifest: unknown;
  recordingStartedAt: Date;
  recordingStoppedAt: Date;
  workspace: WorkspaceContext;
}) {
  const now = new Date();
  const existingRecording = await findExistingLocalRecording({
    clientRecordingId: input.clientRecordingId,
    ownerUserId: input.workspace.userId,
  });

  if (existingRecording) {
    const attempt = await getRetryableLocalRecorderAttempt(input);

    if (
      existingRecording.meetingId !== attempt.meetingId ||
      existingRecording.localRecordingAttemptId !== attempt.id
    ) {
      throw new LocalRecorderUploadError(
        "Local recording already belongs to another meeting",
      );
    }

    if (existingRecording.savedAlongsideImport) {
      return { localRecordingId: existingRecording.id, meetingId: existingRecording.meetingId, queued: false };
    }

    await queueLocalRecorderTranscriptionForRecording({
      localRecordingId: existingRecording.id,
    });

    return {
      localRecordingId: existingRecording.id,
      meetingId: existingRecording.meetingId,
      queued: true,
    };
  }

  const attempt = await requireUploadableAttemptOrFailLateStart(input);
  const keys = buildLocalRecorderObjectKeys({
    assetIds: input.assets,
    meetingId: attempt.meetingId,
    teamId: input.workspace.teamId,
  });
  const [
    computerAudioMetadata,
    microphoneAudioMetadata,
    synthesizedAudioMetadata,
  ] = await Promise.all([
    getObjectMetadata({ key: keys.computerAudioKey }),
    getObjectMetadata({ key: keys.microphoneAudioKey }),
    getObjectMetadata({ key: keys.synthesizedAudioKey }),
  ]).catch(() => {
    throw new LocalRecorderUploadError("Uploaded local recording audio not found");
  });
  const screenshotAssets: Array<{ id: string; object_key: string; timestamp_ms: number; file_size_bytes: number }> = [];
  const screenshots = input.assets.screenshots ?? [];
  for (let index = 0; index < screenshots.length; index += 8) {
    screenshotAssets.push(...await Promise.all(screenshots.slice(index, index + 8).map(async (image) => {
      const key = buildMeetingObjectKey({ teamId: input.workspace.teamId, meetingId: attempt.meetingId, assetId: image.assetId, extension: "jpg" });
      const metadata = await getObjectMetadata({ key }).catch(() => {
        throw new LocalRecorderUploadError("Uploaded meeting screenshot not found");
      });
      if (metadata.contentType !== "image/jpeg" || !metadata.contentLength || metadata.contentLength > 8 * 1024 * 1024) {
        throw new LocalRecorderUploadError("Invalid uploaded meeting screenshot");
      }
      return { id: image.assetId, object_key: key, timestamp_ms: image.timestampMs, file_size_bytes: metadata.contentLength };
    })));
  }
  const env = parseR2Env(process.env);
  const localRecordingId = crypto.randomUUID();
  const transcriptJobId = crypto.randomUUID();
  const durationMs =
    input.recordingStoppedAt.getTime() - input.recordingStartedAt.getTime();
  const timelineRebase = new PgDialect().sqlToQuery(recordingTimelineRebaseQuery(attempt.meetingId));
  const [, rows] = await databaseSql.transaction((tx) => [
    tx`select pg_advisory_xact_lock(hashtextextended(${`recording-timeline:${attempt.meetingId}`}, 0))`,
    tx`
    with valid_attempt as (
      update local_recording_attempts
      set attempt_state = 'completed', updated_at = ${now}
      where id = ${attempt.id}::uuid
        and meeting_id = ${attempt.meetingId}::uuid
        and attempt_state in ('started', 'sealed', 'uploading')
      returning meeting_id, claimed_at
    ), imported_during_capture as (
      -- The import takes the same timeline lock. An explicit new capture
      -- started after an earlier import is still a legitimate continuation.
      select 1 from recordings r join valid_attempt a on a.meeting_id = r.meeting_id
      where r.source = 'upload' and (a.claimed_at is null or r.created_at >= a.claimed_at)
    ), inserted_assets as (
      insert into media_assets (
        id,
        meeting_id,
        source,
        type,
        bucket,
        object_key,
        mime_type,
        file_size_bytes
      )
      select
        asset.id,
        valid_attempt.meeting_id,
        'local_recorder',
        asset.type::asset_type,
        ${env.R2_BUCKET},
        asset.object_key,
        asset.mime_type,
        asset.file_size_bytes
      from valid_attempt
      cross join (
        values
          (
            ${input.assets.computerAudioAssetId}::uuid,
            'computer_audio',
            ${keys.computerAudioKey},
            ${computerAudioMetadata.contentType ?? localRecorderAudioContentType},
            ${normalizeLocalRecorderFileSizeBytes(computerAudioMetadata.contentLength)}::integer
          ),
          (
            ${input.assets.microphoneAudioAssetId}::uuid,
            'microphone_audio',
            ${keys.microphoneAudioKey},
            ${microphoneAudioMetadata.contentType ?? localRecorderAudioContentType},
            ${normalizeLocalRecorderFileSizeBytes(microphoneAudioMetadata.contentLength)}::integer
          ),
          (
            ${input.assets.synthesizedAudioAssetId}::uuid,
            'synthesized_audio',
            ${keys.synthesizedAudioKey},
            ${synthesizedAudioMetadata.contentType ?? localRecorderAudioContentType},
            ${normalizeLocalRecorderFileSizeBytes(synthesizedAudioMetadata.contentLength)}::integer
          )
      ) as asset(id, type, object_key, mime_type, file_size_bytes)
      on conflict do nothing
      returning id
    ), local_recording as (
      insert into local_recordings (
        id,
        meeting_id,
        owner_user_id,
        local_recording_attempt_id,
        client_recording_id,
        recording_started_at,
        recording_stopped_at,
        computer_audio_asset_id,
        microphone_audio_asset_id,
        synthesized_audio_asset_id,
        manifest,
        synthesis_status,
        is_primary
      )
      select
        ${localRecordingId}::uuid,
        valid_attempt.meeting_id,
        ${input.workspace.userId}::uuid,
        ${attempt.id}::uuid,
        ${input.clientRecordingId},
        ${input.recordingStartedAt},
        ${input.recordingStoppedAt},
        ${input.assets.computerAudioAssetId}::uuid,
        ${input.assets.microphoneAudioAssetId}::uuid,
        ${input.assets.synthesizedAudioAssetId}::uuid,
        ${JSON.stringify(input.manifest)}::jsonb,
        'completed',
        not exists (select 1 from imported_during_capture)
        and not exists (select 1 from local_recordings previous where previous.meeting_id = valid_attempt.meeting_id and previous.is_primary)
      from valid_attempt
      on conflict (owner_user_id, client_recording_id) do update
      set updated_at = ${now}
      returning id, meeting_id, synthesized_audio_asset_id
    ), canonical_recording as (
      insert into recordings (
        id,
        meeting_id,
        source,
        started_at,
        ended_at,
        duration_ms
      )
      select
        local_recording.id,
        local_recording.meeting_id,
        'local_recorder',
        ${input.recordingStartedAt},
        ${input.recordingStoppedAt},
        ${durationMs}
      from local_recording
      on conflict (id) do update
      set
        duration_ms = excluded.duration_ms,
        ended_at = excluded.ended_at,
        started_at = excluded.started_at,
        updated_at = ${now}
      returning id
    ), screenshot_assets as (
      insert into media_assets (id, meeting_id, recording_id, source, type, bucket, object_key, mime_type, file_size_bytes, timestamp_ms, captured_at)
      select image.id, ${attempt.meetingId}::uuid, canonical_recording.id,
        'local_recorder', 'screenshot', ${env.R2_BUCKET}, image.object_key,
        'image/jpeg', image.file_size_bytes, image.timestamp_ms,
        ${input.recordingStartedAt}::timestamptz + image.timestamp_ms * interval '1 millisecond'
      from canonical_recording cross join jsonb_to_recordset(${JSON.stringify(screenshotAssets)}::jsonb)
        as image(id uuid, object_key text, timestamp_ms integer, file_size_bytes integer)
      on conflict do nothing
      returning id
    ), meeting_update as (
      update meetings
      set status = 'processing', updated_at = ${now}
      where id in (select meeting_id from valid_attempt)
        and not exists (select 1 from imported_during_capture)
      returning id
    ), transcript_job as (
      insert into transcript_jobs (
        id,
        meeting_id,
        recording_id,
        media_asset_id,
        provider,
        status,
        mode
      )
      select
        ${transcriptJobId}::uuid,
        local_recording.meeting_id,
        local_recording.id,
        local_recording.synthesized_audio_asset_id,
        'elevenlabs',
        'queued',
        (case when exists (select 1 from transcript_jobs prior where prior.meeting_id = local_recording.meeting_id)
          then 'append' else 'replace' end)::transcript_mode
      from local_recording
      where not exists (select 1 from imported_during_capture)
      on conflict (recording_id) where recording_id is not null do update
      set updated_at = ${now}
      returning id, meeting_id, recording_id, media_asset_id
    )
    select
      local_recording.id as local_recording_id,
      transcript_job.id as transcript_job_id,
      local_recording.meeting_id,
      local_recording.synthesized_audio_asset_id as media_asset_id
    from local_recording
    left join transcript_job on transcript_job.recording_id = local_recording.id
  `,
    tx.query(timelineRebase.sql, timelineRebase.params),
  ]);
  const [completed] = rows as Array<{
    local_recording_id: string;
    media_asset_id: string;
    meeting_id: string;
    transcript_job_id: string | null;
  }>;

  if (!completed) {
    throw new LocalRecorderUploadError(
      "Local recording completion is no longer available",
    );
  }

  if (!completed.transcript_job_id) {
    return { localRecordingId: completed.local_recording_id, meetingId: completed.meeting_id, queued: false };
  }

  const transcriptionEventInput: LocalRecorderTranscriptionEventInput = {
    mediaAssetId: completed.media_asset_id,
    meetingId: completed.meeting_id,
    objectKey: keys.synthesizedAudioKey,
    recordingId: completed.local_recording_id,
    transcriptJobId: completed.transcript_job_id,
  };

  await queueLocalRecorderTranscription(transcriptionEventInput);

  return {
    localRecordingId: completed.local_recording_id,
    meetingId: attempt.meetingId,
    queued: true,
  };
}

async function queueLocalRecorderTranscriptionForRecording(input: {
  localRecordingId: string;
}) {
  const eventInput = await getOrCreateLocalRecorderTranscriptionEventInput(input);
  await queueLocalRecorderTranscription(eventInput);
}

async function getOrCreateLocalRecorderTranscriptionEventInput(input: {
  localRecordingId: string;
}): Promise<LocalRecorderTranscriptionEventInput> {
  const [recording] = await db
    .select({
      mediaAssetId: mediaAssets.id,
      meetingId: localRecordings.meetingId,
      objectKey: mediaAssets.objectKey,
      recordingId: localRecordings.id,
      transcriptJobId: transcriptJobs.id,
    })
    .from(localRecordings)
    .innerJoin(
      mediaAssets,
      eq(mediaAssets.id, localRecordings.synthesizedAudioAssetId),
    )
    .leftJoin(
      transcriptJobs,
      and(
        eq(transcriptJobs.mediaAssetId, mediaAssets.id),
        eq(transcriptJobs.meetingId, localRecordings.meetingId),
      ),
    )
    .where(eq(localRecordings.id, input.localRecordingId))
    .orderBy(desc(transcriptJobs.createdAt))
    .limit(1);

  if (!recording) {
    throw new LocalRecorderUploadError("Local recording audio not found");
  }

  if (recording.transcriptJobId) {
    return {
      mediaAssetId: recording.mediaAssetId,
      meetingId: recording.meetingId,
      objectKey: recording.objectKey,
      recordingId: recording.recordingId,
      transcriptJobId: recording.transcriptJobId,
    };
  }

  const [job] = await db
    .insert(transcriptJobs)
    .values({
      mediaAssetId: recording.mediaAssetId,
      meetingId: recording.meetingId,
      recordingId: recording.recordingId,
      mode: "append",
      provider: "elevenlabs",
      status: "queued",
    })
    .returning({ id: transcriptJobs.id });

  return {
    mediaAssetId: recording.mediaAssetId,
    meetingId: recording.meetingId,
    objectKey: recording.objectKey,
    recordingId: recording.recordingId,
    transcriptJobId: job.id,
  };
}

async function queueLocalRecorderTranscription(
  input: LocalRecorderTranscriptionEventInput,
) {
  await inngest.send(buildLocalRecorderTranscriptionEvent(input));
}

function normalizeLocalRecorderFileSizeBytes(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }

  return value;
}

async function findExistingLocalRecording(input: {
  clientRecordingId: string;
  ownerUserId: string;
}) {
  const rows = await db
    .select({
      id: localRecordings.id,
      localRecordingAttemptId: localRecordings.localRecordingAttemptId,
      // A lost completion response must not create a job for a secondary copy.
      savedAlongsideImport: sql<boolean>`not ${localRecordings.isPrimary}
        and exists (select 1 from recordings r where r.meeting_id = ${localRecordings}.meeting_id and r.source = 'upload')
        and not exists (select 1 from transcript_jobs j where j.recording_id = ${localRecordings}.id)`,
      meetingId: localRecordings.meetingId,
    })
    .from(localRecordings)
    .where(
      and(
        eq(localRecordings.ownerUserId, input.ownerUserId),
        eq(localRecordings.clientRecordingId, input.clientRecordingId),
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

function createLocalRecorderAssetIds(): LocalRecorderUploadAssetIds {
  return {
    computerAudioAssetId: crypto.randomUUID(),
    microphoneAudioAssetId: crypto.randomUUID(),
    synthesizedAudioAssetId: crypto.randomUUID(),
  };
}

function buildLocalRecorderObjectKeys(input: {
  assetIds: LocalRecorderUploadAssetIds;
  meetingId: string;
  teamId: string;
}) {
  return {
    computerAudioKey: buildMeetingObjectKey({
      assetId: input.assetIds.computerAudioAssetId,
      extension: input.assetIds.audioFormat ?? "wav",
      meetingId: input.meetingId,
      teamId: input.teamId,
    }),
    microphoneAudioKey: buildMeetingObjectKey({
      assetId: input.assetIds.microphoneAudioAssetId,
      extension: input.assetIds.audioFormat ?? "wav",
      meetingId: input.meetingId,
      teamId: input.teamId,
    }),
    synthesizedAudioKey: buildMeetingObjectKey({
      assetId: input.assetIds.synthesizedAudioAssetId,
      extension: input.assetIds.audioFormat ?? "wav",
      meetingId: input.meetingId,
      teamId: input.teamId,
    }),
  };
}

// Seal the destination before issuing any resumable upload URLs. Every request
// rechecks the authenticated device and owner against the recording intent.
export async function authorizeLocalRecorderMultipartUpload(
  input: Parameters<typeof requireUploadableAttemptOrFailLateStart>[0],
) {
  const attempt = await requireUploadableAttemptOrFailLateStart(input);
  const [sealed] = await db.update(localRecordingAttempts)
    .set({ attemptState: "sealed", updatedAt: new Date() })
    .where(and(
      eq(localRecordingAttempts.id, attempt.id),
      eq(localRecordingAttempts.meetingId, attempt.meetingId),
      inArray(localRecordingAttempts.attemptState, ["started", "sealed", "uploading"]),
    ))
    .returning({ id: localRecordingAttempts.id });
  if (!sealed) throw new LocalRecorderUploadError("Recording destination changed; retry upload");
  return attempt;
}
