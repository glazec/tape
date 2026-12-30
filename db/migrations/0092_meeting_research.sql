create table app_private.meeting_research (
  request_id text primary key,
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  source_hash text not null,
  question text not null,
  thread_id text unique,
  status text not null check (status in ('queued','working','waiting','completed','incomplete','failed')),
  answer text,
  report text,
  pending_folder_id text,
  email_result text,
  email_started_at timestamptz,
  started_at timestamptz not null default now(),
  checked_at timestamptz not null default now()
);
revoke all on app_private.meeting_research from public, tape_authenticated, tape_mcp;
create index meeting_research_source on app_private.meeting_research(meeting_id, source_hash);
create index meeting_research_pending on app_private.meeting_research(checked_at)
  where status in ('queued','working','waiting');
create index meeting_research_filing on app_private.meeting_research(pending_folder_id, checked_at)
  where pending_folder_id is not null;
