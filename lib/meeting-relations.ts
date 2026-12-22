import { startSpan } from "@sentry/nextjs";
import { meetingManagerRoles } from "@/lib/meeting-write-policy";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { databaseSql, db } from "@/db/client";
import {
  calendarEvents,
  meetingAccess,
  teamMemberships,
  meetingAttendees,
  meetingRelationLinks,
  meetings,
  meetingSeriesBridges,
  recordings,
} from "@/db/schema";
import { currentRecordingCondition } from "@/lib/current-audio-asset";
import { getReadableMeetingsCondition } from "@/lib/meeting-access-policy";
import {
  buildSmartMeetingTitle,
  getExternalParticipantKeys,
} from "@/lib/meeting-intelligence";
import {
  canonicalPair,
  EMPTY_MEETING_RELATION_OVERRIDES,
  getActiveRelationKeysForMeeting,
  getGroupAnchorKeys,
  getRelatedMeetingIds,
  hideAutomaticRelationsKey,
  meetingIdentityKey,
  resolveRelatedMeetingGroups,
  type MeetingRelationNode,
  type MeetingRelationOverrides,
} from "@/lib/meeting-relation-graph";
import { getCalendarSeriesKey } from "@/lib/meeting-share-matching";
import type { WorkspaceContext } from "@/lib/workspace";

export type RelatedSeriesPickerOption = {
  id: string;
  title: string;
  meetingCount: number;
  latestStartedAt: string;
  representativeMeetingId: string;
  alreadyRelated: boolean;
};

export type RelatedMeetingPickerOption = {
  id: string;
  title: string;
  startedAt: string;
  alreadyRelated: boolean;
  seriesTitle: string | null;
};

const uuidSchema = z.uuid();

export async function loadTeamMeetingRelationOverrides(
  teamId: string,
): Promise<MeetingRelationOverrides> {
  if (!uuidSchema.safeParse(teamId).success) {
    return EMPTY_MEETING_RELATION_OVERRIDES;
  }

  const rows = (await databaseSql`
    select
      coalesce(
        (
          select jsonb_agg(
            jsonb_build_object(
              'meetingAId', meeting_a_id,
              'meetingBId', meeting_b_id
            )
          )
          from meeting_relation_links
          where team_id = ${teamId}::uuid
        ),
        '[]'::jsonb
      ) as links,
      coalesce(
        (
          select jsonb_agg(
            jsonb_build_object(
              'meetingId', meeting_id,
              'excludedKey', excluded_key
            )
          )
          from meeting_relation_exclusions
          where team_id = ${teamId}::uuid
        ),
        '[]'::jsonb
      ) as exclusions,
      coalesce(
        (
          select jsonb_agg(
            jsonb_build_object(
              'leftKey', left_key,
              'rightKey', right_key
            )
          )
          from meeting_series_bridges
          where team_id = ${teamId}::uuid
        ),
        '[]'::jsonb
      ) as bridges
  `) as
    | Array<{
        links?: unknown;
        exclusions?: unknown;
        bridges?: unknown;
      }>
    | undefined;

  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row) {
    return EMPTY_MEETING_RELATION_OVERRIDES;
  }

  return {
    links: Array.isArray(row.links)
      ? (row.links as MeetingRelationOverrides["links"])
      : [],
    exclusions: Array.isArray(row.exclusions)
      ? (row.exclusions as MeetingRelationOverrides["exclusions"])
      : [],
    bridges: Array.isArray(row.bridges)
      ? (row.bridges as MeetingRelationOverrides["bridges"])
      : [],
  };
}

export async function canEditMeetingRelations(
  workspace: WorkspaceContext,
  meetingId: string,
): Promise<boolean> {
  const [row] = await databaseSql`
    select app_private.can_edit_meeting_relations(
      ${workspace.teamId}::uuid, ${meetingId}::uuid
    ) as allowed
  `;
  return row?.allowed === true;
}

