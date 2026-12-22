import { eq } from "drizzle-orm";

import { databaseSql, db } from "@/db/client";
import { calendarEvents, meetings, users } from "@/db/schema";
import { normalizeEmailDomain } from "@/lib/access";
import { listMeetingShareOwnerEmails } from "@/lib/connected-calendar-accounts";
import { effectiveMeetingAccessQueries, lockMeetingAccess } from "@/lib/meeting-access-grants";
import { getMeetingShareMatchKeys } from "@/lib/meeting-share-matching";

export async function applyMeetingShareRules(input: {
  attendeeEmails: unknown;
  connectionId?: string | null;
  externalEventId?: string | null;
  meetingId: string;
  ownerUserId: string;
  teamId: string;
  title: string;
  workspaceDomain: string;
}) {
  const ownerEmails = await listMeetingShareOwnerEmails(input.ownerUserId);
  const matchKeys = getMeetingShareMatchKeys({ ...input, ownerEmails });
  const result = await databaseSql.transaction((txn) => [
    lockMeetingAccess(txn, [input.meetingId]),
    txn`
      select id from meeting_share_policies
      where team_id = ${input.teamId}::uuid and owner_user_id = ${input.ownerUserId}::uuid
        and scope = 'related' and revoked_at is null
      order by id for share
    `,
    txn`
      update meeting_access_sources as source
      set revoked_at = now(), updated_at = now()
      where source.meeting_id = ${input.meetingId}::uuid
        and source.source = 'share_policy'
        and source.revoked_at is null
        and exists (
          select 1 from meeting_share_policies as series_policy
          where series_policy.id::text = source.source_id
            and series_policy.scope = 'related'
        )
        and not exists (
          select 1
          from meeting_share_policies as policy
          where policy.id::text = source.source_id
            and source.recipient_email = policy.recipient_email
            and policy.team_id = ${input.teamId}::uuid
            and policy.owner_user_id = ${input.ownerUserId}::uuid
            and policy.scope = 'related'
            and policy.revoked_at is null
            and not exists (
              select 1
              from meeting_access_exclusions as exclusion
              where exclusion.meeting_id = ${input.meetingId}::uuid
                and exclusion.recipient_email = policy.recipient_email
            )
            and (
              policy.seed_meeting_id = ${input.meetingId}::uuid
              or exists (
                select 1
                from meeting_share_policy_keys as identity_key
                where identity_key.policy_id = policy.id
                  and (identity_key.match_key like 'participant:email:%' or identity_key.match_key like 'series:%')
                  and identity_key.match_key = any(${matchKeys}::text[])
              )
              or (
                exists (
                  select 1
                  from meeting_share_policy_keys as title_key
                  where title_key.policy_id = policy.id
                    and title_key.match_key like 'title:%'
                    and title_key.match_key = any(${matchKeys}::text[])
                )
                and exists (
                  select 1
                  from meeting_share_policy_keys as domain_key
                  where domain_key.policy_id = policy.id
                    and domain_key.match_key like 'participant:domain:%'
                    and domain_key.match_key = any(${matchKeys}::text[])
                )
              )
            )
        )
    `,
    txn`
      insert into meeting_access_sources (
        meeting_id,
        recipient_email,
        role,
        source,
        source_id,
        created_by_user_id
      )
      select distinct
        ${input.meetingId}::uuid,
        policy.recipient_email,
        policy.role,
        'share_policy',
        policy.id::text,
        policy.created_by_user_id
      from meeting_share_policies as policy
      where policy.team_id = ${input.teamId}::uuid
        and policy.owner_user_id = ${input.ownerUserId}::uuid
        and policy.scope = 'related'
        and policy.revoked_at is null
        and not exists (
          select 1
          from meeting_access_exclusions as exclusion
          where exclusion.meeting_id = ${input.meetingId}::uuid
            and exclusion.recipient_email = policy.recipient_email
        )
        and (
          exists (
            select 1
            from meeting_share_policy_keys as identity_key
            where identity_key.policy_id = policy.id
              and (identity_key.match_key like 'participant:email:%' or identity_key.match_key like 'series:%')
              and identity_key.match_key = any(${matchKeys}::text[])
          )
          or (
            exists (
              select 1
              from meeting_share_policy_keys as title_key
              where title_key.policy_id = policy.id
                and title_key.match_key like 'title:%'
                and title_key.match_key = any(${matchKeys}::text[])
            )
            and exists (
              select 1
              from meeting_share_policy_keys as domain_key
              where domain_key.policy_id = policy.id
                and domain_key.match_key like 'participant:domain:%'
                and domain_key.match_key = any(${matchKeys}::text[])
            )
          )
        )
      on conflict (meeting_id, recipient_email, source, source_id) do update
      set role = excluded.role,
          created_by_user_id = excluded.created_by_user_id,
          revoked_at = null,
          updated_at = now()
      where (
        meeting_access_sources.role,
        meeting_access_sources.created_by_user_id,
        meeting_access_sources.revoked_at
      ) is distinct from (
        excluded.role,
        excluded.created_by_user_id,
        null
      )
    `,
    ...effectiveMeetingAccessQueries(txn, input.meetingId, input.ownerUserId),
    txn`
      select count(distinct policy.id)::integer as shared_count
      from meeting_share_policies as policy
      join meeting_access_sources as source
        on source.source = 'share_policy'
        and source.source_id = policy.id::text
      where source.meeting_id = ${input.meetingId}::uuid
        and source.revoked_at is null
        and policy.scope = 'related'
        and policy.revoked_at is null
    `,
  ]);
  const rows = result.at(-1) as Array<{ shared_count?: number }> | undefined;

  return { sharedCount: rows?.[0]?.shared_count ?? 0 };
}

export async function reconcileMeetingSharingForMeeting(meetingId: string) {
  const [meeting] = await db
    .select({
      attendeeEmails: calendarEvents.attendeeEmails,
      connectionId: calendarEvents.connectionId,
      externalEventId: calendarEvents.externalEventId,
      id: meetings.id,
      ownerEmail: users.email,
      ownerUserId: meetings.ownerUserId,
      teamId: meetings.teamId,
      title: meetings.title,
    })
    .from(meetings)
    .innerJoin(users, eq(users.id, meetings.ownerUserId))
    .leftJoin(calendarEvents, eq(calendarEvents.id, meetings.calendarEventId))
    .where(eq(meetings.id, meetingId))
    .limit(1);

  if (!meeting) {
    return { sharedCount: 0 };
  }

  const workspaceDomain = normalizeEmailDomain(meeting.ownerEmail);

  if (!workspaceDomain) {
    return { sharedCount: 0 };
  }

  return applyMeetingShareRules({
    attendeeEmails: meeting.attendeeEmails,
    connectionId: meeting.connectionId,
    externalEventId: meeting.externalEventId,
    meetingId: meeting.id,
    ownerUserId: meeting.ownerUserId,
    teamId: meeting.teamId,
    title: meeting.title,
    workspaceDomain,
  });
}
