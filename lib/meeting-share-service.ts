import { and, asc, eq, isNull, or, sql } from "drizzle-orm";

import { databaseSql, db } from "@/db/client";
import type { WorkspaceContext } from "@/lib/workspace";
import {
  meetingAccessExclusions,
  meetingAccessSources,
  meetingSharePolicies,
  users,
} from "@/db/schema";

export type MeetingShareScope = "single" | "related";

export type ActiveMeetingShare = {
  email: string;
  id: string;
  pending: boolean;
  scope: MeetingShareScope;
};

export async function createMeetingSharePolicy(input: {
  createdByUserId: string;
  matchKeys: string[];
  meetingIds: string[];
  ownerUserId: string;
  recipientEmail: string;
  scope: MeetingShareScope;
  seedMeetingId: string;
  teamId: string;
}) {
  const policyId = crypto.randomUUID();
  const result = await databaseSql.transaction((transaction) => [
    transaction`
      insert into meeting_share_policies (
        id,
        team_id,
        owner_user_id,
        seed_meeting_id,
        recipient_email,
        scope,
        role,
        created_by_user_id
      )
      select
        ${policyId}::uuid,
        ${input.teamId}::uuid,
        ${input.ownerUserId}::uuid,
        ${input.seedMeetingId}::uuid,
        ${input.recipientEmail},
        ${input.scope},
        'shared',
        ${input.createdByUserId}::uuid
      where app_private.can_write_meeting(${input.seedMeetingId}::uuid)
        or not exists (
          select 1
          from meeting_access_exclusions
          where meeting_id = ${input.seedMeetingId}::uuid
            and recipient_email = ${input.recipientEmail}
        )
      on conflict (
        team_id,
        owner_user_id,
        seed_meeting_id,
        recipient_email,
        scope
      ) where revoked_at is null do nothing
    `,
    transaction`
      with active_policy as (
        select id,
          (
            created_by_user_id = ${input.createdByUserId}::uuid
            or app_private.can_write_meeting(seed_meeting_id)
          ) as can_update
        from meeting_share_policies
        where team_id = ${input.teamId}::uuid
          and owner_user_id = ${input.ownerUserId}::uuid
          and seed_meeting_id = ${input.seedMeetingId}::uuid
          and recipient_email = ${input.recipientEmail}
          and scope = ${input.scope}
          and revoked_at is null
          and (
            app_private.can_write_meeting(${input.seedMeetingId}::uuid)
            or not exists (
              select 1
              from meeting_access_exclusions
              where meeting_id = ${input.seedMeetingId}::uuid
                and recipient_email = ${input.recipientEmail}
            )
          )
      ), cleared_exclusions as (
        delete from meeting_access_exclusions
        where meeting_id = any(${input.meetingIds}::uuid[])
          and recipient_email = ${input.recipientEmail}
          and app_private.can_write_meeting(${input.seedMeetingId}::uuid)
        returning meeting_id
      ), new_keys as (
        insert into meeting_share_policy_keys (policy_id, match_key)
        select active_policy.id, key
        from active_policy
        cross join unnest(${input.matchKeys}::text[]) as key
        where active_policy.can_update
        on conflict (policy_id, match_key) do nothing
      ), new_sources as (
        insert into meeting_access_sources (
          meeting_id,
          recipient_email,
          role,
          source,
          source_id,
          created_by_user_id
        )
        select
          target.meeting_id,
          ${input.recipientEmail},
          'shared',
          'share_policy',
          active_policy.id::text,
          ${input.createdByUserId}::uuid
        from active_policy
        cross join unnest(${input.meetingIds}::uuid[]) as target(meeting_id)
        where active_policy.can_update and (
          exists (
            select 1 from cleared_exclusions
            where cleared_exclusions.meeting_id = target.meeting_id
          ) or not exists (
            select 1
            from meeting_access_exclusions
            where meeting_access_exclusions.meeting_id = target.meeting_id
              and meeting_access_exclusions.recipient_email = ${input.recipientEmail}
          )
        )
        on conflict (meeting_id, recipient_email, source, source_id) do update
        set role = excluded.role,
            created_by_user_id = excluded.created_by_user_id,
            revoked_at = null,
            updated_at = now()
        returning id
      ), recipient as (
        select id from users where lower(email) = ${input.recipientEmail}
      )
      select
        active_policy.id,
        coalesce((
          select bool_or(app_private.materialize_meeting_share_source(
            new_sources.id, (select id from recipient)
          ))
          from new_sources
        ), false) or (
          not active_policy.can_update and exists (
            select 1 from meeting_access_sources as source
            where source.meeting_id = ${input.seedMeetingId}::uuid
              and source.recipient_email = ${input.recipientEmail}
              and source.source = 'share_policy'
              and source.source_id = active_policy.id::text
              and source.revoked_at is null
          )
        ) as shared,
        not exists (select 1 from recipient) as pending
      from active_policy
    `,
  ]);
  const rows = result.at(-1) as
    | Array<{ id: string; pending: boolean; shared: boolean }>
    | undefined;
  const row = rows?.[0];

  return {
    id: row?.id ?? policyId,
    pending: row?.pending ?? true,
    shared: row?.shared ?? false,
  };
}

