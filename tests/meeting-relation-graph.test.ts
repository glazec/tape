import { describe, expect, it, vi } from "vitest";

vi.mock("@/db/client", () => ({
  databaseSql: vi.fn(),
  db: {},
}));

import {
  getMeetingAutoRelationKeys,
  getRelatedMeetingIds,
  hideAutomaticRelationsKey,
  meetingIdentityKey,
  resolveRelatedMeetingGroups,
} from "@/lib/meeting-relation-graph";
import { buildMeetingLibraryPage } from "@/lib/meeting-queries";

describe("resolveRelatedMeetingGroups", () => {
  it("groups meetings automatically by shared title, participants, or calendar series", () => {
    const groups = resolveRelatedMeetingGroups(
      [
        {
          id: "m1",
          title: "Project Aurora",
          startedAt: "2026-06-20T10:00:00.000Z",
          calendarSeriesKey: "series:conn1:aurora",
        },
        {
          id: "m2",
          title: "Project Aurora (Rescheduled)",
          startedAt: "2026-06-13T10:00:00.000Z",
          calendarSeriesKey: "series:conn1:aurora",
        },
        {
          id: "m3",
          title: "Other Call",
          startedAt: "2026-06-12T10:00:00.000Z",
        },
      ],
      undefined,
      { includeTitleKeys: true },
    );

    expect(groups).toEqual([
      {
        id: "m1",
        relatedMeetings: [
          {
            id: "m2",
            title: "Project Aurora (Rescheduled)",
            startedAt: "2026-06-13T10:00:00.000Z",
          },
        ],
      },
      { id: "m3", relatedMeetings: [] },
    ]);
  });

  it("kicks out a misidentified meeting and keeps it separated even when future occurrences arrive", () => {
    const m1 = {
      id: "m1",
      title: "Weekly Sync",
      startedAt: "2026-06-20T10:00:00.000Z",
      externalParticipantKeys: ["domain:acme.com"],
    };
    const m2 = {
      id: "m2",
      title: "Weekly Sync",
      startedAt: "2026-06-13T10:00:00.000Z",
      externalParticipantKeys: ["domain:acme.com"],
    };
    const wrong = {
      id: "m_wrong",
      title: "Weekly Sync",
      startedAt: "2026-06-10T10:00:00.000Z",
      externalParticipantKeys: ["domain:acme.com"],
    };
    const future = {
      id: "m_future",
      title: "Weekly Sync",
      startedAt: "2026-06-27T10:00:00.000Z",
      externalParticipantKeys: ["domain:acme.com"],
    };

    const excludedKeys = getMeetingAutoRelationKeys(wrong, {
      includeTitleKeys: true,
    });
    const groups = resolveRelatedMeetingGroups(
      [m1, m2, wrong, future],
      {
        links: [],
        bridges: [],
        exclusions: excludedKeys.map((excludedKey) => ({
          meetingId: wrong.id,
          excludedKey,
        })),
      },
      { includeTitleKeys: true },
    );

    expect(groups).toEqual([
      {
        id: "m_future",
        relatedMeetings: [
          { id: "m1", title: "Weekly Sync", startedAt: m1.startedAt },
          { id: "m2", title: "Weekly Sync", startedAt: m2.startedAt },
        ],
      },
      { id: "m_wrong", relatedMeetings: [] },
    ]);
  });

  it("links one meeting in both directions without importing the target's series", () => {
    const nodes = [
      { id: "recent", title: "Aurora Sync", startedAt: "2026-06-20T10:00:00.000Z" },
      { id: "older", title: "Aurora Sync", startedAt: "2026-06-13T10:00:00.000Z" },
      { id: "upload", title: "北极光.m4a", startedAt: "2026-06-15T10:00:00.000Z" },
    ];
    const overrides = {
      links: [{ meetingAId: "recent", meetingBId: "upload" }],
      exclusions: [],
      bridges: [],
    };
    const groups = resolveRelatedMeetingGroups(nodes, overrides, { includeTitleKeys: true });
    expect(getRelatedMeetingIds(groups, overrides, "upload")).toEqual(["recent"]);
    expect(getRelatedMeetingIds(groups, overrides, "older")).toEqual(["recent"]);
    expect(getRelatedMeetingIds(groups, overrides, "recent")).toEqual(["older", "upload"]);
    const restrictedGroups = resolveRelatedMeetingGroups(nodes.slice(0, 2), overrides, { includeTitleKeys: true });
    expect(getRelatedMeetingIds(restrictedGroups, overrides, "recent")).toEqual(["older"]);
  });

  it("keeps a removed meeting out after its title changes and allows an explicit link", () => {
    const nodes = [
      { id: "a", title: "Renamed Sync", startedAt: "2026-06-20T10:00:00.000Z" },
      { id: "b", title: "Renamed Sync", startedAt: "2026-06-13T10:00:00.000Z" },
      { id: "removed", title: "Renamed Sync", startedAt: "2026-06-15T10:00:00.000Z" },
    ];
    const overrides = {
      links: [{ meetingAId: "a", meetingBId: "removed" }],
      exclusions: [{ meetingId: "removed", excludedKey: hideAutomaticRelationsKey }],
      bridges: [],
    };
    const groups = resolveRelatedMeetingGroups(nodes, overrides, { includeTitleKeys: true });
    expect(getRelatedMeetingIds(groups, overrides, "b")).toEqual(["a"]);
    expect(getRelatedMeetingIds(groups, overrides, "removed")).toEqual(["a"]);
  });

  it("bridges two series continuously so future occurrences automatically join the merged group", () => {
    const groups = resolveRelatedMeetingGroups(
      [
        {
          id: "a1",
          title: "Design Review",
          startedAt: "2026-06-20T10:00:00.000Z",
          calendarSeriesKey: "series:conn1:design",
        },
        {
          id: "b1",
          title: "Frontend Sync",
          startedAt: "2026-06-18T10:00:00.000Z",
          calendarSeriesKey: "series:conn1:frontend",
        },
        {
          id: "b_future",
          title: "Frontend Sync",
          startedAt: "2026-06-25T10:00:00.000Z",
          calendarSeriesKey: "series:conn1:frontend",
        },
        {
          id: "upload_solo",
          title: "北极光.m4a",
          startedAt: "2026-06-19T10:00:00.000Z",
        },
      ],
      {
        links: [],
        exclusions: [],
        bridges: [
          {
            leftKey: "series:conn1:design",
            rightKey: "series:conn1:frontend",
          },
          {
            leftKey: meetingIdentityKey("upload_solo"),
            rightKey: "series:conn1:design",
          },
        ],
      },
      { includeTitleKeys: true },
    );

    expect(groups).toHaveLength(1);
    expect(groups[0].id).toBe("b_future");
    expect(groups[0].relatedMeetings.map((item) => item.id)).toEqual([
      "a1",
      "upload_solo",
      "b1",
    ]);
  });

  it("keeps excluded meetings unfolded in buildMeetingLibraryPage smart view", () => {
    const now = new Date("2026-06-28T12:00:00.000Z");
    const excludedKeys = getMeetingAutoRelationKeys(
      {
        title: "Weekly Sync",
        externalParticipantKeys: [],
      },
      { includeTitleKeys: true },
    );
    const page = buildMeetingLibraryPage(
      [
        {
          id: "m1",
          title: "Weekly Sync",
          platform: "google_meet",
          startedAt: "2026-06-20T10:00:00.000Z",
          status: "ready",
        },
        {
          id: "m_kicked",
          title: "Weekly Sync",
          platform: "google_meet",
          startedAt: "2026-06-13T10:00:00.000Z",
          status: "ready",
        },
      ],
      {
        now,
        sort: "smart",
        relationOverrides: {
          links: [],
          bridges: [],
          exclusions: excludedKeys.map((excludedKey) => ({
            meetingId: "m_kicked",
            excludedKey,
          })),
        },
      },
    );

    expect(page.meetings).toHaveLength(2);
    expect(page.meetings[0].id).toBe("m1");
    expect(page.meetings[0].relatedMeetings).toEqual([]);
    expect(page.meetings[1].id).toBe("m_kicked");
    expect(page.meetings[1].relatedMeetings).toEqual([]);
  });
});
