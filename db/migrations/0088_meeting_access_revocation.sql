-- Managers can revoke a share without being allowed to read the external
-- recipient's users row. Only a change to the authorized source or exclusion
-- can invoke this function. It never returns directory data.
create function app_private.revoke_meeting_recipient_grants() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  -- Two policies may be removed concurrently. Recheck surviving sources
  -- after the previous revocation for this recipient has committed.
  perform pg_advisory_xact_lock(hashtextextended(
    'meeting-access:' || new.meeting_id::text || ':' || new.recipient_email, 0
  ));
  if tg_table_name = 'meeting_access_sources' and exists (
    select 1 from public.meeting_access_sources
    where meeting_id = new.meeting_id and recipient_email = new.recipient_email
      and revoked_at is null
  ) then
    return null;
  end if;

  -- Sign-in locks the invitation first. If it wins, the following statement
  -- sees and revokes the grant that sign-in just created.
  update public.meeting_share_invites
  set revoked_at = now(), updated_at = now()
  where meeting_id = new.meeting_id and lower(email) = new.recipient_email
    and revoked_at is null;

  update public.meeting_access as access
  set revoked_at = now(), updated_at = now()
  from public.users as recipient
  where access.meeting_id = new.meeting_id and access.user_id = recipient.id
    and lower(recipient.email) = new.recipient_email and access.revoked_at is null;
  return null;
end
$$;
revoke all on function app_private.revoke_meeting_recipient_grants() from public, tape_authenticated, tape_mcp;
--> statement-breakpoint
create trigger revoke_last_meeting_source
  after update of revoked_at on public.meeting_access_sources
  for each row when (old.revoked_at is null and new.revoked_at is not null)
  execute function app_private.revoke_meeting_recipient_grants();
--> statement-breakpoint
create trigger exclude_meeting_recipient
  after insert or update on public.meeting_access_exclusions
  for each row execute function app_private.revoke_meeting_recipient_grants();
