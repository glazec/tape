import { and, asc, eq, ilike, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db/client";
import { meetingParts, meetings } from "@/db/schema";
import { getReadableMeetingsCondition } from "@/lib/meeting-access-policy";
import {
  getManageableMeetingCondition,
  getMeetingManagerCondition,
} from "@/lib/meeting-write-policy";
import type { WorkspaceContext } from "@/lib/workspace";

import { MeetingCompositionError } from "@/lib/meeting-composition-error";
export { MeetingCompositionError } from "@/lib/meeting-composition-error";

const uuidSchema = z.uuid();

export async function requireManageableComposition(
  workspace: WorkspaceContext,
  meetingId: string,
) {
  const [meeting] = await db
    .select()
    .from(meetings)
    .where(getManageableMeetingCondition(workspace, meetingId))
    .limit(1);
  if (!meeting) throw new MeetingCompositionError("Meeting not found", 404);
  const [parent] = await db
    .select({ id: meetingParts.meetingId })
    .from(meetingParts)
    .where(eq(meetingParts.sourceMeetingId, meetingId))
    .limit(1);
  if (parent)
    throw new MeetingCompositionError(
      "Open the combined meeting to add another recording.",
    );
  return meeting;
}

export function sortComposedParts<
  T extends {
    id: string;
    startedAt?: Date | string | null;
    createdAt?: Date | string | null;
  },
>(
  primaryId: string,
  parts: T[],
  partOrders: ReadonlyMap<string, number | null | undefined>,
): T[] {
  const hasExplicitOrder = [...partOrders.values()].some(
    (order) => order !== null && order !== undefined,
  );
  const getTimestamp = (part: T) => {
    const raw = part.startedAt ?? part.createdAt;
    if (raw instanceof Date) return raw.getTime();
    if (typeof raw === "string") {
      const parsed = Date.parse(raw);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  };
  return [...parts].sort((a, b) => {
    if (hasExplicitOrder) {
      const orderA =
        a.id === primaryId
          ? 0
          : (partOrders.get(a.id) ?? Number.POSITIVE_INFINITY);
      const orderB =
        b.id === primaryId
          ? 0
          : (partOrders.get(b.id) ?? Number.POSITIVE_INFINITY);
      if (orderA !== orderB) return orderA - orderB;
    }
    return getTimestamp(a) - getTimestamp(b) || a.id.localeCompare(b.id);
  });
}

// Every read rechecks source access. Sharing the destination never grants access
// to a source, even if the two audiences change after they have been merged.
export async function listReadableMeetingSources(
  workspace: WorkspaceContext,
  meetingId: string,
) {
  return db
    .select({
      id: meetings.id,
      title: meetings.title,
      startedAt: meetings.startedAt,
      createdAt: meetings.createdAt,
      status: meetings.status,
      kind: meetingParts.kind,
      sortOrder: meetingParts.sortOrder,
      linkedAt: meetingParts.createdAt,
    })
    .from(meetingParts)
    .innerJoin(meetings, eq(meetings.id, meetingParts.sourceMeetingId))
    .where(
      and(
        eq(meetingParts.meetingId, meetingId),
        getReadableMeetingsCondition(workspace),
      ),
    )
    .orderBy(
      asc(meetingParts.sortOrder),
      asc(meetings.startedAt),
      asc(meetings.createdAt),
      asc(meetings.id),
    )
    .limit(20);
}

export async function listMergeCandidates(
  workspace: WorkspaceContext,
  meetingId: string,
  query = "",
) {
  const target = await requireManageableComposition(workspace, meetingId);
  const meetingDate = sql<Date>`coalesce(${meetings.startedAt}, ${meetings.createdAt})`
    .mapWith(meetings.createdAt);
  const candidates = await db
    .select({
      id: meetings.id,
      title: meetings.title,
      startedAt: meetingDate,
      status: meetings.status,
    })
    .from(meetings)
    .where(
      and(
        eq(meetings.teamId, target.teamId),
        eq(meetings.ownerUserId, target.ownerUserId),
        eq(
          meetings.organizationAccessEnabled,
          target.organizationAccessEnabled,
        ),
        ne(meetings.id, meetingId),
        getMeetingManagerCondition(workspace),
        query
          ? ilike(meetings.title, `%${query.replace(/[\\%_]/g, "\\$&")}%`)
          : undefined,
        sql`not exists (select 1 from meeting_parts p where p.source_meeting_id = ${meetings.id} or p.meeting_id = ${meetings.id})`,
        sql`not exists (
        (select user_id, role from meeting_access where meeting_id = ${meetingId} and revoked_at is null
         except select user_id, role from meeting_access where meeting_id = ${meetings.id} and revoked_at is null)
        union all
        (select user_id, role from meeting_access where meeting_id = ${meetings.id} and revoked_at is null
         except select user_id, role from meeting_access where meeting_id = ${meetingId} and revoked_at is null)
      )`,
      ),
    )
    .orderBy(
      sql`${meetingDate} > now()`,
      sql`abs(extract(epoch from (now() - ${meetingDate})))`,
      asc(meetings.id),
    )
    .limit(30);
  const sources = await listReadableMeetingSources(workspace, meetingId);
  const partOrders = new Map(sources.map((source) => [source.id, source.sortOrder]));
  const orderedParts = sortComposedParts(
    target.id,
    [
      {
        id: target.id,
        title: target.title,
        startedAt: target.startedAt ?? target.createdAt,
        createdAt: target.createdAt,
        status: target.status,
        kind: "primary" as const,
      },
      ...sources.map((source) => ({
        id: source.id,
        title: source.title,
        startedAt: source.startedAt ?? source.createdAt,
        createdAt: source.createdAt,
        status: source.status,
        kind: source.kind,
      })),
    ],
    partOrders,
  );
  return {
    candidates,
    merged: orderedParts.filter((part) => part.kind === "merge"),
    parts: orderedParts,
  };
}

function buildPartSortOrders(
  meetingId: string,
  orderedMeetingIds: string[],
  allowedSourceIds: ReadonlySet<string>,
  requiredIds: string[] = [meetingId],
) {
  const uniqueIds = new Set(orderedMeetingIds);
  if (uniqueIds.size !== orderedMeetingIds.length) {
    throw new MeetingCompositionError("Choose a valid merge order.", 400);
  }
  for (const requiredId of requiredIds) {
    if (!uniqueIds.has(requiredId)) {
      throw new MeetingCompositionError("Choose a valid merge order.", 400);
    }
  }
  for (const id of orderedMeetingIds) {
    if (id !== meetingId && !allowedSourceIds.has(id)) {
      throw new MeetingCompositionError("Choose a valid merge order.", 400);
    }
  }
  const primaryIndex = orderedMeetingIds.indexOf(meetingId);
  const orders = new Map<string, number>();
  orderedMeetingIds.forEach((id, index) => {
    if (id !== meetingId) {
      orders.set(id, index - primaryIndex);
    }
  });
  return orders;
}

export async function mergeMeetings(
  workspace: WorkspaceContext,
  meetingId: string,
  sourceMeetingId: string,
  orderedMeetingIds?: string[],
) {
  const target = await requireManageableComposition(workspace, meetingId);
  const [source] = await db
    .select({ id: meetings.id })
    .from(meetings)
    .where(
      and(
        getManageableMeetingCondition(workspace, sourceMeetingId),
        eq(meetings.teamId, target.teamId),
      ),
    )
    .limit(1);
  if (!source || meetingId === sourceMeetingId)
    throw new MeetingCompositionError("Meeting unavailable", 404);
  const [existing] = await db
    .select()
    .from(meetingParts)
    .where(eq(meetingParts.sourceMeetingId, sourceMeetingId))
    .limit(1);
  if (existing && existing.meetingId !== meetingId)
    throw new MeetingCompositionError(
      "This meeting is already part of another meeting.",
    );

  let sortOrders: Map<string, number> | null = null;
  if (orderedMeetingIds) {
    const currentParts = await db
      .select({ sourceMeetingId: meetingParts.sourceMeetingId })
      .from(meetingParts)
      .where(eq(meetingParts.meetingId, meetingId));
    const allowedSourceIds = new Set([
      sourceMeetingId,
      ...currentParts.map((part) => part.sourceMeetingId),
    ]);
    sortOrders = buildPartSortOrders(
      meetingId,
      orderedMeetingIds,
      allowedSourceIds,
      [meetingId, sourceMeetingId],
    );
  }

  if (existing?.meetingId !== meetingId) {
    try {
      await db.insert(meetingParts).values({
        meetingId,
        sourceMeetingId,
        kind: "merge",
        sortOrder: sortOrders?.get(sourceMeetingId) ?? null,
      });
    } catch (error) {
      if (isCompositionConflict(error))
        throw new MeetingCompositionError(
          "These meetings cannot be merged. Check their sharing and refresh.",
        );
      throw error;
    }
  }

  if (sortOrders) {
    const now = new Date();
    for (const [partSourceId, sortOrder] of sortOrders.entries()) {
      if (existing?.meetingId !== meetingId && partSourceId === sourceMeetingId) {
        continue;
      }
      await db
        .update(meetingParts)
        .set({ sortOrder, updatedAt: now })
        .where(
          and(
            eq(meetingParts.meetingId, meetingId),
            eq(meetingParts.sourceMeetingId, partSourceId),
          ),
        );
    }
  }
}

export async function reorderMeetingParts(
  workspace: WorkspaceContext,
  meetingId: string,
  orderedMeetingIds: string[],
) {
  await requireManageableComposition(workspace, meetingId);
  const currentParts = await db
    .select({ sourceMeetingId: meetingParts.sourceMeetingId })
    .from(meetingParts)
    .where(eq(meetingParts.meetingId, meetingId));
  if (currentParts.length === 0) {
    throw new MeetingCompositionError("No merged meetings to reorder.", 400);
  }
  const allowedSourceIds = new Set(
    currentParts.map((part) => part.sourceMeetingId),
  );
  const sortOrders = buildPartSortOrders(
    meetingId,
    orderedMeetingIds,
    allowedSourceIds,
    [meetingId],
  );
  if (sortOrders.size === 0) {
    throw new MeetingCompositionError("Choose a valid merge order.", 400);
  }
  const now = new Date();
  for (const [partSourceId, sortOrder] of sortOrders.entries()) {
    await db
      .update(meetingParts)
      .set({ sortOrder, updatedAt: now })
      .where(
        and(
          eq(meetingParts.meetingId, meetingId),
          eq(meetingParts.sourceMeetingId, partSourceId),
        ),
      );
  }
}

export async function unmergeMeeting(
  workspace: WorkspaceContext,
  meetingId: string,
  sourceMeetingId: string,
) {
  await requireManageableComposition(workspace, meetingId);
  await db
    .delete(meetingParts)
    .where(
      and(
        eq(meetingParts.meetingId, meetingId),
        eq(meetingParts.sourceMeetingId, sourceMeetingId),
        eq(meetingParts.kind, "merge"),
      ),
    );
}

export function isCompositionConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: string; cause?: unknown };
  return (
    ["23505", "23514"].includes(candidate.code ?? "") ||
    isCompositionConflict(candidate.cause)
  );
}

