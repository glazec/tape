import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db/client";
import { recordings, transcriptJobs } from "@/db/schema";
import { currentGenerationJobIdsSubquery } from "@/lib/current-transcript-job";

// A callback can finish while the submission step is still waiting for its receipt.
// Recheck the same condition on each write, including the last retry.
export function pendingSubmissionCondition(
  meetingId: string,
  transcriptJobId: string,
) {
  return and(
    eq(transcriptJobs.id, transcriptJobId),
    eq(transcriptJobs.meetingId, meetingId),
    inArray(transcriptJobs.status, ["queued", "running"]),
    isNull(transcriptJobs.providerJobId),
    inArray(transcriptJobs.id, currentGenerationJobIdsSubquery(meetingId)),
  );
}

export async function getPendingTranscriptSubmission(
  meetingId: string,
  transcriptJobId: string,
  recordingId?: string,
): Promise<{ recordingId: string | null; durationMs: number | null } | undefined> {
  const [row] = await db
    .select({ recordingId: recordings.id, durationMs: recordings.durationMs })
    .from(transcriptJobs)
    .leftJoin(recordings, and(
      eq(recordings.id, transcriptJobs.recordingId),
      eq(recordings.meetingId, meetingId),
    ))
    .where(and(
      pendingSubmissionCondition(meetingId, transcriptJobId),
      recordingId ? eq(recordings.id, recordingId) : undefined,
    ))
    .limit(1);

  return row;
}

export async function recordTranscriptSubmission(input: {
  meetingId: string;
  transcriptJobId: string;
  recordingId: string | null;
  keytermsUsed: boolean;
  response: unknown;
}) {
  const receipt = z.object({
    request_id: z.string().min(1).optional().catch(undefined),
    id: z.string().min(1).optional().catch(undefined),
    transcription_id: z.string().min(1).optional().catch(undefined),
  }).safeParse(input.response).data;
  const providerJobId = receipt?.request_id ?? receipt?.id ?? null;
  const submitted = db.update(transcriptJobs).set({
    billingKeytermsUsed: input.keytermsUsed,
    providerJobId,
    status: providerJobId ? "running" : "queued",
    updatedAt: new Date(),
  }).where(and(
    pendingSubmissionCondition(input.meetingId, input.transcriptJobId),
    input.recordingId ? eq(transcriptJobs.recordingId, input.recordingId) : undefined,
  ));

  if (!receipt?.request_id || !receipt.transcription_id || !input.recordingId) {
    await submitted;
    return;
  }
  // The callback may already have won. Only the update winner can schedule
  // a lookup, in the same statement that records the provider request.
  await db.execute(sql`
    with accepted as (${submitted.returning({
      id: transcriptJobs.id, meetingId: transcriptJobs.meetingId, recordingId: transcriptJobs.recordingId,
    }).getSQL()})
    insert into app_private.pending_transcript_results
      (job_id, meeting_id, recording_id, request_id, transcription_id)
    select id, meeting_id, recording_id, ${receipt.request_id}, ${receipt.transcription_id}
    from accepted
    on conflict (transcription_id) do nothing
  `);
}
