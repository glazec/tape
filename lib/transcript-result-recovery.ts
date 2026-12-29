import { sql } from "drizzle-orm";

import { db } from "@/db/client";
import { currentGenerationJobIdsSubquery } from "@/lib/current-transcript-job";
import { ELEVENLABS_BATCH_MODEL } from "@/lib/elevenlabs-model";
import { applyElevenLabsTranscriptEvent } from "@/lib/elevenlabs-transcripts";
import { STALE_MEETING_JOB_TIMEOUT_MS } from "@/lib/stale-meeting-jobs";
import { getSavedElevenLabsTranscript, normalizeElevenLabsWebhook } from "@/lib/vendors/elevenlabs";

type TranscriptReceipt = {
  job_id: string;
  meeting_id: string;
  recording_id: string;
  request_id: string;
  transcription_id: string;
  billing_keyterms_used: boolean;
};

async function claimDueTranscriptResults(now: Date) {
  const cutoff = new Date(now.getTime() - STALE_MEETING_JOB_TIMEOUT_MS);
  // Lease only the receipt. Polling must never extend the job's timeout or
  // keep a database lock while waiting for the provider.
  const { rows } = await db.execute<TranscriptReceipt>(sql`
    with active as (
      select p.job_id, j.billing_keyterms_used
      from app_private.pending_transcript_results p
      join transcript_jobs j on j.id = p.job_id and j.meeting_id = p.meeting_id
        and j.recording_id = p.recording_id and j.provider_job_id = p.request_id
      join recordings r on r.id = p.recording_id and r.meeting_id = p.meeting_id
      join meetings m on m.id = p.meeting_id
      where m.status = 'processing' and j.provider = 'elevenlabs'
        and j.status = 'running' and j.error_message is null
        and p.submitted_at >= ${cutoff} and j.updated_at >= ${cutoff}
        and j.id in ${currentGenerationJobIdsSubquery(sql`p.meeting_id`)}
    ), obsolete as (
      delete from app_private.pending_transcript_results p
      where not exists (select 1 from active a where a.job_id = p.job_id)
    ), due as (
      select p.job_id, a.billing_keyterms_used
      from app_private.pending_transcript_results p join active a using (job_id)
      where p.next_check_at <= ${now}
      order by p.next_check_at, p.job_id limit 4 for update of p skip locked
    )
    update app_private.pending_transcript_results p
    set next_check_at = ${now}::timestamptz + interval '30 minutes'
    from due where due.job_id = p.job_id
    returning p.job_id, p.meeting_id, p.recording_id, p.request_id, p.transcription_id, due.billing_keyterms_used
  `);
  return rows;
}

async function recoverTranscript(receipt: TranscriptReceipt) {
  const saved = await getSavedElevenLabsTranscript(receipt.request_id, receipt.transcription_id);
  if (!saved) return false;
  const event = normalizeElevenLabsWebhook({
    type: "speech_to_text_transcription",
    data: {
      request_id: receipt.request_id,
      transcription: saved,
      webhook_metadata: {
        meetingId: receipt.meeting_id,
        recordingId: receipt.recording_id,
        transcriptJobId: receipt.job_id,
        transcriptionModel: ELEVENLABS_BATCH_MODEL,
        keytermsUsed: receipt.billing_keyterms_used,
      },
    },
  });
  // The same atomic completion queues the existing outbox. Do not forge a
  // webhook receipt or dispatch a second enrichment event from this sweep.
  const result = await applyElevenLabsTranscriptEvent(event, receipt.transcription_id);
  return result.action === "complete";
}

export async function recoverMissingTranscriptCallbacks(now = new Date()) {
  const receipts = await claimDueTranscriptResults(now);
  const results = await Promise.allSettled(receipts.map(recoverTranscript));
  return {
    checkedTranscriptCount: results.length,
    recoveredTranscriptCount: results.filter(r => r.status === "fulfilled" && r.value).length,
    transcriptLookupErrorCount: results.filter(r => r.status === "rejected").length,
  };
}