export async function getMeetingCompositionForWorkspace(
  workspace: WorkspaceContext,
  meetingId: string,
) {
  // Lazy import avoids coupling ordinary transcript reads to composition queries.
  const { getMeetingTranscriptForWorkspace } =
    await import("@/lib/meeting-queries");
  const primary = await getMeetingTranscriptForWorkspace(workspace, meetingId);
  if (!primary) return null;
  const sources = await listReadableMeetingSources(workspace, meetingId);
  const [parent] = await db
    .select({ id: meetings.id, title: meetings.title })
    .from(meetingParts)
    .innerJoin(meetings, eq(meetings.id, meetingParts.meetingId))
    .where(
      and(
        eq(meetingParts.sourceMeetingId, meetingId),
        getReadableMeetingsCondition(workspace),
      ),
    )
    .limit(1);
  const parts = await Promise.all(
    sources.map((source) =>
      getMeetingTranscriptForWorkspace(workspace, source.id),
    ),
  );
  const partOrders = new Map(sources.map((source) => [source.id, source.sortOrder]));
  return {
    primary,
    sources,
    parent: parent ?? null,
    parts: sortComposedParts(
      primary.id,
      [primary, ...parts.filter((part) => part !== null)],
      partOrders,
    ),
  };
}

// Followups cover every readable part and are invalidated when any source changes.
type ComposableFollowupPart = {
  id: string;
  title: string;
  status: string;
  startedAt: string | null;
  transcriptJobStatus: string | null;
  lastSpeakerEditMs?: number;
  attributionRevision?: number;
  segments: Array<{
    id: string;
    speaker: string | null;
    startMs: number;
    text: string;
    sourceSpeaker?: string | null;
    meetingSpeakerId?: string | null;
    personId?: string | null;
    speakerRevision?: number;
  }>;
  followupSource?: {
    title: string;
    startedAt: string | null;
    attributionRevision?: number;
    attributionRevisions?: Array<{ meetingId: string; revision: number }>;
    segments: Array<{
      id: string;
      speaker: string | null;
      startMs: number;
      text: string;
      sourceSpeaker?: string | null;
      meetingSpeakerId?: string | null;
      personId?: string | null;
      speakerRevision?: number;
    }>;
  };
};

