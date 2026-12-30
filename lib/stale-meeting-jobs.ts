import { reservesRecording } from "@/lib/local-recording-reservation";
import { sql } from "drizzle-orm";

import { db } from "@/db/client";
import { transcriptGenerationStatus } from "@/lib/current-transcript-job";

export const STALE_MEETING_JOB_TIMEOUT_MS = 6 * 60 * 60 * 1_000;

export async function reconcileStaleMeetingJobs(
  input: { now?: Date } = {},
) {
  const now = input.now ?? new Date();
  const cutoff = new Date(now.getTime() - STALE_MEETING_JOB_TIMEOUT_MS);
  const reserved = reservesRecording(sql`${now}::timestamptz`);
  const rows = await db.execute<{
    missed_scheduled_count: number;
    failed_processing_count: number;
    failed_recording_count: number;
    failed_transcript_job_count: number;
    failed_translation_count: number;
  }>(sql`
    with missed_scheduled_meetings as (
      update meetings as meeting
      set status = 'missed',
        -- Use the event time so backfilling history does not reopen bot recovery.
        updated_at = greatest(meeting.updated_at, coalesce(meeting.ended_at,
          coalesce(meeting.started_at, meeting.created_at) + interval '2 hours'))
      where meeting.status = 'scheduled'
        and coalesce(meeting.ended_at,
          coalesce(meeting.started_at, meeting.created_at) + interval '2 hours') <= ${now}
        -- A rejoin can be scheduled after the original event ended.
        and meeting.updated_at <= ${now}::timestamptz - interval '15 minutes'
        and meeting.recall_recording_id is null
        and not exists (select 1 from recordings r where r.meeting_id = meeting.id)
        and not exists (select 1 from media_assets a where a.meeting_id = meeting.id)
        and not exists (select 1 from transcript_jobs j where j.meeting_id = meeting.id)
        and not exists (
          select 1 from local_recording_attempts a where a.meeting_id = meeting.id
            and (a.attempt_state in ('started', 'completed') or ${reserved})
        )
      returning meeting.id
    ),
    stale_transcript_jobs as (
      update transcript_jobs
      set
        status = 'failed',
        error_message = 'Transcription timed out before completion',
        updated_at = ${now}
      where status in ('queued', 'running')
        and updated_at < ${cutoff}
      returning id, meeting_id
    ),
    stale_local_uploads as (
      update local_recording_attempts as attempt
      set
        attempt_state = 'failed',
        error_message = 'Local recording upload timed out',
        updated_at = ${now}
      where attempt.attempt_state = 'uploading'
        and attempt.updated_at < ${cutoff}
        and not exists (
          select 1
          from local_recordings as recording
          where recording.local_recording_attempt_id = attempt.id
        )
      returning attempt.meeting_id
    ),
    abandoned_seals as (
      select m.id from meetings m
      where m.status in ('processing', 'recording')
        and m.updated_at < ${cutoff}
        and m.recall_bot_id is null and m.recall_recording_id is null
        and not exists (select 1 from recordings r where r.meeting_id = m.id)
        and exists (
          select 1 from local_recording_attempts a
          where a.meeting_id = m.id and a.attempt_state = 'sealed'
        )
        and not exists (
          select 1 from local_recording_attempts a
          where a.meeting_id = m.id and (a.attempt_state in ('started', 'completed') or ${reserved})
        )
    ),
    failed_meetings as (
      update meetings as meeting
      set
        status = 'failed',
        updated_at = ${now}
      where meeting.status = 'processing'
        and (
          meeting.id in (select meeting_id from stale_transcript_jobs)
          or meeting.id in (select meeting_id from stale_local_uploads)
          or meeting.id in (select id from abandoned_seals)
          or (
            meeting.updated_at < ${cutoff}
            and (
              meeting.recall_bot_id is not null
              or meeting.recall_recording_id is not null
              or exists (
                select 1 from transcript_jobs job
                where job.meeting_id = meeting.id and job.status = 'failed'
              )
            )
          )
        )
        and coalesce(${transcriptGenerationStatus(
          sql`meeting.id`,
          sql`part.id in (select id from stale_transcript_jobs)`,
        )}, 'failed') = 'failed'
      returning meeting.id
    ),
    failed_translations as (
      update meetings
      set
        translation_status = 'failed',
        translation_error_message = 'Translation timed out before completion',
        updated_at = ${now}
      where translation_status in ('queued', 'running')
        and coalesce(translation_started_at, updated_at) < ${cutoff}
      returning id
    ),
    stale_recording_meetings as (
      update meetings as meeting
      set
        status = 'failed',
        updated_at = ${now}
      where meeting.status = 'recording'
        and meeting.bot_state is distinct from 'recording'
        -- A sealed attempt has stopped. During capture, check device liveness.
        -- meetings.updated_at is not a liveness signal (nothing bumps it
        -- mid-capture), so a live long recording would be wrongly failed;
        -- the device polls monitoring ~every 60s, so a stale last_seen_at is
        -- the real "app is gone" signal. Confirmed bots use Recall webhooks.
        and (meeting.id in (select id from abandoned_seals) or exists (
          select 1
          from local_recording_attempts as attempt
          join local_recorder_devices as device
            on device.user_id = attempt.user_id
            and device.device_id_hash = attempt.device_id_hash
          where attempt.meeting_id = meeting.id
            and attempt.attempt_state in ('started', 'uploading')
            and device.last_seen_at < ${cutoff}
        ))
      returning meeting.id
    )
    select
      (select count(*)::integer from missed_scheduled_meetings) as missed_scheduled_count,
      (select count(*)::integer from stale_transcript_jobs)
        as failed_transcript_job_count,
      (select count(*)::integer from failed_meetings)
        as failed_processing_count,
      (select count(*)::integer from failed_translations)
        as failed_translation_count,
      (select count(*)::integer from stale_recording_meetings)
        as failed_recording_count
  `);
  const result = rows.rows[0];

  return {
    missedScheduledCount: Number(result?.missed_scheduled_count ?? 0),
    failedProcessingCount: Number(result?.failed_processing_count ?? 0),
    failedRecordingCount: Number(result?.failed_recording_count ?? 0),
    failedTranscriptJobCount: Number(result?.failed_transcript_job_count ?? 0),
    failedTranslationCount: Number(result?.failed_translation_count ?? 0),
  };
}
