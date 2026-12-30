import { sql } from "drizzle-orm";

// A sealed attempt must remain retryable after an offline stop. Only release
// its reservation after both the intent and the upload grace period expire.
// The calling query aliases local_recording_attempts as a.
export function reservesRecording(now = sql`now()`) {
  return sql`(
    (a.attempt_state = 'started' and a.expires_at > ${now})
    or (a.attempt_state = 'sealed' and (
      a.expires_at > ${now} or a.updated_at is null
      or a.updated_at >= ${now} - interval '6 hours'
    ))
    or a.attempt_state in ('uploading', 'uploaded')
  )`;
}
