import { randomUUID } from "node:crypto";
import { z } from "zod";

import { and, asc, eq, sql } from "drizzle-orm";

import { db } from "@/db/client";
import { setDatabaseWorkspace } from "@/db/rls-context";
import {
  allowedDomains,
  calendarConnections,
  meetingAccess,
  meetings,
  teamMemberships,
  teams,
  users,
} from "@/db/schema";
import { SharedOnlyAccessError } from "@/lib/access-errors";
import type { SessionUser } from "@/lib/auth";
import { normalizeEmail, normalizeEmailDomain } from "@/lib/access";
import { getPersonalReadableMeetingsCondition } from "@/lib/meeting-access-policy";
import { PUBLIC_WORKSPACE_CREDIT_USD_MICROS } from "@/lib/provider-credit";
import { getSelectedOrganization } from "@/lib/selected-organization";
import { selectOrganizationWorkspace } from "@/lib/organization-workspaces";
import { getReadableMeetingsCondition } from "@/lib/meeting-access-policy";
import { getWorkspaceDisplayName } from "@/lib/team-name";

export type WorkspaceContext = {
  userId: string;
  teamId: string;
  domain: string;
  teamName?: string;
  canCreateMeetings?: boolean;
  creditLimitUsdMicros?: number | null;
};

export type WorkspaceMember = {
  calendarStatus: "connected" | "needs_attention" | "not_connected" | null;
  email: string;
  id: string;
  isCurrentUser: boolean;
  joinedAt: Date;
  name: string | null;
  role: string;
};

export async function getOrCreateWorkspaceForSessionUser(
  sessionUser: SessionUser,
  selection: { meetingId?: string; teamId?: string; ignoreSelection?: boolean } = {},
): Promise<WorkspaceContext> {
  const email = normalizeEmail(sessionUser.email);
  const domain = normalizeEmailDomain(email);

  if (!domain) {
    throw new Error("Session user email must include a domain");
  }

  const [userId, existingDomain] = await Promise.all([
    getOrCreateUserId(sessionUser, email),
    db
      .select({
        creditLimitUsdMicros: sql<number | null>`(
          select ${teams.creditLimitUsdMicros}
          from ${teams}
          where ${teams.id} = ${allowedDomains.teamId}
        )`,
        teamId: allowedDomains.teamId,
        teamName: sql<string>`(
          select ${teams.name}
          from ${teams}
          where ${teams.id} = ${allowedDomains.teamId}
        )`,
      })
      .from(allowedDomains)
      .where(eq(allowedDomains.domain, domain))
      .limit(1),
  ]);

  if (existingDomain[0]) {
    await db
      .insert(teamMemberships)
      .values({
        teamId: existingDomain[0].teamId,
        userId,
        role: "member",
      })
      .onConflictDoNothing({
        target: [teamMemberships.teamId, teamMemberships.userId],
      });

    return activateWorkspace({
      canCreateMeetings: true,
      creditLimitUsdMicros: existingDomain[0].creditLimitUsdMicros,
      domain,
      teamId: existingDomain[0].teamId,
      ...(existingDomain[0].teamName
        ? { teamName: existingDomain[0].teamName }
        : {}),
      userId,
    }, selection);
  }

  const existingMembership = await db
    .select({
      creditLimitUsdMicros: sql<number | null>`(
        select ${teams.creditLimitUsdMicros}
        from ${teams}
        where ${teams.id} = ${teamMemberships.teamId}
      )`,
      hasAllowedDomain: sql<boolean>`exists (
        select 1
        from ${allowedDomains}
        where ${allowedDomains.teamId} = ${teamMemberships.teamId}
      )`,
      role: teamMemberships.role,
      teamId: teamMemberships.teamId,
      teamName: sql<string>`(
        select ${teams.name}
        from ${teams}
        where ${teams.id} = ${teamMemberships.teamId}
      )`,
    })
    .from(teamMemberships)
    .where(eq(teamMemberships.userId, userId))
    .orderBy(sql`case when ${teamMemberships.role} = 'external' then 1 else 0 end`, asc(teamMemberships.createdAt))
    .limit(1);

  if (existingMembership[0]) {
    const isPublicWorkspace =
      existingMembership[0].role === "external" &&
      !existingMembership[0].hasAllowedDomain;

    if (isPublicWorkspace) {
      await promotePublicWorkspaceMembership({
        teamId: existingMembership[0].teamId,
        userId,
      });
    }

    return activateWorkspace({
      canCreateMeetings:
        existingMembership[0].role !== "external" || isPublicWorkspace,
      creditLimitUsdMicros: isPublicWorkspace
        ? PUBLIC_WORKSPACE_CREDIT_USD_MICROS
        : existingMembership[0].creditLimitUsdMicros,
      domain,
      teamId: existingMembership[0].teamId,
      ...(existingMembership[0].teamName
        ? { teamName: existingMembership[0].teamName }
        : {}),
      userId,
    }, selection);
  }

  const teamName = `${getWorkspaceDisplayName(domain)} workspace`;
  const teamId = randomUUID();
  setDatabaseWorkspace({ teamId, userId });
  await db.insert(teams).values({
    creditLimitUsdMicros: PUBLIC_WORKSPACE_CREDIT_USD_MICROS,
    id: teamId,
    name: teamName,
  });

  await db
    .insert(teamMemberships)
    .values({
      teamId,
      userId,
      role: "owner",
    })
    .onConflictDoNothing({
      target: [teamMemberships.teamId, teamMemberships.userId],
    });

  return activateWorkspace({
    canCreateMeetings: true,
    creditLimitUsdMicros: PUBLIC_WORKSPACE_CREDIT_USD_MICROS,
    domain,
    teamId,
    teamName,
    userId,
  }, selection);
}