export async function listActiveMeetingShares(
  meetingId: string,
): Promise<ActiveMeetingShare[]> {
  const rows = await db
    .select({
      email: meetingSharePolicies.recipientEmail,
      id: meetingSharePolicies.id,
      scope: meetingSharePolicies.scope,
      userId: users.id,
    })
    .from(meetingSharePolicies)
    .leftJoin(users, eq(users.email, meetingSharePolicies.recipientEmail))
    .where(
      and(
        isNull(meetingSharePolicies.revokedAt),
        or(
          eq(meetingSharePolicies.seedMeetingId, meetingId),
          sql`exists (
            select 1
            from ${meetingAccessSources}
            where ${meetingAccessSources.meetingId} = ${meetingId}::uuid
              and ${meetingAccessSources.source} = 'share_policy'
              and ${meetingAccessSources.sourceId} = ${meetingSharePolicies.id}::text
              and ${meetingAccessSources.revokedAt} is null
          )`,
        ),
        sql`not exists (
          select 1
          from ${meetingAccessExclusions}
          where ${meetingAccessExclusions.meetingId} = ${meetingId}::uuid
            and ${meetingAccessExclusions.recipientEmail} = ${meetingSharePolicies.recipientEmail}
        )`,
      ),
    )
    .orderBy(asc(meetingSharePolicies.recipientEmail));

  return rows.flatMap((row) =>
    row.scope === "single" || row.scope === "related"
      ? [
          {
            email: row.email,
            id: row.id,
            pending: row.userId === null,
            scope: row.scope,
          },
        ]
      : [],
  );
}

export async function revokeMeetingRecipientAccess(input: {
  createdByUserId: string;
  meetingId: string;
  recipientEmail: string;
}) {
  await db.execute(sql`
    with exclusion as (
      insert into meeting_access_exclusions (
        meeting_id,
        recipient_email,
        created_by_user_id
      ) values (
        ${input.meetingId}::uuid,
        ${input.recipientEmail},
        ${input.createdByUserId}::uuid
      )
      on conflict (meeting_id, recipient_email) do update
      set created_by_user_id = excluded.created_by_user_id,
          updated_at = now()
      returning id
    ), revoked_sources as (
      update meeting_access_sources
      set revoked_at = now(), updated_at = now()
      where meeting_id = ${input.meetingId}::uuid
        and recipient_email = ${input.recipientEmail}
        and revoked_at is null
      returning id
    ), revoked_access as (
      update meeting_access as access
      set revoked_at = now(), updated_at = now()
      from users as app_user
      where access.meeting_id = ${input.meetingId}::uuid
        and access.user_id = app_user.id
        and lower(app_user.email) = ${input.recipientEmail}
        and access.revoked_at is null
      returning access.id
    ), revoked_invites as (
      update meeting_share_invites as invite
      set revoked_at = now(), updated_at = now()
      where invite.meeting_id = ${input.meetingId}::uuid
        and lower(invite.email) = ${input.recipientEmail}
        and invite.revoked_at is null
      returning invite.id
    )
    select exists(select 1 from exclusion) as excluded
  `);
}

export async function meetingSharePolicyAppliesToMeeting(
  policyId: string,
  meetingId: string,
) {
  const [row] = await db
    .select({ id: meetingSharePolicies.id })
    .from(meetingSharePolicies)
    .where(
      and(
        eq(meetingSharePolicies.id, policyId),
        isNull(meetingSharePolicies.revokedAt),
        or(
          eq(meetingSharePolicies.seedMeetingId, meetingId),
          sql`exists (
            select 1
            from ${meetingAccessSources}
            where ${meetingAccessSources.meetingId} = ${meetingId}::uuid
              and ${meetingAccessSources.sourceId} = ${meetingSharePolicies.id}::text
              and ${meetingAccessSources.revokedAt} is null
          )`,
        ),
      ),
    )
    .limit(1);

  return Boolean(row);
}