export async function loadReadableMeetingRelationNodes(
  workspace: WorkspaceContext,
  seedMeetingId?: string,
): Promise<MeetingRelationNode[]> {
  const teamId = seedMeetingId
    ? sql<string>`(select team_id from meetings where id = ${seedMeetingId}::uuid)`
    : workspace.teamId;
  const query = db
    .select({
      id: meetings.id,
      title: meetings.title,
      startedAt: meetings.startedAt,
      createdAt: meetings.createdAt,
      connectionId: calendarEvents.connectionId,
      externalEventId: calendarEvents.externalEventId,
      // Detail grouping uses identities, not dates. Resolve recording times
      // only for the related cards after we know which ones will be shown.
      recordedStartedAt: seedMeetingId ? sql<null>`null` : sql<Date | null>`(
        select ${recordings.startedAt}
        from ${recordings}
        where ${recordings.meetingId} = ${meetings.id}
          and ${currentRecordingCondition(meetings.id)}
        order by ${recordings.createdAt} desc
        limit 1
      )`.mapWith(recordings.startedAt),
      calendarAttendeeEmails: sql<unknown>`coalesce(
        ${calendarEvents.attendeeEmails},
        (
          select jsonb_agg(${meetingAttendees.email} order by ${meetingAttendees.email})
          from ${meetingAttendees}
          where ${meetingAttendees.meetingId} = ${meetings.id}
        ),
        '[]'::jsonb
      )`,
    })
    .from(meetings)
    .leftJoin(calendarEvents, eq(calendarEvents.id, meetings.calendarEventId))
    .where(
      and(
        eq(meetings.teamId, teamId),
        // Build candidate IDs once so Postgres can use the primary key before
        // evaluating per-row RLS. Keep the canonical access check below.
        sql`${meetings.id} = any(array(
          select id from meetings where owner_user_id = ${workspace.userId} and team_id = ${teamId}
          union all
          select ${meetingAccess.meetingId} from ${meetingAccess}
            where ${meetingAccess.userId} = ${workspace.userId} and ${meetingAccess.revokedAt} is null
          union all
          select id from meetings where team_id = ${teamId} and exists (
            select 1 from ${teamMemberships}
            where ${teamMemberships.teamId} = ${teamId}
              and ${teamMemberships.userId} = ${workspace.userId}
              and ${inArray(teamMemberships.role, meetingManagerRoles)}
          )
        ))`,
        getReadableMeetingsCondition(workspace),
        ne(meetings.status, "cancelled"),
      ),
    )
    .orderBy(desc(meetings.startedAt), desc(meetings.createdAt));

  const rows = await startSpan({ name: "meeting.related.nodes", op: "db.query" }, async () => await query);

  return rows.map((row) => ({
    id: row.id,
    title: buildSmartMeetingTitle({
      eventTitle: row.title,
      attendeeEmails: Array.isArray(row.calendarAttendeeEmails)
        ? row.calendarAttendeeEmails.filter(
            (email): email is string => typeof email === "string",
          )
        : [],
      workspaceDomain: workspace.domain,
      workspaceName: workspace.teamName,
    }),
    startedAt: (
      row.recordedStartedAt ??
      row.startedAt ??
      row.createdAt
    ).toISOString(),
    externalParticipantKeys: getExternalParticipantKeys(
      row.calendarAttendeeEmails,
      workspace.domain,
    ),
    calendarSeriesKey: getCalendarSeriesKey(
      row.connectionId,
      row.externalEventId,
    ),
  }));
}

export async function listRelatedMeetingPickerOptions(
  workspace: WorkspaceContext,
  meetingId: string,
  query = "",
): Promise<{
  series: RelatedSeriesPickerOption[];
  meetings: RelatedMeetingPickerOption[];
}> {
  const [nodes, overrides] = await Promise.all([
    loadReadableMeetingRelationNodes(workspace),
    loadTeamMeetingRelationOverrides(workspace.teamId),
  ]);

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const groups = resolveRelatedMeetingGroups(nodes, overrides, {
    includeTitleKeys: true,
  });

  const relatedIds = new Set(getRelatedMeetingIds(groups, overrides, meetingId));
  const currentGroup = groups.find(
    (group) => group.id === meetingId || group.relatedMeetings.some((item) => item.id === meetingId),
  );
  const currentGroupIds = new Set([
    meetingId,
    ...(currentGroup ? [currentGroup.id, ...currentGroup.relatedMeetings.map((item) => item.id)] : []),
  ]);

  const normalizedQuery = query.trim().toLowerCase();
  const matchesQuery = (title: string) =>
    !normalizedQuery || title.toLowerCase().includes(normalizedQuery);

  const seriesTitleByMeetingId = new Map<string, string>();
  const seriesOptions: RelatedSeriesPickerOption[] = [];

  for (const group of groups) {
    const memberIds = [
      group.id,
      ...group.relatedMeetings.map((item) => item.id),
    ];
    const members = memberIds
      .map((id) => nodeById.get(id))
      .filter((item): item is MeetingRelationNode => Boolean(item));
    const head = members[0];
    if (!head) continue;

    const isSeries = members.length > 1 || hasActiveCalendarSeries(head, overrides);
    if (!isSeries) continue;

    for (const member of members) {
      seriesTitleByMeetingId.set(member.id, head.title);
    }

    const alreadyRelated = memberIds.some((id) => currentGroupIds.has(id));
    if (alreadyRelated) continue;

    if (
      !matchesQuery(head.title) &&
      !members.some((member) => matchesQuery(member.title))
    ) {
      continue;
    }

    seriesOptions.push({
      id: head.id,
      title: head.title,
      meetingCount: members.length,
      latestStartedAt: head.startedAt,
      representativeMeetingId: head.id,
      alreadyRelated: false,
    });
  }

  const meetingOptions: RelatedMeetingPickerOption[] = [];
  for (const node of nodes) {
    if (node.id === meetingId) continue;
    if (relatedIds.has(node.id)) continue;
    if (!matchesQuery(node.title)) continue;

    meetingOptions.push({
      id: node.id,
      title: node.title,
      startedAt: node.startedAt,
      alreadyRelated: false,
      seriesTitle: seriesTitleByMeetingId.get(node.id) ?? null,
    });

    if (meetingOptions.length >= 40) {
      break;
    }
  }

  return {
    series: seriesOptions.slice(0, 20),
    meetings: meetingOptions,
  };
}