async function activateWorkspace(
  workspace: WorkspaceContext,
  selection: { meetingId?: string; teamId?: string; ignoreSelection?: boolean },
) {
  setDatabaseWorkspace(workspace);
  if (selection.ignoreSelection) return workspace;
  let teamId = selection.teamId;
  let required = Boolean(selection.teamId);
  if (selection.meetingId) {
    if (!z.uuid().safeParse(selection.meetingId).success) return workspace;
    const [meeting] = await db.select({ teamId: meetings.teamId }).from(meetings)
      .where(and(eq(meetings.id, selection.meetingId), getReadableMeetingsCondition(workspace))).limit(1);
    // Shared guests keep their own workspace; meeting access checks still apply.
    teamId = meeting?.teamId;
  } else if (!teamId) {
    const selected = await getSelectedOrganization();
    teamId = selected?.teamId;
    required = selected?.required ?? false;
  }
  if (!teamId || teamId === workspace.teamId) return workspace;
  const selected = await selectOrganizationWorkspace(workspace, teamId);
  if (!selected && required) throw new Error("Organization unavailable");
  return selected ?? workspace;
}

async function promotePublicWorkspaceMembership(input: {
  teamId: string;
  userId: string;
}) {
  await db.execute(sql`
    with promoted as (
      update team_memberships
      set role = 'owner', updated_at = now()
      where team_id = ${input.teamId}::uuid
        and user_id = ${input.userId}::uuid
        and role = 'external'
      returning team_id
    )
    update teams
    set
      credit_limit_usd_micros = coalesce(
        credit_limit_usd_micros,
        ${PUBLIC_WORKSPACE_CREDIT_USD_MICROS}
      ),
      updated_at = now()
    where id in (select team_id from promoted)
      and not exists (
        select 1
        from allowed_domains
        where allowed_domains.team_id = teams.id
      )
  `);
}

export async function getWorkspaceAccessSummary(workspace: WorkspaceContext) {
  const [workspaceMeetings, externalShares] = await Promise.all([
    db
      .select({ id: meetings.id })
      .from(meetings)
      .where(
        and(
          eq(meetings.teamId, workspace.teamId),
          getPersonalReadableMeetingsCondition(workspace),
        ),
      )
      .limit(1),
    db
      .select({ id: meetingAccess.id })
      .from(meetingAccess)
      .innerJoin(meetings, eq(meetingAccess.meetingId, meetings.id))
      .where(
        and(
          eq(meetingAccess.userId, workspace.userId),
          sql`${meetings.teamId} <> ${workspace.teamId}`,
        ),
      )
      .limit(1),
  ]);

  const hasWorkspaceMeetings = workspaceMeetings.length > 0;
  const hasExternalShares = externalShares.length > 0;

  const canCreateMeetings = workspace.canCreateMeetings !== false;

  return {
    canCreateMeetings,
    hasExternalShares,
    hasWorkspaceMeetings,
    isSharedOnly: !canCreateMeetings,
  };
}