export async function revokeMeetingSharePolicy(policyId: string) {
  await db.execute(sql`
    with revoked_policy as (
      update meeting_share_policies
      set revoked_at = now(), updated_at = now()
      where id = ${policyId}::uuid and revoked_at is null
      returning id
    ), affected as (
      update meeting_access_sources
      set revoked_at = now(), updated_at = now()
      where source = 'share_policy'
        and source_id = ${policyId}
        and revoked_at is null
      returning meeting_id, recipient_email
    ), revoked_access as (
      update meeting_access as access
      set revoked_at = now(), updated_at = now()
      from affected
      join users as app_user
        on lower(app_user.email) = affected.recipient_email
      where access.meeting_id = affected.meeting_id
        and access.user_id = app_user.id
        and not exists (
          select 1
          from meeting_access_sources as remaining
          where remaining.meeting_id = affected.meeting_id
            and remaining.recipient_email = affected.recipient_email
            and remaining.revoked_at is null
            and not (
              remaining.source = 'share_policy'
              and remaining.source_id = ${policyId}
            )
        )
    )
    update meeting_share_invites as invite
    set revoked_at = now(), updated_at = now()
    from affected
    where invite.meeting_id = affected.meeting_id
      and lower(invite.email) = affected.recipient_email
      and not exists (
        select 1
        from meeting_access_sources as remaining
        where remaining.meeting_id = affected.meeting_id
          and remaining.recipient_email = affected.recipient_email
          and remaining.revoked_at is null
          and not (
            remaining.source = 'share_policy'
            and remaining.source_id = ${policyId}
          )
      )
  `);
}

// Lock the owned row before changing grants. The transaction-local marker
// distinguishes an explicit deletion from rolling back a failed upload.
export async function deleteOwnedMeetingWithShares(
  workspace: Pick<WorkspaceContext, "teamId" | "userId">,
  meetingId: string,
) {
  const [, , deleted] = await databaseSql.transaction((txn) => [
    txn`
      select set_config('tape.remove_meeting', id::text, true)
      from meetings
      where id = ${meetingId}::uuid and team_id = ${workspace.teamId}::uuid
        and owner_user_id = ${workspace.userId}::uuid
      for update
    `,
    txn`
      with revoked_policies as (
        update meeting_share_policies
        set revoked_at = now(), updated_at = now()
        where seed_meeting_id = ${meetingId}::uuid and revoked_at is null
          and seed_meeting_id::text = current_setting('tape.remove_meeting', true)
        returning id
      ), affected as (
        update meeting_access_sources
        set revoked_at = now(), updated_at = now()
        where source = 'share_policy'
          and source_id in (select id::text from revoked_policies)
          and revoked_at is null
        returning meeting_id, recipient_email
      ), revoked_access as (
        update meeting_access as access
        set revoked_at = now(), updated_at = now()
        from affected
        join users as app_user
          on lower(app_user.email) = affected.recipient_email
        where access.meeting_id = affected.meeting_id
          and access.user_id = app_user.id
          and not exists (
            select 1
            from meeting_access_sources as remaining
            where remaining.meeting_id = affected.meeting_id
              and remaining.recipient_email = affected.recipient_email
              and remaining.revoked_at is null
              and remaining.source_id not in (
                select id::text from revoked_policies
              )
          )
      )
      update meeting_share_invites as invite
      set revoked_at = now(), updated_at = now()
      from affected
      where invite.meeting_id = affected.meeting_id
        and lower(invite.email) = affected.recipient_email
        and not exists (
          select 1
          from meeting_access_sources as remaining
          where remaining.meeting_id = affected.meeting_id
            and remaining.recipient_email = affected.recipient_email
            and remaining.revoked_at is null
            and remaining.source_id not in (
              select id::text from revoked_policies
            )
        )
    `,
    txn`
      delete from meetings where id = ${meetingId}::uuid
        and id::text = current_setting('tape.remove_meeting', true)
      returning id
    `,
  ]);
  return deleted.length === 1;
}
