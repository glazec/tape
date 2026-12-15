import { randomUUID } from "node:crypto";

import { databaseSql } from "@/db/client";
import { withDatabaseWorkspace } from "@/db/rls-context";
import { SPEAKER_INFERENCE_TIMEOUT_SECONDS } from "@/lib/manual-transcript-speaker-labels";
import { parseManualTranscriptText, type ManualTranscriptSegmentInput } from "@/lib/manual-transcript-parser";
import { inferManualTranscriptSpeakers, shouldInferManualTranscriptSpeakers } from "@/lib/manual-transcript-speakers";
import {
  assertCanManageMeeting,
  MeetingRecoveryUploadError,
} from "@/lib/meeting-management";
import { attachUploadedAudioBatch } from "@/lib/meeting-audio-batches";
import type { WorkspaceContext } from "@/lib/workspace";

export {
  assertCanManageMeeting,
  MeetingRecoveryUploadError,
} from "@/lib/meeting-management";

export { SPEAKER_INFERENCE_TIMEOUT_SECONDS };

export async function completeMeetingAudioUpload(input: {
  durationMs?: number;
  fileSizeBytes?: number;
  meetingId: string;
  mimeType?: string;
  objectKey: string;
  recordingStartedAt?: Date;
  workspace: WorkspaceContext;
}) {
  const result = await attachUploadedAudioBatch({
    files: [
      {
        durationMs: input.durationMs,
        fileName: "recording",
        fileSizeBytes: input.fileSizeBytes,
        mimeType: input.mimeType ?? "audio/mpeg",
        objectKey: input.objectKey,
      },
    ],
    meetingId: input.meetingId,
    startedAt: input.recordingStartedAt,
    workspace: input.workspace,
  });

  return result.transcriptions[0]!;
}

export async function completeManualTranscriptUpload(input: {
  meetingId: string;
  transcriptText: string;
  workspace: WorkspaceContext;
}) {
  await assertCanManageMeeting(input.workspace, input.meetingId);

  const parsed = parseManualTranscriptText(input.transcriptText, "");

  if (parsed.length === 0) {
    throw new MeetingRecoveryUploadError("Transcript text is empty");
  }

  const now = new Date();
  const transcriptJobId = randomUUID();
  const recognizeSpeakers = shouldInferManualTranscriptSpeakers(parsed);

  const [, , , , savedVersions] = await databaseSql.transaction((txn) => [
    txn`select pg_advisory_xact_lock(hashtextextended(${`recording-timeline:${input.meetingId}`}, 0))`,
    txn`
      insert into transcript_jobs (
        id,
        meeting_id,
        provider,
        status,
        speaker_inference_status,
        completion_email_ready_at,
        created_at,
        updated_at
      )
      values (
        ${transcriptJobId}::uuid,
        ${input.meetingId}::uuid,
        'manual',
        'completed',
        ${recognizeSpeakers ? "recognizing" : null},
        now() + ${recognizeSpeakers ? SPEAKER_INFERENCE_TIMEOUT_SECONDS : 0} * interval '1 second',
        ${now},
        ${now}
      )
    `,
    txn`
      delete from meeting_entities
      where meeting_id = ${input.meetingId}::uuid
    `,
    txn`
      delete from transcript_segments
      where meeting_id = ${input.meetingId}::uuid
    `,
    // The transcript insert trigger groups exact labels under the authenticated role.
    txn`
      insert into transcript_segments (
        id,
        meeting_id,
        job_id,
        speaker,
        start_ms,
        end_ms,
        text
      )
      select
        segment.id,
        ${input.meetingId}::uuid,
        ${transcriptJobId}::uuid,
        segment.speaker,
        segment.start_ms,
        segment.end_ms,
        segment.text
      from jsonb_to_recordset(${serializeTranscriptSegments(parsed)}::jsonb) as segment(
        id uuid,
        speaker text,
        start_ms integer,
        end_ms integer,
        text text
      )
      returning id, xmin::text as version
    `,
    txn`
      update meetings
      set status = 'ready', updated_at = ${now}
      where id = ${input.meetingId}::uuid
    `,
  ]);

  return {
    meetingId: input.meetingId,
    segmentCount: parsed.length,
    transcriptJobId,
    inferSpeakers: recognizeSpeakers
      ? () => inferSavedTranscriptSpeakers(input, transcriptJobId, parsed, JSON.stringify(savedVersions), now)
      : undefined,
  };
}

