import { sql } from "drizzle-orm";

export function completedCurrentGenerationJobIdsSubquery(meetingId: unknown) {
  return sql<string>`(
    select current_jobs.id
    from transcript_jobs current_jobs
    where current_jobs.id in ${currentGenerationJobIdsSubquery(meetingId)}
      and current_jobs.status = 'completed'
  )`;
}

export function currentGenerationJobIdsSubquery(meetingId: unknown) {
  return sql<string>`(
    with latest_replace as (
      select id, created_at, generation_id
      from transcript_jobs
      where meeting_id = ${meetingId}
        and mode = 'replace'
      order by created_at desc, id desc
      limit 1
    )
    select current_jobs.id
    from transcript_jobs current_jobs
    where current_jobs.meeting_id = ${meetingId}
      and (
        current_jobs.id = (select id from latest_replace)
        or (
          current_jobs.mode = 'append'
          and (
            current_jobs.generation_id = (
              select generation_id from latest_replace
            )
            or (
              current_jobs.generation_id is null
              and (
                not exists (select 1 from latest_replace)
                or current_jobs.created_at > (
                  select created_at from latest_replace
                )
                or (
                  current_jobs.created_at = (
                    select created_at from latest_replace
                  )
                  and current_jobs.id > (select id from latest_replace)
                )
              )
            )
          )
        )
      )
  )`;
}

// The timeout sweep reads a pre-update snapshot. Treat jobs returned by its
// UPDATE as failed, without mistaking a completed sibling for a live retry.
export function transcriptGenerationStatus(meetingId: unknown, timedOut = sql`false`) {
  return sql`(
    select case
      when count(*) = 0 then null
      when bool_or(part.status in ('queued', 'running') and not (${timedOut})) then 'processing'
      when bool_or(part.status = 'failed' or (${timedOut})) then 'failed'
      else 'ready'
    end::meeting_status
    from transcript_jobs part
    where part.id in ${currentGenerationJobIdsSubquery(meetingId)}
  )`;
}

export function finalizeTranscriptQuery(meetingId: string, now: Date, eligible = sql`true`) {
  return sql`
    with active_generation as (
      select ${transcriptGenerationStatus(meetingId)} as result
    )
    update meetings set status = result, updated_at = ${now}
    from active_generation
    where id = ${meetingId}::uuid and status = 'processing'
      and result in ('ready', 'failed') and ${eligible}
    returning status
  `;
}
