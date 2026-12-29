-- Only the submission worker may bind a saved provider result to a recording.
-- Session roles can edit their own transcript_jobs, so keep the receipt private.
create table app_private.pending_transcript_results (
  job_id uuid primary key references public.transcript_jobs(id) on delete cascade,
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  recording_id uuid not null references public.recordings(id) on delete cascade,
  request_id text not null unique,
  transcription_id text not null unique,
  submitted_at timestamptz not null default now(),
  next_check_at timestamptz not null default now() + interval '15 minutes'
);
revoke all on app_private.pending_transcript_results from public, tape_authenticated, tape_mcp;
--> statement-breakpoint
create function app_private.remove_transcript_result_check() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
  delete from app_private.pending_transcript_results where job_id = old.id;
  return new;
end $$;
revoke all on function app_private.remove_transcript_result_check() from public;
create trigger remove_transcript_result_check after update of status, error_message on public.transcript_jobs
  for each row when (old.status = 'running' and (new.status <> 'running' or new.error_message is not null))
  execute function app_private.remove_transcript_result_check();
