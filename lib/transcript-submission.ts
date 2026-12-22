import { and, eq, inArray, isNull } from "drizzle-orm";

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
): Promise<{ durationMs: number | null } | undefined> {
  const [row] = await db
    .select({ durationMs: recordings.durationMs })
    .from(transcriptJobs)
    .leftJoin(recordings, eq(recordings.id, transcriptJobs.recordingId))
    .where(pendingSubmissionCondition(meetingId, transcriptJobId))
    .limit(1);

  return row;
}