export function composeMeetingForFollowup<T extends ComposableFollowupPart>(
  composition: { primary: T; parts: T[] },
): T {
  const { primary, parts } = composition;
  if (parts.length === 1) return primary;
  const complete = parts.every(
    (part) =>
      part.status === "ready" &&
      (!part.transcriptJobStatus || part.transcriptJobStatus === "completed"),
  );
  return {
    ...primary,
    lastSpeakerEditMs: Math.max(...parts.map(part => part.lastSpeakerEditMs ?? 0)),
    status: complete ? ("ready" as const) : ("processing" as const),
    transcriptJobStatus: complete
      ? ("completed" as const)
      : ("queued" as const),
    segments: parts.flatMap((part) => part.segments),
    followupSource: {
      title: primary.title,
      startedAt: parts[0].startedAt,
      attributionRevisions: parts.map(part => ({ meetingId: part.id, revision: part.attributionRevision ?? 0 })),
      segments: parts.flatMap(
        (part) => (part.followupSource?.segments ?? part.segments).map(segment => ({ ...segment, trustEligible: false })),
      ),
    },
  };
}

export async function getComposedMeetingForFollowup(
  workspace: WorkspaceContext,
  meetingId: string,
) {
  if (!uuidSchema.safeParse(meetingId).success) return null;

  const { getMeetingFollowupSourceForWorkspace } =
    await import("@/lib/meeting-queries");
  const [primary, sources] = await Promise.all([
    getMeetingFollowupSourceForWorkspace(workspace, meetingId),
    listReadableMeetingSources(workspace, meetingId),
  ]);
  if (!primary) return null;
  if (sources.length === 0) return primary;
  const sourceParts = await Promise.all(
    sources.map((source) =>
      getMeetingFollowupSourceForWorkspace(workspace, source.id),
    ),
  );
  const partOrders = new Map(sources.map((source) => [source.id, source.sortOrder]));
  const parts = sortComposedParts(
    primary.id,
    [primary, ...sourceParts.filter((part) => part !== null)],
    partOrders,
  );
  return composeMeetingForFollowup({ primary, parts });
}
