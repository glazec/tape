-- These invoker triggers use unqualified table names. During revocation they
-- inherit the restricted path of revoke_meeting_recipient_grants unless they
-- have their own path. Resolve application tables before temporary tables.
alter function public.mirror_legacy_meeting_access()
  set search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
alter function public.mirror_legacy_meeting_invite()
  set search_path = pg_catalog, public, pg_temp;
--> statement-breakpoint
-- The original update rule only accepts shared policies. Meeting deletion
-- also revokes older attendee policies. Keep the existing USING check and
-- allow managers to change only the two timestamps on an active policy.
alter policy meeting_share_policies_update on public.meeting_share_policies
  with check (
    app_private.can_update_share_policy(
      team_id, owner_user_id, seed_meeting_id, created_by_user_id, scope, role
    )
    or (
      role = 'attendee' and scope = 'single' and revoked_at is not null
      and app_private.can_write_meeting(seed_meeting_id)
      and exists (
        select 1 from public.meeting_share_policies as prior
        where prior.id = meeting_share_policies.id and prior.revoked_at is null
          and to_jsonb(prior) - '{revoked_at,updated_at}'::text[]
            = to_jsonb(meeting_share_policies) - '{revoked_at,updated_at}'::text[]
      )
    )
  );