export async function retryManualTranscriptSpeakerInference(input: { meetingId: string; workspace: WorkspaceContext }) {
  await assertCanManageMeeting(input.workspace, input.meetingId);

  const [rows] = await databaseSql.transaction(txn => [txn`
    with latest as (
      select id, provider, status, speaker_inference_status, updated_at, xmin::text as job_version from transcript_jobs
      where meeting_id = ${input.meetingId}::uuid and mode = 'replace'
      order by created_at desc, id desc limit 1
    )
    select j.id as job_id, j.job_version, s.id, s.text, s.speaker, s.start_ms, s.end_ms, s.xmin::text as version,
      s.translation_edited_at, g.revision, g.person_id
    from latest j join transcript_segments s on s.job_id = j.id
    join meeting_speakers g on g.id = s.meeting_speaker_id
    where j.provider = 'manual' and j.status = 'completed'
      and (j.speaker_inference_status is null or j.speaker_inference_status = 'failed'
        or (j.speaker_inference_status = 'recognizing'
          and j.updated_at < now() - make_interval(secs => ${SPEAKER_INFERENCE_TIMEOUT_SECONDS})))
    order by s.start_ms, s.id
  `]);
  if (!rows.length || rows.some(row => row.revision !== 0 || row.person_id || row.translation_edited_at)) return null;

  const parsed: ManualTranscriptSegmentInput[] = rows.map(row => ({
    speaker: row.speaker ?? "",
    startMs: row.start_ms,
    endMs: row.end_ms ?? undefined,
    text: row.text,
  }));
  if (!shouldInferManualTranscriptSpeakers(parsed)) return null;

  const transcriptJobId = rows[0].job_id as string;
  const [, claimed] = await databaseSql.transaction(txn => [
    txn`select pg_advisory_xact_lock(hashtextextended(${`recording-timeline:${input.meetingId}`}, 0))`,
    txn`
      update transcript_jobs set speaker_inference_status = 'recognizing', updated_at = now()
      where id = ${transcriptJobId}::uuid
        and xmin::text = ${rows[0].job_version}
        and id = (select id from transcript_jobs where meeting_id = ${input.meetingId}::uuid
          and mode = 'replace' order by created_at desc, id desc limit 1)
      returning updated_at::text as claimed_at
    `,
  ]);
  if (!claimed.length) return null;

  const versions = rows.map(row => ({ id: row.id, version: row.version }));
  return () => inferSavedTranscriptSpeakers(input, transcriptJobId, parsed, JSON.stringify(versions), claimed[0].claimed_at);
}

