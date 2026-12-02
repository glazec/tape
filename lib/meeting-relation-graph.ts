import { createHash } from "node:crypto";

import {
  getMeetingAudienceKey,
  getMeetingSimilarityKeys,
} from "@/lib/meeting-intelligence";

export type MeetingRelationNode = {
  id: string;
  title: string;
  startedAt: string;
  primaryEntity?: string | null;
  externalParticipantKeys?: string[];
  calendarSeriesKey?: string | null;
};

export type MeetingRelationOverrides = {
  links: Array<{ meetingAId: string; meetingBId: string }>;
  exclusions: Array<{ meetingId: string; excludedKey: string }>;
  bridges: Array<{ leftKey: string; rightKey: string }>;
};

export const EMPTY_MEETING_RELATION_OVERRIDES: MeetingRelationOverrides = {
  links: [],
  exclusions: [],
  bridges: [],
};

export const hideAutomaticRelationsKey = "all-automatic";

type ResolveRelatedOptions = {
  includeTitleKeys?: boolean;
};

export function meetingIdentityKey(meetingId: string) {
  return `meeting:${meetingId}`;
}

export function canonicalPair(left: string, right: string): [string, string] {
  return left < right ? [left, right] : [right, left];
}

export function getMeetingAutoRelationKeys(
  meeting: Pick<
    MeetingRelationNode,
    "title" | "primaryEntity" | "externalParticipantKeys" | "calendarSeriesKey"
  >,
  options: ResolveRelatedOptions = {},
): string[] {
  const keys: string[] = [];

  if (meeting.calendarSeriesKey) {
    keys.push(meeting.calendarSeriesKey);
  }

  const audienceKey = getMeetingAudienceKey(meeting.externalParticipantKeys);
  for (const similarityKey of getMeetingSimilarityKeys(meeting, options)) {
    const digest = createHash("sha256").update(JSON.stringify([audienceKey, similarityKey])).digest("hex");
    keys.push(`auto:${digest}`);
  }

  return keys;
}

class UnionFind {
  private readonly parent = new Map<string, string>();

  find(key: string): string {
    let root = this.parent.get(key);
    if (!root) {
      this.parent.set(key, key);
      return key;
    }
    while (root !== this.parent.get(root)) {
      root = this.parent.get(root)!;
    }
    let current = key;
    while (current !== root) {
      const next = this.parent.get(current)!;
      this.parent.set(current, root);
      current = next;
    }
    return root;
  }

  union(left: string, right: string) {
    const leftRoot = this.find(left);
    const rightRoot = this.find(right);
    if (leftRoot !== rightRoot) {
      this.parent.set(rightRoot, leftRoot);
    }
  }
}

export function resolveRelatedMeetingGroups(
  meetings: MeetingRelationNode[],
  overrides: MeetingRelationOverrides = EMPTY_MEETING_RELATION_OVERRIDES,
  options: ResolveRelatedOptions = {},
) {
  const sorted = [...meetings].sort((left, right) =>
    right.startedAt.localeCompare(left.startedAt),
  );
  const exclusionsByMeeting = new Map<string, Set<string>>();

  for (const exclusion of overrides.exclusions) {
    let set = exclusionsByMeeting.get(exclusion.meetingId);
    if (!set) {
      set = new Set();
      exclusionsByMeeting.set(exclusion.meetingId, set);
    }
    set.add(exclusion.excludedKey);
  }

  const uf = new UnionFind();

  for (const meeting of sorted) {
    const mKey = meetingIdentityKey(meeting.id);
    uf.find(mKey);

    const excluded = exclusionsByMeeting.get(meeting.id);
    if (excluded?.has(hideAutomaticRelationsKey)) continue;

    const activeKeys = getMeetingAutoRelationKeys(meeting, options).filter(
      (key) => !excluded?.has(key),
    );

    for (const key of activeKeys) {
      uf.union(mKey, key);
    }
  }

  const visibleIdentities = new Set(sorted.map((meeting) => meetingIdentityKey(meeting.id)));
  for (const { leftKey, rightKey } of overrides.bridges) {
    if (
      (leftKey.startsWith("meeting:") && !visibleIdentities.has(leftKey)) ||
      (rightKey.startsWith("meeting:") && !visibleIdentities.has(rightKey))
    ) continue;

    uf.union(leftKey, rightKey);
  }

  const membersByRoot = new Map<string, MeetingRelationNode[]>();
  const rootOrder: string[] = [];

  for (const meeting of sorted) {
    const root = uf.find(meetingIdentityKey(meeting.id));
    let members = membersByRoot.get(root);
    if (!members) {
      members = [];
      membersByRoot.set(root, members);
      rootOrder.push(root);
    }
    members.push(meeting);
  }

  return rootOrder.map((root) => {
    const [head, ...rest] = membersByRoot.get(root)!;
    return {
      id: head.id,
      relatedMeetings: rest.map((child) => ({
        id: child.id,
        title: child.title,
        startedAt: child.startedAt,
      })),
    };
  });
}

export function getRelatedMeetingIds(
  groups: ReturnType<typeof resolveRelatedMeetingGroups>,
  overrides: MeetingRelationOverrides,
  meetingId: string,
): string[] {
  const group = groups.find(
    (item) => item.id === meetingId || item.relatedMeetings.some((child) => child.id === meetingId),
  );
  if (!group) return [];

  const candidates = new Set([group.id, ...group.relatedMeetings.map((item) => item.id)]);
  for (const link of overrides.links) {
    if (link.meetingAId === meetingId) candidates.add(link.meetingBId);
    if (link.meetingBId === meetingId) candidates.add(link.meetingAId);
  }
  candidates.delete(meetingId);

  return groups.flatMap((item) => [item.id, ...item.relatedMeetings.map((child) => child.id)])
    .filter((id) => candidates.has(id));
}

export function getActiveRelationKeysForMeeting(
  meeting: MeetingRelationNode,
  overrides: MeetingRelationOverrides,
  options: ResolveRelatedOptions = { includeTitleKeys: true },
): string[] {
  const excluded = new Set(
    overrides.exclusions
      .filter((item) => item.meetingId === meeting.id)
      .map((item) => item.excludedKey),
  );

  if (excluded.has(hideAutomaticRelationsKey)) return [];

  return getMeetingAutoRelationKeys(meeting, options).filter(
    (key) => !excluded.has(key),
  );
}

export function getGroupAnchorKeys(
  groupMeetings: MeetingRelationNode[],
  overrides: MeetingRelationOverrides,
  options: ResolveRelatedOptions = { includeTitleKeys: true },
): string[] {
  const keys = new Set<string>();

  for (const meeting of groupMeetings) {
    for (const key of getActiveRelationKeysForMeeting(
      meeting,
      overrides,
      options,
    )) {
      keys.add(key);
    }
  }

  if (keys.size === 0 && groupMeetings[0]) {
    keys.add(meetingIdentityKey(groupMeetings[0].id));
  }

  return Array.from(keys);
}

export function getMeetingIdsExcludedFromTitleFolding(
  overrides: MeetingRelationOverrides,
): Set<string> {
  return new Set(overrides.exclusions.map((item) => item.meetingId));
}
