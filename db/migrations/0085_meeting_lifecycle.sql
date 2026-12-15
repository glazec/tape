-- Keep work in the same transaction as its source. Deletion tasks must survive
-- the meeting and its assets, while obsolete transcript work must disappear.
create table app_private.meeting_outbox (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('retire_bot', 'delete_media', 'enrich_transcript')),
  meeting_id uuid not null,
  job_id uuid references public.transcript_jobs(id) on delete cascade,
  bot_id text,
  assets jsonb,
  translation_plan jsonb,
  due_at timestamptz not null default now(),
  attempts integer not null default 0,
  unique (meeting_id, kind),
  check ((kind = 'enrich_transcript') = (job_id is not null)),
  check ((kind = 'retire_bot') = (bot_id is not null)),
  check ((kind = 'delete_media') = (assets is not null))
);
create index meeting_outbox_due on app_private.meeting_outbox(due_at);
revoke all on app_private.meeting_outbox from public, tape_authenticated, tape_mcp;
--> statement-breakpoint
-- Coalesce simultaneous parts under the recording timeline lock. The last
-- completed part owns the notification. Changing id invalidates an old lease.
create function app_private.queue_transcript_completion() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if tg_op = 'UPDATE' and old.status = 'completed' then return new; end if;
  if new.id in (select app_private.speaker_current_jobs(new.meeting_id)) then
    insert into app_private.meeting_outbox(kind, meeting_id, job_id, due_at)
    values ('enrich_transcript', new.meeting_id, new.id, new.completion_email_ready_at)
    on conflict (meeting_id, kind) do update
      set id = excluded.id, job_id = excluded.job_id, due_at = excluded.due_at,
          attempts = 0, translation_plan = null;
  end if;
  return new;
end $$;
revoke all on function app_private.queue_transcript_completion() from public;
create trigger queue_transcript_completion after insert or update of status on public.transcript_jobs
  for each row when (new.status = 'completed' and new.completion_email_ready_at is not null)
  execute function app_private.queue_transcript_completion();
--> statement-breakpoint
-- Only this occurrence is suppressed. A later occurrence in the same room
-- or a rescheduled event can still be recorded. No meeting content is kept.
create table app_private.removed_calendar_occurrences (
  team_id uuid not null references public.teams(id) on delete cascade,
  event_id uuid not null,
  starts_at timestamptz not null,
  key_hash text,
  primary key (team_id, starts_at, event_id)
);
revoke all on app_private.removed_calendar_occurrences from public, tape_authenticated, tape_mcp;
create function app_private.calendar_occurrence_removed(
  target_team uuid, target_event uuid, event_start timestamptz, occurrence_key text
) returns boolean language sql stable security definer set search_path = pg_catalog, public as $$
  select exists (
    select 1 from app_private.removed_calendar_occurrences
    where team_id = target_team and starts_at = event_start
      -- Background sync uses the migration owner. A session, including
      -- SET ROLE in a connection pool, must belong to the requested team.
      and (coalesce(nullif(current_setting('role', true), 'none'), session_user::text) = current_user::text
        or app_private.is_workspace_member(target_team))
      and (event_id = target_event or key_hash = md5(occurrence_key))
  )
$$;
revoke all on function app_private.calendar_occurrence_removed(uuid, uuid, timestamptz, text) from public;
grant execute on function app_private.calendar_occurrence_removed(uuid, uuid, timestamptz, text) to tape_authenticated;
--> statement-breakpoint
-- Take the manifest before cascading FKs remove it. A failed creation also
-- rolls back a meeting row, but its pending upload must remain reusable.
create function app_private.queue_meeting_removal() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  insert into app_private.removed_calendar_occurrences(team_id, event_id, starts_at, key_hash)
  select old.team_id, e.id, e.starts_at, md5(coalesce(e.team_meeting_key, old.team_meeting_key))
  from public.calendar_events e where e.id = old.calendar_event_id and e.team_id = old.team_id
  on conflict do nothing;

  if old.recall_bot_id is not null and old.status in ('scheduled', 'recording') then
    insert into app_private.meeting_outbox(kind, meeting_id, bot_id)
    values ('retire_bot', old.id, old.recall_bot_id);
  end if;
  insert into app_private.meeting_outbox(kind, meeting_id, assets)
  select 'delete_media', old.id,
    coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'objectKey', object_key)), '[]'::jsonb)
  from public.media_assets where meeting_id = old.id;
  return old;
end $$;
revoke all on function app_private.queue_meeting_removal() from public;
create trigger queue_meeting_removal before delete on public.meetings
  for each row when (current_setting('tape.remove_meeting', true) = old.id::text)
  execute function app_private.queue_meeting_removal();
