import { sql } from "drizzle-orm";
import { transcriptJobs } from "@/db/schema";
import { currentGenerationJobIdsSubquery } from "@/lib/current-transcript-job";

export const SILENT_RECORDING = "Automatic transcription skipped: silent recording";

export function silentTranscriptJobId(meetingId: unknown) {
  return sql<string | null>`(
    select ${transcriptJobs.id} from ${transcriptJobs}
    where ${transcriptJobs.id} in ${currentGenerationJobIdsSubquery(meetingId)}
      and ${transcriptJobs.status} = 'failed'
      and ${transcriptJobs.errorMessage} = ${SILENT_RECORDING}
    order by ${transcriptJobs.createdAt} desc limit 1
  )`;
}
