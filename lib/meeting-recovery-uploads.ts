import { randomUUID } from "node:crypto";

import { databaseSql } from "@/db/client";
import { parseManualTranscriptText } from "@/lib/manual-transcript-parser";
import { inferManualTranscriptSpeakers } from "@/lib/manual-transcript-speakers";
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

  const suggestions = await inferManualTranscriptSpeakers(parsed).catch(() => {
    console.warn("manual_transcript_speaker_inference_failed", { meetingId: input.meetingId });
    return null;
  });
  const segments = suggestions ?? parsed;
  const now = new Date();
  const transcriptJobId = randomUUID();
  const inferredGroups = new Map<string, string>();
  for (const segment of suggestions ?? []) {
    if (!inferredGroups.has(segment.speaker)) inferredGroups.set(segment.speaker, randomUUID());
  }
  // Existing readers use UUID as the final tie breaker for a shared time cue.
  const segmentIdPrefix = randomUUID().slice(0, 24);
  const segmentRows = segments.map((segment, index) => ({
    id: `${segmentIdPrefix}${index.toString(16).padStart(12, "0")}`,
    end_ms: segment.endMs ?? null,
    meeting_speaker_id: inferredGroups.get(segment.speaker) ?? null,
    speaker: segment.speaker || "Speaker 1",
    start_ms: segment.startMs,
    text: segment.text,
  }));

  await databaseSql.transaction((txn) => [
    txn`select pg_advisory_xact_lock(hashtextextended(${`recording-timeline:${input.meetingId}`}, 0))`,
    txn`
      insert into transcript_jobs (
        id,
        meeting_id,
        provider,
        status,
        created_at,
        updated_at
      )
      values (
        ${transcriptJobId}::uuid,
        ${input.meetingId}::uuid,
        'manual',
        'completed',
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
    ...(inferredGroups.size ? [txn`
      insert into meeting_speakers (id, meeting_id, job_id, source_label, display_name)
      select speaker.id, ${input.meetingId}::uuid, ${transcriptJobId}::uuid, speaker.label, speaker.label
      from jsonb_to_recordset(${JSON.stringify(Array.from(inferredGroups, ([label, id]) => ({ id, label })))}::jsonb)
        as speaker(id uuid, label text)
    `] : []),
    txn`
      insert into transcript_segments (
        id,
        meeting_id,
        job_id,
        meeting_speaker_id,
        speaker,
        start_ms,
        end_ms,
        text
      )
      select
        segment.id,
        ${input.meetingId}::uuid,
        ${transcriptJobId}::uuid,
        segment.meeting_speaker_id,
        segment.speaker,
        segment.start_ms,
        segment.end_ms,
        segment.text
      from jsonb_to_recordset(${JSON.stringify(segmentRows)}::jsonb) as segment(
        id uuid,
        meeting_speaker_id uuid,
        speaker text,
        start_ms integer,
        end_ms integer,
        text text
      )
    `,
    txn`
      update meetings
      set status = 'ready', updated_at = ${now}
      where id = ${input.meetingId}::uuid
    `,
  ]);

  return {
    meetingId: input.meetingId,
    segmentCount: segments.length,
    transcriptJobId,
  };
}