async function inferSavedTranscriptSpeakers(
  input: { meetingId: string; workspace: WorkspaceContext },
  transcriptJobId: string,
  parsed: ManualTranscriptSegmentInput[],
  savedVersions: string,
  claimedAt: Date | string,
) {
  return withDatabaseWorkspace(input.workspace, async () => {
    try {
      await assertCanManageMeeting(input.workspace, input.meetingId);
      const inferred = await inferManualTranscriptSpeakers(parsed);
      if (inferred) {
        const [, , updated] = await databaseSql.transaction((txn) => [
          txn`select pg_advisory_xact_lock(hashtextextended(${`recording-timeline:${input.meetingId}`}, 0))`,
          txn`select id from meetings where id = ${input.meetingId}::uuid for update`,
          // Compare the original row versions under lock before splitting any turns.
          txn`
            with original as materialized (
              select s.id, s.xmin::text as version, g.revision
              from transcript_segments s
              join meeting_speakers g on g.id = s.meeting_speaker_id
              where s.meeting_id = ${input.meetingId}::uuid
                and s.job_id = ${transcriptJobId}::uuid
              for update of s
            ), removed as (
              delete from transcript_segments s
              where s.id in (select id from original)
                and (select count(*) from original) = ${parsed.length}
                and (select count(*) from original o
                  join jsonb_to_recordset(${savedVersions}::jsonb)
                    as saved(id uuid, version text) using (id, version)
                  where o.revision = 0) = ${parsed.length}
                and ${transcriptJobId}::uuid = (
                  select id from transcript_jobs
                  where meeting_id = ${input.meetingId}::uuid and mode = 'replace'
                  order by created_at desc, id desc limit 1
                )
                and exists (
                  select 1 from transcript_jobs where id = ${transcriptJobId}::uuid
                    and speaker_inference_status = 'recognizing'
                    and updated_at = ${claimedAt}::timestamptz
                )
              returning s.id, s.start_ms, s.end_ms, s.text, s.polished_text, s.translated_text, s.translation_copies
            ), inserted as (
              insert into transcript_segments (id, meeting_id, job_id, speaker, start_ms, end_ms, text,
                polished_text, translated_text, translation_copies)
              select segment.id, ${input.meetingId}::uuid, ${transcriptJobId}::uuid,
                segment.speaker, segment.start_ms, segment.end_ms, segment.text,
                previous.polished_text, previous.translated_text, previous.translation_copies
              from jsonb_to_recordset(${serializeTranscriptSegments(inferred)}::jsonb)
                as segment(id uuid, speaker text, start_ms integer, end_ms integer, text text)
              left join lateral (
                select polished_text, translated_text, translation_copies from removed
                where start_ms = segment.start_ms and end_ms is not distinct from segment.end_ms and text = segment.text
                order by id limit 1
              ) previous on true
              where (select count(*) from removed) = ${parsed.length}
              returning id
            ), updated_meeting as (
              update meetings
              set attribution_revision = attribution_revision + 1, updated_at = now()
              where id = ${input.meetingId}::uuid and exists (select 1 from inserted)
              returning id
            )
            update transcript_jobs
            set speaker_inference_status = 'completed', updated_at = now()
            where id = ${transcriptJobId}::uuid and exists (select 1 from updated_meeting)
            returning id
          `,
        ]);
        if (updated.length > 0) return true;
      }
      console.info("manual_transcript_speaker_inference_skipped", { meetingId: input.meetingId, transcriptJobId, reason: inferred ? "transcript_changed" : "no_suggestions" });
    } catch (error) {
      console.warn("manual_transcript_speaker_inference_failed", { meetingId: input.meetingId, transcriptJobId, kind: error instanceof Error ? error.name : "unknown" });
    }
    await databaseSql.transaction((txn) => [txn`
      update transcript_jobs set speaker_inference_status = 'failed', updated_at = now()
      where id = ${transcriptJobId}::uuid and speaker_inference_status = 'recognizing'
        and updated_at = ${claimedAt}::timestamptz
    `]).catch(() => console.warn("manual_transcript_speaker_status_write_failed", { transcriptJobId }));
    return false;
  });
}

function serializeTranscriptSegments(segments: ManualTranscriptSegmentInput[]) {
  // Readers use UUID as the final tie breaker for a shared time cue.
  const segmentIdPrefix = randomUUID().slice(0, 24);
  return JSON.stringify(segments.map((segment, index) => ({
    id: `${segmentIdPrefix}${index.toString(16).padStart(12, "0")}`,
    end_ms: segment.endMs ?? null,
    speaker: segment.speaker || "Speaker 1",
    start_ms: segment.startMs,
    text: segment.text,
  })));
}
