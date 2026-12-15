import { and, eq, ne } from "drizzle-orm";

import { db } from "@/db/client";
import { finalizeTranscriptQuery } from "@/lib/current-transcript-job";
import { transcriptJobs } from "@/db/schema";
import { SILENT_RECORDING } from "@/lib/silent-transcription";
import { captureProcessingOutcome } from "@/lib/telemetry/processing-outcomes";

export async function markTranscriptJobFailedSafely(input: {
  errorMessage: string;
  meetingId: string;
  transcriptJobId: string;
}) {
  const now = new Date();
  const [failedJob] = await db
    .update(transcriptJobs)
    .set({
      errorMessage: input.errorMessage,
      status: "failed",
      updatedAt: now,
    })
    .where(
      and(
        eq(transcriptJobs.id, input.transcriptJobId),
        eq(transcriptJobs.meetingId, input.meetingId),
        ne(transcriptJobs.status, "completed"),
      ),
    )
    .returning({ id: transcriptJobs.id });

  if (!failedJob) {
    return { jobUpdated: false, meetingFinalized: false };
  }

  if (input.errorMessage !== SILENT_RECORDING) {
    captureProcessingOutcome("transcription", failedJob.id, "failure", input.errorMessage);
  }
  return {
    jobUpdated: true,
    meetingFinalized: await finalizeMeetingTranscriptGeneration(
      input.meetingId,
      now,
    ),
  };
}

export async function finalizeMeetingTranscriptGeneration(
  meetingId: string,
  now: Date,
) {
  const { rows } = await db.execute(finalizeTranscriptQuery(meetingId, now));
  return rows.some((row) => row.status === "ready");
}