export async function listWorkspaceMembers(
  workspace: WorkspaceContext,
): Promise<WorkspaceMember[]> {
  const members = await db
    .select({
      calendarStatus: sql<WorkspaceMember["calendarStatus"]>`case
        when ${users.id} = ${workspace.userId}::uuid
          or exists (
            select 1
            from ${teamMemberships}
            where ${teamMemberships.teamId} = ${workspace.teamId}::uuid
              and ${teamMemberships.userId} = ${workspace.userId}::uuid
              and ${teamMemberships.role} in ('admin', 'owner')
          )
        then case
          when exists (
            select 1
            from ${calendarConnections}
            where ${calendarConnections.teamId} = ${teamMemberships.teamId}
              and ${calendarConnections.userId} = ${users.id}
              and ${calendarConnections.provider} = 'google'
              and ${calendarConnections.oauthRefreshToken} is not null
              and ${calendarConnections.recallCalendarId} is not null
              and ${calendarConnections.recallCalendarStatus} = 'connected'
          ) then 'connected'
          when exists (
            select 1
            from ${calendarConnections}
            where ${calendarConnections.teamId} = ${teamMemberships.teamId}
              and ${calendarConnections.userId} = ${users.id}
              and ${calendarConnections.provider} = 'google'
              and (
                ${calendarConnections.oauthRefreshToken} is not null
                or ${calendarConnections.recallCalendarId} is not null
              )
          ) then 'needs_attention'
          else 'not_connected'
        end
        else null
      end`,
      email: users.email,
      id: users.id,
      joinedAt: teamMemberships.createdAt,
      name: users.name,
      role: teamMemberships.role,
    })
    .from(teamMemberships)
    .innerJoin(users, eq(teamMemberships.userId, users.id))
    .where(eq(teamMemberships.teamId, workspace.teamId))
    .orderBy(asc(users.email));

  return members.map((member) => ({
    ...member,
    isCurrentUser: member.id === workspace.userId,
  }));
}

export async function assertCanCreateMeetings(workspace: WorkspaceContext) {
  const accessSummary = await getWorkspaceAccessSummary(workspace);

  if (!accessSummary.canCreateMeetings) {
    throw new SharedOnlyAccessError();
  }
}

export async function canManageTeamSettings(workspace: WorkspaceContext) {
  const [membership] = await db
    .select({ role: teamMemberships.role })
    .from(teamMemberships)
    .where(
      and(
        eq(teamMemberships.teamId, workspace.teamId),
        eq(teamMemberships.userId, workspace.userId),
      ),
    )
    .limit(1);

  return membership?.role === "admin" || membership?.role === "owner";
}

async function getOrCreateUserId(sessionUser: SessionUser, email: string) {
  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.authUserId, sessionUser.id))
    .limit(1);

  if (existing[0]) {
    await db
      .update(users)
      .set({
        email,
        name: sessionUser.name,
        updatedAt: new Date(),
      })
      .where(eq(users.id, existing[0].id));

    await grantPendingMeetingShares(existing[0].id, email);

    return existing[0].id;
  }

  try {
    await db.insert(users).values({
      authUserId: sessionUser.id,
      email,
      name: sessionUser.name,
    });
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
  }

  let [user] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.authUserId, sessionUser.id))
    .limit(1);

  if (!user) {
    await db
      .update(users)
      .set({
        authUserId: sessionUser.id,
        name: sessionUser.name,
        updatedAt: new Date(),
      })
      .where(eq(users.email, email));

    [user] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.authUserId, sessionUser.id))
      .limit(1);
  }

  if (!user) {
    throw new Error("Application user provisioning did not complete");
  }

  await grantPendingMeetingShares(user.id, email);

  return user.id;
}

function isUniqueViolation(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505"
  );
}

export async function grantPendingMeetingShares(userId: string, email: string) {
  await db.execute(sql`
    with pending as materialized (
      select id, meeting_id, role, created_by_user_id
      from meeting_share_invites
      where email = ${email}
        and accepted_at is null
        and revoked_at is null
      order by meeting_id
      for update
    ), granted as (
      insert into meeting_access (
        meeting_id,
        user_id,
        role,
        source,
        source_id,
        created_by_user_id
      )
      select
        pending.meeting_id,
        ${userId}::uuid,
        pending.role,
        'effective',
        'materialized',
        pending.created_by_user_id
      from pending
      on conflict (meeting_id, user_id) do update
      set role = excluded.role,
          source = 'effective',
          source_id = 'materialized',
          created_by_user_id = excluded.created_by_user_id,
          revoked_at = null,
          updated_at = now()
    )
    update meeting_share_invites
    set accepted_at = now(), updated_at = now()
    where id in (select id from pending)
  `);
}