function hasActiveCalendarSeries(node: MeetingRelationNode, overrides: MeetingRelationOverrides) {
  return Boolean(node.calendarSeriesKey && getActiveRelationKeysForMeeting(node, overrides).includes(node.calendarSeriesKey));
}

export class MeetingRelationError extends Error {}

export async function addMeetingToRelatedGroup(
  workspace: WorkspaceContext,
  meetingId: string,
  targetMeetingId: string,
) {
  if (meetingId === targetMeetingId) {
    throw new MeetingRelationError("Choose a different meeting");
  }

  const nodes = await loadReadableMeetingRelationNodes(workspace);
  if (!nodes.some((node) => node.id === meetingId) || !nodes.some((node) => node.id === targetMeetingId)) {
    throw new MeetingRelationError("Meeting not found");
  }

  const [meetingAId, meetingBId] = canonicalPair(meetingId, targetMeetingId);
  await db.insert(meetingRelationLinks).values({
    teamId: workspace.teamId,
    meetingAId,
    meetingBId,
    createdByUserId: workspace.userId,
  }).onConflictDoNothing();
}

export async function bridgeSeriesToRelatedGroup(
  workspace: WorkspaceContext,
  meetingId: string,
  representativeMeetingId: string,
) {
  if (meetingId === representativeMeetingId) {
    throw new MeetingRelationError("Choose a different series");
  }

  const [nodes, overrides] = await Promise.all([
    loadReadableMeetingRelationNodes(workspace),
    loadTeamMeetingRelationOverrides(workspace.teamId),
  ]);
  const target = nodes.find((node) => node.id === representativeMeetingId);
  const source = nodes.find((node) => node.id === meetingId);

  if (!source || !target) {
    throw new MeetingRelationError("Meeting not found");
  }

  const groups = resolveRelatedMeetingGroups(nodes, overrides, { includeTitleKeys: true });
  const group = groups.find(
    (item) => item.id === target.id || item.relatedMeetings.some((child) => child.id === target.id),
  );
  const memberIds = new Set(group ? [group.id, ...group.relatedMeetings.map((child) => child.id)] : [target.id]);
  if (memberIds.has(source.id)) return;
  if (memberIds.size < 2 && !hasActiveCalendarSeries(target, overrides)) {
    throw new MeetingRelationError("Choose a meeting series");
  }

  const members = nodes.filter((node) => memberIds.has(node.id));
  const targetKeys = getGroupAnchorKeys(members, overrides);
  const sourceKey = meetingIdentityKey(source.id);
  await db.insert(meetingSeriesBridges).values(targetKeys.map((targetKey) => {
    const [leftKey, rightKey] = canonicalPair(sourceKey, targetKey);
    return { teamId: workspace.teamId, leftKey, rightKey, createdByUserId: workspace.userId };
  })).onConflictDoNothing();
}

export async function kickMeetingFromRelatedGroup(
  workspace: WorkspaceContext,
  meetingId: string,
  targetMeetingId: string,
) {
  if (meetingId === targetMeetingId) {
    throw new MeetingRelationError("Choose a different meeting");
  }

  const [nodes, overrides] = await Promise.all([
    loadReadableMeetingRelationNodes(workspace),
    loadTeamMeetingRelationOverrides(workspace.teamId),
  ]);
  if (!nodes.some((node) => node.id === meetingId) || !nodes.some((node) => node.id === targetMeetingId)) {
    throw new MeetingRelationError("Meeting not found");
  }

  const groups = resolveRelatedMeetingGroups(nodes, overrides, { includeTitleKeys: true });
  const sameSeries = groups.some((group) => {
    const ids = [group.id, ...group.relatedMeetings.map((child) => child.id)];
    return ids.includes(meetingId) && ids.includes(targetMeetingId);
  });
  const [meetingAId, meetingBId] = canonicalPair(meetingId, targetMeetingId);
  const targetKey = meetingIdentityKey(targetMeetingId);

  await databaseSql.transaction((txn) => [
    txn`
      delete from meeting_relation_links
      where team_id = ${workspace.teamId}::uuid
        and meeting_a_id = ${meetingAId}::uuid
        and meeting_b_id = ${meetingBId}::uuid
    `,
    ...(sameSeries ? [
      txn`
        delete from meeting_series_bridges
        where team_id = ${workspace.teamId}::uuid
          and (left_key = ${targetKey} or right_key = ${targetKey})
      `,
      txn`
        insert into meeting_relation_exclusions (team_id, meeting_id, excluded_key, created_by_user_id)
        values (${workspace.teamId}::uuid, ${targetMeetingId}::uuid,
                ${hideAutomaticRelationsKey}, ${workspace.userId}::uuid)
        on conflict do nothing
      `,
    ] : []),
  ]);
}
