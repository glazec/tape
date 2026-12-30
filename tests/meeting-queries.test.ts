import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { databaseSql, getWorkspace, select } = vi.hoisted(() => ({
  databaseSql: vi.fn(),
  getWorkspace: vi.fn(),
  select: vi.fn(),
}));

vi.mock("@/lib/workspace", () => ({
  getOrCreateWorkspaceForSessionUser: getWorkspace,
}));

vi.mock("@/db/client", () => ({
  databaseSql,
  db: {
    select,
  },
}));

const dialect = new PgDialect();

function toQuery(condition: SQL) {
  return dialect.sqlToQuery(condition);
}

function expectUsesCurrentTranscriptJob(condition: SQL) {
  const query = toQuery(condition);

  expect(query.sql).toContain('"transcript_segments"."job_id"');
  expect(query.sql).toContain("from transcript_jobs");
  expect(query.sql).toContain("current_jobs.status = 'completed'");
  expect(query.sql).toContain("current_jobs.mode = 'append'");
}

function expectSearchesLibraryMatches(
  condition: SQL,
  search: string,
  include: { participants: boolean; transcript: boolean },
) {
  const query = toQuery(condition);
  const sql = query.sql.replace(/\s+/g, " ");
  const call = sql.match(
    /"meetings"\."id" in \( select search_match\.meeting_id from app_private\.meeting_library_search_matches\( \$(\d+), (true|false), (true|false) \) as search_match \)/,
  );

  expect(call).not.toBeNull();
  expect(query.params[Number(call?.[1]) - 1]).toBe(`%${search}%`);
  expect(call?.[2]).toBe(String(include.participants));
  expect(call?.[3]).toBe(String(include.transcript));
  // Child rows are matched inside the security-definer function. Scanning
  // them here runs their row policies and speaker_name() once per row.
  expect(sql.match(/meeting_library_search_matches/g)).toHaveLength(1);
  expect(sql).not.toContain('"transcript_segments"');
  expect(sql).not.toContain('"meeting_attendees"');
  expect(sql).not.toContain('"meeting_participant_timeline"');
  expect(sql).not.toContain("app_private.speaker_name");

  return sql;
}

async function getLibrarySearchCondition(search: string, searchScope?: string) {
  const meetingWhere = vi.fn((condition: SQL) => {
    void condition;

    return {
      orderBy: vi.fn().mockResolvedValue([]),
    };
  });

  select.mockReturnValueOnce({
    from: () => ({
      leftJoin: () => ({
        where: meetingWhere,
      }),
    }),
  });
  const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

  await listMeetingsForWorkspace(
    {
      teamId: "team_123",
      userId: "user_123",
      domain: "iosg.vc",
      canCreateMeetings: true,
    },
    search,
    searchScope ? { searchScope: searchScope as never } : undefined,
  );

  return meetingWhere.mock.calls[0][0] as SQL;
}

function expectScopesDashboardToUser(condition: SQL, userId: string) {
  const query = toQuery(condition);

  expect(query.sql).toContain('"meetings"."owner_user_id" =');
  expect(query.params).toContain(userId);
}

describe("ensureSessionWorkspaceAndReadMeetingTranscript", () => {
  afterEach(() => {
    getWorkspace.mockReset();
    select.mockReset();
    vi.resetModules();
  });

  it("loads cancelled meetings by direct id", async () => {
    const meetingWhere = vi.fn((condition: SQL) => {
      void condition;

      return {
        orderBy: () => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: "11111111-1111-4111-8111-111111111111",
              teamId: "team_123",
              title: "Cancelled partner sync",
              platform: "zoom",
              status: "cancelled",
              transcriptJobStatus: null,
              audioObjectKey: null,
              calendarAttendeeEmails: [],
              recallRecordingId: null,
              recordedDurationMs: 45 * 60 * 1000,
              transcriptDurationMs: 30 * 60 * 1000,
              translationErrorMessage: null,
              translationLanguage: "en",
              translationStatus: null,
            },
          ]),
        }),
      };
    });

    getWorkspace.mockResolvedValue({ teamId: "team_123", userId: "user_123" });
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            leftJoin: () => ({
              where: meetingWhere,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { ensureSessionWorkspaceAndReadMeetingTranscript } =
      await import("@/lib/meeting-queries");

    await expect(
      ensureSessionWorkspaceAndReadMeetingTranscript(
        {
          id: "user_123",
          email: "user@example.com",
          name: null,
        },
        "11111111-1111-4111-8111-111111111111",
      ),
    ).resolves.toMatchObject({
      id: "11111111-1111-4111-8111-111111111111",
      status: "cancelled",
      durationMs: 45 * 60 * 1000,
      title: "Cancelled partner sync",
      translationLanguage: "en",
    });

    const query = toQuery(meetingWhere.mock.calls[0][0]);
    expect(query.sql).not.toContain('"meetings"."status" <>');
    expect(query.params).not.toContain("cancelled");
  });

  it("renames default meeting titles on the detail page", async () => {
    getWorkspace.mockResolvedValue({
      teamId: "team_123",
      userId: "user_123",
      domain: "iosg.vc",
    });
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            leftJoin: () => ({
              where: () => ({
                orderBy: () => ({
                  limit: vi.fn().mockResolvedValue([
                    {
                      id: "11111111-1111-4111-8111-111111111111",
                      teamId: "team_123",
                      title: "meeting with IOSG",
                      platform: "google_meet",
                      status: "ready",
                      transcriptJobStatus: null,
                      audioObjectKey: null,
                      calendarAttendeeEmails: [
                        "alice@iosg.vc",
                        "founder@nascent.xyz",
                      ],
                      recallRecordingId: null,
                      translationErrorMessage: null,
                      translationStatus: null,
                    },
                  ]),
                }),
              }),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { ensureSessionWorkspaceAndReadMeetingTranscript } =
      await import("@/lib/meeting-queries");

    await expect(
      ensureSessionWorkspaceAndReadMeetingTranscript(
        {
          id: "user_123",
          email: "user@example.com",
          name: null,
        },
        "11111111-1111-4111-8111-111111111111",
      ),
    ).resolves.toMatchObject({
      title: "IOSG <> Nascent",
    });
  });

  it.each([
    { audioObjectKey: null, playable: false },
    { audioObjectKey: "saved.mp3", playable: true },
  ])("only offers stored audio during live Recall capture ($audioObjectKey)", async ({ audioObjectKey, playable }) => {
    const id = "11111111-1111-4111-8111-111111111111";
    getWorkspace.mockResolvedValue({ teamId: "team_123", userId: "user_123" });
    select.mockReturnValueOnce({
      from: () => ({
        leftJoin: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: () => ({
                limit: async () => [{
                  id,
                  title: "Live call",
                  platform: "zoom",
                  status: "recording",
                  recallRecordingId: "recording_123",
                  audioObjectKey,
                  calendarAttendeeEmails: [],
                }],
              }),
            }),
          }),
        }),
      }),
    }).mockReturnValue({
      from: () => ({ where: () => ({ orderBy: async () => [] }) }),
    });
    const { ensureSessionWorkspaceAndReadMeetingTranscript } = await import("@/lib/meeting-queries");
    const meeting = await ensureSessionWorkspaceAndReadMeetingTranscript(
      { id: "user_123", email: "user@example.com", name: null },
      id,
    );

    expect(meeting?.audioUrl).toBe(playable ? `/api/meetings/${id}/audio` : null);
  });

  it("exposes the audio route for Recall recordings without an R2 asset", async () => {
    const segmentWhere = vi.fn((condition: SQL) => {
      void condition;

      return {
        orderBy: vi.fn().mockResolvedValue([]),
      };
    });

    getWorkspace.mockResolvedValue({ teamId: "team_123", userId: "user_123" });
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            leftJoin: () => ({
              where: () => ({
                orderBy: () => ({
                  limit: vi.fn().mockResolvedValue([
                    {
                      canManage: true,
                      id: "11111111-1111-4111-8111-111111111111",
                      teamId: "team_123",
                      title: "Customer sync",
                      platform: "google_meet",
                      status: "processing",
                      transcriptJobStatus: "running",
                      audioObjectKey: null,
                      calendarAttendeeEmails: [
                        "alice@example.com",
                        "participant@iosg.vc",
                        "updated.guest@nascent.xyz",
                      ],
                      recallRecordingId: "recording_123",
                    },
                  ]),
                }),
              }),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: segmentWhere,
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: () => ({
                limit: vi.fn().mockResolvedValue([
                  {
                    email: "alice@example.com",
                    name: "Alice Chen",
                  },
                  {
                    email: "jane.doe@nascent.xyz",
                    name: null,
                  },
                  {
                    email: "participant@iosg.vc",
                    name: null,
                  },
                ]),
              }),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: vi.fn().mockResolvedValue([
                {
                  email: null,
                  name: "Participant",
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([
              {
                aliases: ["nascent.xyz"],
                normalizedValue: "nascent",
                type: "organization",
                value: "Nascent",
              },
              {
                aliases: [],
                normalizedValue: "darko",
                type: "name",
                value: "Darko",
              },
              {
                aliases: [],
                normalizedValue: "20 million",
                type: "money",
                value: "20 million",
              },
              {
                aliases: [],
                normalizedValue: "solana",
                type: "product",
                value: "Solana",
              },
            ]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([
              {
                id: "55555555-5555-4555-8555-555555555555",
                capturedAt: new Date("2026-06-29T14:01:05.000Z"),
                timestampMs: 65000,
              },
            ]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          orderBy: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const { ensureSessionWorkspaceAndReadMeetingTranscript } =
      await import("@/lib/meeting-queries");

    await expect(
      ensureSessionWorkspaceAndReadMeetingTranscript(
        {
          id: "user_123",
          email: "user@example.com",
          name: null,
        },
        "11111111-1111-4111-8111-111111111111",
      ),
    ).resolves.toMatchObject({
      accessScope: "workspace",
      audioUrl: "/api/meetings/11111111-1111-4111-8111-111111111111/audio",
      speakerSuggestions: [
        {
          email: "alice@example.com",
          name: "Alice Chen",
        },
        {
          email: "jane.doe@nascent.xyz",
          name: "Jane Doe",
        },
        {
          email: "participant@iosg.vc",
          name: "Participant",
        },
        {
          email: "updated.guest@nascent.xyz",
          name: "Updated Guest",
        },
      ],
      entities: [
        {
          aliases: ["nascent.xyz"],
          normalizedValue: "nascent",
          type: "organization",
          value: "Nascent",
        },
        {
          normalizedValue: "darko",
          type: "name",
          value: "Darko",
        },
        {
          normalizedValue: "20 million",
          type: "money",
          value: "20 million",
        },
      ],
      visualAssets: [
        {
          id: "55555555-5555-4555-8555-555555555555",
          capturedAt: "2026-06-29T14:01:05.000Z",
          timestampMs: 65000,
          url: "/api/meetings/11111111-1111-4111-8111-111111111111/images/55555555-5555-4555-8555-555555555555",
        },
      ],
      transcriptJobStatus: "running",
    });

    expectUsesCurrentTranscriptJob(segmentWhere.mock.calls[0][0]);
  });

  it("checks synthesized local recorder audio when deciding if the player is available", async () => {
    const mediaLeftJoin = vi.fn((_table: unknown, condition: SQL) => {
      void condition;

      return {
        leftJoin: () => ({
          where: () => ({
            orderBy: () => ({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      };
    });

    getWorkspace.mockResolvedValue({ teamId: "team_123", userId: "user_123" });
    select.mockReturnValueOnce({
      from: () => ({
        leftJoin: mediaLeftJoin,
      }),
    });
    const { ensureSessionWorkspaceAndReadMeetingTranscript } =
      await import("@/lib/meeting-queries");

    await expect(
      ensureSessionWorkspaceAndReadMeetingTranscript(
        {
          id: "user_123",
          email: "user@example.com",
          name: null,
        },
        "11111111-1111-4111-8111-111111111111",
      ),
    ).resolves.toBeNull();

    const query = toQuery(mediaLeftJoin.mock.calls[0][1]);
    expect(query.params).toEqual(
      expect.arrayContaining(["synthesized_audio", "audio"]),
    );
  });

  it("exposes audio for transcripts shared from another workspace", async () => {
    getWorkspace.mockResolvedValue({ teamId: "team_123", userId: "user_123" });
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            leftJoin: () => ({
              where: () => ({
                orderBy: () => ({
                  limit: vi.fn().mockResolvedValue([
                    {
                      id: "11111111-1111-4111-8111-111111111111",
                      teamId: "team_other",
                      title: "Partner sync",
                      platform: "google_meet",
                      status: "ready",
                      transcriptJobStatus: null,
                      audioObjectKey: "audio.mp3",
                      calendarAttendeeEmails: ["guest@partner.com"],
                      recallRecordingId: "recording_123",
                    },
                  ]),
                }),
              }),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          orderBy: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    const { ensureSessionWorkspaceAndReadMeetingTranscript } =
      await import("@/lib/meeting-queries");

    await expect(
      ensureSessionWorkspaceAndReadMeetingTranscript(
        {
          id: "user_123",
          email: "user@example.com",
          name: null,
        },
        "11111111-1111-4111-8111-111111111111",
      ),
    ).resolves.toMatchObject({
      accessScope: "shared",
      accessPeople: [],
      audioUrl: "/api/meetings/11111111-1111-4111-8111-111111111111/audio",
    });
  });
});

describe("listMeetingAccessPeople", () => {
  afterEach(() => {
    select.mockReset();
    vi.resetModules();
  });

  it("includes pending participant grants and excludes the owner", async () => {
    const accessWhere = vi.fn((condition: SQL) => {
      void condition;

      return {
        orderBy: vi.fn().mockResolvedValue([
          {
            email: "owner@example.com",
            id: "owner_123",
            name: "Owner",
          },
          {
            email: "member@example.com",
            id: "member_123",
            name: "Member",
          },
          {
            email: "pending@example.com",
            id: null,
            name: null,
          },
        ]),
      };
    });
    select.mockReturnValue({
      from: () => ({
        leftJoin: () => ({ where: accessWhere }),
      }),
    });
    const { listMeetingAccessPeople } = await import(
      "@/lib/meeting-queries"
    );

    await expect(
      listMeetingAccessPeople("meeting_123", "owner_123"),
    ).resolves.toEqual([
      {
        email: "member@example.com",
        name: "Member",
      },
      {
        email: "pending@example.com",
        name: null,
      },
    ]);

    const query = toQuery(accessWhere.mock.calls[0][0]);
    expect(query.sql).toContain('"meeting_access_sources"."meeting_id"');
    expect(query.sql).toContain('"meeting_access_sources"."revoked_at" is null');
  });
});

describe("listMeetingDetailRelatedMeetingsForWorkspace", () => {
  afterEach(() => {
    getWorkspace.mockReset();
    select.mockReset();
    vi.resetModules();
  });

  it("lists readable related meetings with transcript previews", async () => {
    const meetingWhere = vi.fn((condition: SQL) => {
      void condition;

      return {
        orderBy: vi.fn().mockResolvedValue([
          {
            id: "22222222-2222-4222-8222-222222222222",
            title: "Nascent follow up",
            startedAt: new Date("2026-06-27T12:00:00.000Z"),
            createdAt: new Date("2026-06-27T11:59:00.000Z"),
            calendarAttendeeEmails: ["alice@iosg.vc", "founder@nascent.xyz"],
          },
          {
            id: "11111111-1111-4111-8111-111111111111",
            title: "Nascent intro",
            startedAt: new Date("2026-06-20T12:00:00.000Z"),
            createdAt: new Date("2026-06-20T11:59:00.000Z"),
            calendarAttendeeEmails: ["bob@iosg.vc", "founder@nascent.xyz"],
          },
          {
            id: "33333333-3333-4333-8333-333333333333",
            title: "Internal review",
            startedAt: new Date("2026-06-19T12:00:00.000Z"),
            createdAt: new Date("2026-06-19T11:59:00.000Z"),
            calendarAttendeeEmails: ["bob@iosg.vc"],
          },
        ]),
      };
    });
    const previewWhere = vi.fn((condition: SQL) => {
      void condition;

      return {
        orderBy: () => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: "segment_1",
              speaker: "Founder",
              startMs: 42_000,
              text: "We discussed the next product milestone.",
            },
          ]),
        }),
      };
    });

    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: meetingWhere,
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({ where: async () => [{
          id: "11111111-1111-4111-8111-111111111111",
          startedAt: new Date("2026-06-20T12:05:00.000Z"),
        }] }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: previewWhere,
        }),
      });
    const { listMeetingDetailRelatedMeetingsForWorkspace } =
      await import("@/lib/meeting-queries");

    await expect(
      listMeetingDetailRelatedMeetingsForWorkspace(
        {
          teamId: "team_123",
          userId: "user_123",
          domain: "iosg.vc",
          canCreateMeetings: false,
        },
        "22222222-2222-4222-8222-222222222222",
      ),
    ).resolves.toEqual([
      {
        id: "11111111-1111-4111-8111-111111111111",
        title: "Nascent intro",
        startedAt: "2026-06-20T12:05:00.000Z",
        hasMoreTranscriptSegments: false,
        transcriptPreview: [
          {
            id: "segment_1",
            speaker: "Founder",
            startMs: 42_000,
            text: "We discussed the next product milestone.",
          },
        ],
      },
    ]);

    const meetingQuery = toQuery(meetingWhere.mock.calls[0][0]);
    expect(meetingQuery.sql).toContain('"meeting_access"');
    expect(meetingQuery.sql).toContain('"team_memberships"');
    expect(meetingQuery.params).toContain("cancelled");
    expectUsesCurrentTranscriptJob(previewWhere.mock.calls[0][0]);
  });

  it("renames default titles in detail related meetings", async () => {
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                {
                  id: "22222222-2222-4222-8222-222222222222",
                  title: "Custom partner follow up",
                  startedAt: new Date("2026-06-27T12:00:00.000Z"),
                  createdAt: new Date("2026-06-27T11:59:00.000Z"),
                  calendarAttendeeEmails: [
                    "alice@iosg.vc",
                    "founder@nascent.xyz",
                  ],
                },
                {
                  id: "11111111-1111-4111-8111-111111111111",
                  title: "meeting with IOSG",
                  startedAt: new Date("2026-06-20T12:00:00.000Z"),
                  createdAt: new Date("2026-06-20T11:59:00.000Z"),
                  calendarAttendeeEmails: [
                    "bob@iosg.vc",
                    "founder@nascent.xyz",
                  ],
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({ where: async () => [{
          id: "11111111-1111-4111-8111-111111111111",
          startedAt: new Date("2026-06-20T12:05:00.000Z"),
        }] }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      });
    const { listMeetingDetailRelatedMeetingsForWorkspace } =
      await import("@/lib/meeting-queries");

    await expect(
      listMeetingDetailRelatedMeetingsForWorkspace(
        {
          teamId: "team_123",
          userId: "user_123",
          domain: "iosg.vc",
          canCreateMeetings: false,
        },
        "22222222-2222-4222-8222-222222222222",
      ),
    ).resolves.toEqual([
      expect.objectContaining({
        id: "11111111-1111-4111-8111-111111111111",
        title: "IOSG <> Nascent",
      }),
    ]);
  });
});

describe("listMeetingsForWorkspace", () => {
  beforeEach(() => {
    databaseSql.mockResolvedValue([]);
    select.mockImplementation((fields) => fields?.counts ? {
      from: () => ({ where: vi.fn().mockResolvedValue([]) }),
    } : ({
      from: () => ({
        where: () => ({
          groupBy: vi.fn().mockResolvedValue([]),
          orderBy: vi.fn().mockResolvedValue([]),
        }),
      }),
    }));
  });

  afterEach(() => {
    databaseSql.mockReset();
    getWorkspace.mockReset();
    select.mockReset();
    vi.resetModules();
  });

  it("excludes previously imported flights and reservations before library pagination", async () => {
    const rows = [
      { id: "flight", title: "Flight to Newark (UA 274)", calendarTitle: "Flight to Newark (UA 274)", status: "scheduled" },
      { id: "reservation", title: "Reservation at Blue Blossom", calendarTitle: "Reservation at Blue Blossom", status: "scheduled" },
      { id: "recorded_reservation", title: "Reservation at Blue Blossom", calendarTitle: "Reservation at Blue Blossom", status: "ready" },
      { id: "meeting", title: "Flight planning meeting", calendarTitle: "Flight planning meeting", status: "scheduled" },
      { id: "recorded", title: "Flight to Newark (UA 274)", calendarTitle: "Flight to Newark (UA 274)", status: "ready" },
      { id: "manual", title: "Flight to Newark (UA 274)", calendarTitle: null, status: "scheduled" },
    ].map(row => ({
      ...row, platform: "in_person", canManage: true, teamId: "team_123",
      calendarAttendeeEmails: [], transcriptJobStatus: null,
      createdAt: new Date("2026-08-03T11:00:00Z"),
      startedAt: new Date("2026-08-03T11:00:00Z"), endedAt: null,
    }));
    select.mockReturnValueOnce({ from: () => ({ leftJoin: () => ({
      where: () => ({ orderBy: vi.fn().mockResolvedValue(rows) }),
    }) }) });
    const { listMeetingLibraryPageForWorkspace } = await import("@/lib/meeting-queries");
    const page = await listMeetingLibraryPageForWorkspace({
      teamId: "team_123", userId: "user_123", domain: "iosg.vc", canCreateMeetings: true,
    }, { now: new Date("2026-08-03T12:30:00Z") });
    expect(page.meetings.flatMap(meeting => [meeting.id, ...(meeting.relatedMeetings ?? []).map(related => related.id)]).sort()).toEqual(["manual", "meeting", "recorded", "recorded_reservation"]);
    expect(page.hasNextPage).toBe(false);
  });

  it("marks a manageable failed remote meeting from the last hour as recoverable", async () => {
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                {
                  calendarAttendeeEmails: [],
                  canManage: true,
                  createdAt: new Date("2026-08-03T11:00:00.000Z"),
                  endedAt: new Date("2026-08-03T11:30:00.000Z"),
                  id: "55555555-5555-4555-8555-555555555555",
                  meetingUrl: "https://zoom.us/j/123456789",
                  platform: "zoom",
                  recallBotId: "bot_123",
                  startedAt: new Date("2026-08-03T11:00:00.000Z"),
                  status: "failed",
                  teamId: "team_123",
                  title: "Partner call",
                  transcriptJobStatus: null,
                  updatedAt: new Date("2026-08-03T11:45:00.000Z"),
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await expect(
      listMeetingsForWorkspace(
        {
          teamId: "team_123",
          userId: "user_123",
          domain: "iosg.vc",
          canCreateMeetings: true,
        },
        undefined,
        { now: new Date("2026-08-03T12:30:00.000Z") },
      ),
    ).resolves.toMatchObject([
      {
        canRecoverBot: true,
        id: "55555555-5555-4555-8555-555555555555",
        meetingUrl: "https://zoom.us/j/123456789",
      },
    ]);
  });

  it("uses recording timestamps when formatting dashboard rows", async () => {
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                {
                  canManage: true,
                  id: "33333333-3333-4333-8333-333333333333",
                  teamId: "team_123",
                  title: "Recorded meeting",
                  platform: "upload",
                  status: "ready",
                  transcriptJobStatus: "completed",
                  recallBotId: null,
                  startedAt: null,
                  endedAt: null,
                  createdAt: new Date("2026-07-22T12:00:00.000Z"),
                  calendarAttendeeEmails: [],
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([
              {
                meetingId: "33333333-3333-4333-8333-333333333333",
                durationMs: null,
                startedAt: new Date("2026-07-22T12:05:00.000Z"),
                endedAt: new Date("2026-07-22T12:35:00.000Z"),
                createdAt: new Date("2026-07-22T12:05:00.000Z"),
              },
            ]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await expect(
      listMeetingsForWorkspace({
        teamId: "team_123",
        userId: "user_123",
        domain: "iosg.vc",
        canCreateMeetings: true,
      }),
    ).resolves.toMatchObject([
      {
        startedAt: "2026-07-22T12:05:00.000Z",
        endedAt: "2026-07-22T12:35:00.000Z",
      },
    ]);
  });

  it("keeps newly uploaded MP3 meetings in the library even without calendar attendees", async () => {
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                {
                  canManage: true,
                  id: "33333333-3333-4333-8333-333333333333",
                  teamId: "team_123",
                  title: "Investment review",
                  platform: "upload",
                  status: "processing",
                  transcriptJobStatus: "queued",
                  recallBotId: null,
                  startedAt: new Date("2026-06-27T12:00:00.000Z"),
                  endedAt: new Date("2026-06-27T12:45:00.000Z"),
                  createdAt: new Date("2026-06-27T11:59:00.000Z"),
                  calendarAttendeeEmails: [
                    "alice@iosg.vc",
                    "founder@example.com",
                  ],
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await expect(
      listMeetingsForWorkspace({
        teamId: "team_123",
        userId: "user_123",
        domain: "iosg.vc",
        canCreateMeetings: true,
      }, undefined, { now: new Date("2026-06-28T12:00:00.000Z") }),
    ).resolves.toEqual([
      {
        id: "33333333-3333-4333-8333-333333333333",
        title: "Investment review",
        platform: "upload",
        status: "processing",
        transcriptJobStatus: "queued",
        needsSpeakerLabel: false,
        hasRecallBot: false,
        startedAt: "2026-06-27T12:00:00.000Z",
        endedAt: "2026-06-27T12:45:00.000Z",
        participantCount: 2,
        participantNames: ["Alice", "Founder"],
        accessScope: "workspace",
        relatedMeetings: [],
        olderRelatedMeetings: [],
      },
    ]);
  });

  it("uses recognized transcript speakers as ready meeting participants", async () => {
    databaseSql.mockResolvedValue([
      {
        duration_ms: null,
        meeting_id: "44444444-4444-4444-8444-444444444444",
        recognized_speaker_count: 2,
        segment_count: 12,
      },
    ]);

    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                {
                  id: "44444444-4444-4444-8444-444444444444",
                  teamId: "team_123",
                  title: "Uploaded audio",
                  platform: "upload",
                  status: "ready",
                  transcriptJobStatus: null,
                  recallBotId: null,
                  startedAt: new Date("2026-06-27T12:00:00.000Z"),
                  endedAt: new Date("2026-06-27T12:45:00.000Z"),
                  createdAt: new Date("2026-06-27T11:59:00.000Z"),
                  calendarAttendeeEmails: null,
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await expect(
      listMeetingsForWorkspace({
        teamId: "team_123",
        userId: "user_123",
        domain: "iosg.vc",
        canCreateMeetings: true,
      }, undefined, { now: new Date("2026-06-28T12:00:00.000Z") }),
    ).resolves.toMatchObject([
      {
        id: "44444444-4444-4444-8444-444444444444",
        participantCount: 2,
      },
    ]);

    const projection = select.mock.calls[0][0] as {
      calendarAttendeeEmails: SQL;
    };
    const attendeeQuery = toQuery(projection.calendarAttendeeEmails);
    expect(attendeeQuery.sql).toContain('from "meeting_attendees"');
    expect(attendeeQuery.sql).toContain('"calendar_events"."attendee_emails"');
    expect(
      attendeeQuery.sql.indexOf('"calendar_events"."attendee_emails"'),
    ).toBeLessThan(attendeeQuery.sql.indexOf('from "meeting_attendees"'));
    expect(databaseSql.mock.calls[0]?.[0].join(" ")).toContain(
      "app_private.meeting_library_transcript_stats",
    );
    expect(databaseSql.mock.calls[0]?.[0].join(" ")).toContain("::uuid[]");
  });

  it("prefers current transcript speakers over calendar attendees for ready meetings", async () => {
    databaseSql.mockResolvedValue([
      {
        duration_ms: null,
        meeting_id: "2702fadb-cdf7-4d99-89ca-416eaa5bf640",
        recognized_speaker_count: 4,
        segment_count: 259,
      },
    ]);

    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                {
                  id: "2702fadb-cdf7-4d99-89ca-416eaa5bf640",
                  teamId: "team_123",
                  title: "Internal Meeting - Investment Strategy",
                  platform: "zoom",
                  status: "ready",
                  transcriptJobStatus: null,
                  recallBotId: "bot_123",
                  startedAt: new Date("2026-06-30T02:00:00.000Z"),
                  endedAt: new Date("2026-06-30T02:31:00.000Z"),
                  createdAt: new Date("2026-06-27T05:28:53.945Z"),
                  calendarAttendeeEmails: [
                    "member@iosg.vc",
                    "teammate@iosg.vc",
                    "participant@iosg.vc",
                    "test@iosg.vc",
                    "reviewer@iosg.vc",
                  ],
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await expect(
      listMeetingsForWorkspace({
        teamId: "team_123",
        userId: "user_123",
        domain: "iosg.vc",
        canCreateMeetings: true,
      }, undefined, { now: new Date("2026-07-01T00:00:00Z") }),
    ).resolves.toMatchObject([
      {
        id: "2702fadb-cdf7-4d99-89ca-416eaa5bf640",
        participantCount: 4,
      },
    ]);
  });

  it("searches transcripts through one library search call", async () => {
    const condition = await getLibrarySearchCondition("valuation", "transcript");
    const sql = expectSearchesLibraryMatches(condition, "valuation", {
      participants: false,
      transcript: true,
    });

    expectScopesDashboardToUser(condition, "user_123");
    expect(sql).not.toContain('"meetings"."title" ilike');
    expect(sql).not.toContain("attendee_emails");
  });

  it("searches participants through the calendar and one library search call", async () => {
    const condition = await getLibrarySearchCondition("alice", "participants");
    const sql = expectSearchesLibraryMatches(condition, "alice", {
      participants: true,
      transcript: false,
    });

    expect(sql).toContain('"calendar_events"."attendee_emails"::text ilike');
    expect(sql).not.toContain('"meetings"."title" ilike');
  });

  it("searches every field with one library search call without a scope", async () => {
    const condition = await getLibrarySearchCondition("valuation");
    const sql = expectSearchesLibraryMatches(condition, "valuation", {
      participants: true,
      transcript: true,
    });

    expect(sql).toContain('"meetings"."title" ilike');
    expect(sql).toContain('"meetings"."meeting_url" ilike');
    expect(sql).toContain('"calendar_events"."attendee_emails"::text ilike');
  });

  it("searches titles without the library search call", async () => {
    const condition = await getLibrarySearchCondition("valuation", "title");
    const query = toQuery(condition);
    const sql = query.sql.replace(/\s+/g, " ");

    expect(sql).toContain('"meetings"."title" ilike');
    expect(query.params).toContain("%valuation%");
    expect(sql).not.toContain("meeting_library_search_matches");
  });

  it("counts an unlabeled ready transcript as one participant", async () => {
    databaseSql.mockResolvedValue([
      {
        duration_ms: null,
        meeting_id: "55555555-5555-4555-8555-555555555555",
        recognized_speaker_count: 0,
        segment_count: 1,
      },
    ]);

    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                {
                  id: "55555555-5555-4555-8555-555555555555",
                  teamId: "team_123",
                  title: "Uploaded audio",
                  platform: "upload",
                  status: "ready",
                  transcriptJobStatus: null,
                  recallBotId: null,
                  startedAt: new Date("2026-06-24T06:13:00.000Z"),
                  endedAt: null,
                  createdAt: new Date("2026-06-24T06:13:00.000Z"),
                  calendarAttendeeEmails: null,
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await expect(
      listMeetingsForWorkspace({
        teamId: "team_123",
        userId: "user_123",
        domain: "iosg.vc",
        canCreateMeetings: true,
      }, undefined, { now: new Date("2026-06-28T12:00:00.000Z") }),
    ).resolves.toMatchObject([
      {
        id: "55555555-5555-4555-8555-555555555555",
        participantCount: 1,
      },
    ]);
  });

  it("uses transcript segment timing as upload duration", async () => {
    databaseSql.mockResolvedValue([
      {
        duration_ms: 1478342,
        meeting_id: "66666666-6666-4666-8666-666666666666",
        recognized_speaker_count: 2,
        segment_count: 237,
      },
    ]);

    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                {
                  id: "66666666-6666-4666-8666-666666666666",
                  teamId: "team_123",
                  title: "Uploaded audio",
                  platform: "upload",
                  status: "ready",
                  transcriptJobStatus: null,
                  recallBotId: null,
                  startedAt: new Date("2026-06-27T23:10:00.000Z"),
                  endedAt: null,
                  createdAt: new Date("2026-06-27T23:10:00.000Z"),
                  calendarAttendeeEmails: null,
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await expect(
      listMeetingsForWorkspace({
        teamId: "team_123",
        userId: "user_123",
        domain: "iosg.vc",
        canCreateMeetings: true,
      }, undefined, { now: new Date("2026-06-28T12:00:00.000Z") }),
    ).resolves.toMatchObject([
      {
        id: "66666666-6666-4666-8666-666666666666",
        durationMs: 1478342,
      },
    ]);
  });

  it("prioritizes active work before paging the meeting library", async () => {
    const orderBy = vi.fn().mockResolvedValue([]);
    const meetingWhere = vi.fn((condition: SQL) => {
      void condition;

      return { orderBy };
    });

    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: meetingWhere,
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await listMeetingsForWorkspace({
      teamId: "team_123",
      userId: "user_123",
      domain: "iosg.vc",
      canCreateMeetings: true,
    });

    expect(orderBy.mock.calls[0]).toHaveLength(3);
    const meetingQuery = toQuery(meetingWhere.mock.calls[0][0]);
    expect(meetingQuery.sql).toContain('"meeting_access"');
    expect(meetingQuery.sql).not.toContain('"team_memberships"');
  });

  it("enriches only 50 visible table rows out of 206 matches", async () => {
    const matchingRows = Array.from({ length: 206 }, (_, index) => {
      const id = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
      const startedAt = new Date(
        Date.UTC(2026, 6, 28, 12, 0) - index * 60_000,
      ).toISOString();

      return meetingRow({
        id,
        title: `Meeting ${index + 1}`,
        status: "ready",
        startedAt,
      });
    });
    const visibleMeetingIds = matchingRows
      .slice(0, 50)
      .map((meeting) => meeting.id);
    const hiddenMeetingId = matchingRows[50].id;
    const recordingWhere = vi.fn((condition: SQL) => {
      void condition;

      return {
        orderBy: vi.fn().mockResolvedValue([]),
      };
    });

    const speakerWhere = vi.fn<(condition: SQL) => Promise<unknown[]>>().mockResolvedValue([{
      id: visibleMeetingIds[0], counts: { total: 2, unlabeled: 1 },
    }]);
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue(matchingRows),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: recordingWhere,
        }),
      })
      .mockReturnValueOnce({ from: () => ({ where: speakerWhere }) });
    const { listMeetingLibraryPageForWorkspace } = await import(
      "@/lib/meeting-queries"
    );

    const page = await listMeetingLibraryPageForWorkspace(
      {
        teamId: "team_123",
        userId: "user_123",
        domain: "iosg.vc",
        canCreateMeetings: true,
      },
    );

    expect(page.meetings.map((meeting) => meeting.id)).toEqual(
      visibleMeetingIds,
    );
    expect(toQuery(speakerWhere.mock.calls[0][0]).params).toEqual(visibleMeetingIds);
    expect(page.meetings[0].needsSpeakerLabel).toBe(true);
    expect(toQuery(select.mock.calls[0][0].speakerLabelCounts).sql).toBe("null");
    expect(databaseSql.mock.calls[0]?.[1]).toEqual(visibleMeetingIds);
    expect(toQuery(recordingWhere.mock.calls[0][0]).params).toContain(
      visibleMeetingIds[0],
    );
    expect(toQuery(recordingWhere.mock.calls[0][0]).params).not.toContain(
      hiddenMeetingId,
    );
  });

  it("loads ranking stats for all matches when sorting by duration", async () => {
    const shorterMeetingId = "11111111-1111-4111-8111-111111111111";
    const longerMeetingId = "22222222-2222-4222-8222-222222222222";

    databaseSql.mockResolvedValue([
      {
        duration_ms: 10_000,
        meeting_id: shorterMeetingId,
        recognized_speaker_count: 1,
        segment_count: 1,
      },
      {
        duration_ms: 20_000,
        meeting_id: longerMeetingId,
        recognized_speaker_count: 1,
        segment_count: 1,
      },
    ]);
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                meetingRow({
                  id: shorterMeetingId,
                  title: "Shorter meeting",
                  status: "ready",
                  startedAt: "2026-07-28T12:00:00.000Z",
                }),
                meetingRow({
                  id: longerMeetingId,
                  title: "Longer meeting",
                  status: "ready",
                  startedAt: "2026-07-27T12:00:00.000Z",
                }),
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingLibraryPageForWorkspace } = await import(
      "@/lib/meeting-queries"
    );

    const page = await listMeetingLibraryPageForWorkspace(
      {
        teamId: "team_123",
        userId: "user_123",
        domain: "iosg.vc",
        canCreateMeetings: true,
      },
      { pageSize: 1, sort: "duration_desc" },
    );

    expect(page.meetings.map((meeting) => meeting.id)).toEqual([
      longerMeetingId,
    ]);
    expect(databaseSql.mock.calls[0]?.[1]).toEqual([
      shorterMeetingId,
      longerMeetingId,
    ]);
    expect(select).toHaveBeenCalledTimes(3);
  });

  it("shows past in person meetings and only the next 3 scheduled bot meetings", async () => {
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                meetingRow({
                  id: "11111111-1111-4111-8111-111111111111",
                  title: "Ready transcript",
                  status: "ready",
                  startedAt: "2026-06-26T12:00:00.000Z",
                }),
                meetingRow({
                  id: "22222222-2222-4222-8222-222222222222",
                  title: "Next bot join",
                  status: "scheduled",
                  recallBotId: "bot_1",
                  startedAt: "2026-06-28T14:00:00.000Z",
                }),
                meetingRow({
                  id: "33333333-3333-4333-8333-333333333333",
                  title: "Second bot join",
                  status: "scheduled",
                  recallBotId: "bot_2",
                  startedAt: "2026-06-28T15:00:00.000Z",
                }),
                meetingRow({
                  id: "44444444-4444-4444-8444-444444444444",
                  title: "Third bot join",
                  status: "scheduled",
                  recallBotId: "bot_3",
                  startedAt: "2026-06-28T16:00:00.000Z",
                }),
                meetingRow({
                  id: "55555555-5555-4555-8555-555555555555",
                  title: "Fourth bot join",
                  status: "scheduled",
                  recallBotId: "bot_4",
                  startedAt: "2026-06-28T17:00:00.000Z",
                }),
                meetingRow({
                  id: "66666666-6666-4666-8666-666666666666",
                  title: "No bot scheduled",
                  status: "scheduled",
                  recallBotId: null,
                  startedAt: "2026-06-28T13:00:00.000Z",
                }),
                meetingRow({
                  id: "77777777-7777-4777-8777-777777777777",
                  title: "In person meeting",
                  platform: "in_person",
                  status: "scheduled",
                  recallBotId: null,
                  startedAt: "2026-06-27T13:00:00.000Z",
                }),
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await expect(
      listMeetingsForWorkspace(
        {
          teamId: "team_123",
          userId: "user_123",
          domain: "iosg.vc",
          canCreateMeetings: true,
        },
        undefined,
        { now: new Date("2026-06-28T12:00:00.000Z") },
      ),
    ).resolves.toEqual([
      expect.objectContaining({ title: "Next bot join" }),
      expect.objectContaining({ title: "Second bot join" }),
      expect.objectContaining({ title: "Third bot join" }),
      expect.objectContaining({ title: "In person meeting" }),
      expect.objectContaining({ title: "Ready transcript" }),
    ]);
  });

  it("groups related meetings by shared external calendar attendees", async () => {
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                {
                  id: "11111111-1111-4111-8111-111111111111",
                  teamId: "team_123",
                  title: "Founder intro",
                  platform: "google_meet",
                  status: "ready",
                  transcriptJobStatus: null,
                  recallBotId: null,
                  startedAt: new Date("2026-06-20T10:00:00.000Z"),
                  createdAt: new Date("2026-06-20T09:00:00.000Z"),
                  calendarAttendeeEmails: [
                    "alice@iosg.vc",
                    "founder@nascent.xyz",
                  ],
                },
                {
                  id: "22222222-2222-4222-8222-222222222222",
                  teamId: "team_123",
                  title: "Founder follow up",
                  platform: "google_meet",
                  status: "ready",
                  transcriptJobStatus: null,
                  recallBotId: null,
                  startedAt: new Date("2026-06-27T10:00:00.000Z"),
                  createdAt: new Date("2026-06-27T09:00:00.000Z"),
                  calendarAttendeeEmails: [
                    "bob@iosg.vc",
                    "partner@nascent.xyz",
                  ],
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await expect(
      listMeetingsForWorkspace(
        {
          teamId: "team_123",
          userId: "user_123",
          domain: "iosg.vc",
          canCreateMeetings: true,
        },
        undefined,
        { now: new Date("2026-06-28T12:00:00.000Z") },
      ),
    ).resolves.toMatchObject([
      expect.objectContaining({
        id: "22222222-2222-4222-8222-222222222222",
        relatedMeetings: [
          expect.objectContaining({
            id: "11111111-1111-4111-8111-111111111111",
            title: "Founder intro",
            platform: "google_meet",
            participantCount: 2,
            startedAt: "2026-06-20T10:00:00.000Z",
            status: "ready",
          }),
        ],
      }),
    ]);
  });

  it("renames workspace default titles from external attendee domains in the library", async () => {
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                {
                  id: "11111111-1111-4111-8111-111111111111",
                  teamId: "team_123",
                  title: "meeting with IOSG",
                  platform: "google_meet",
                  status: "ready",
                  transcriptJobStatus: null,
                  recallBotId: null,
                  startedAt: new Date("2026-06-27T10:00:00.000Z"),
                  createdAt: new Date("2026-06-27T09:00:00.000Z"),
                  calendarAttendeeEmails: [
                    "alice@iosg.vc",
                    "founder@nascent.xyz",
                  ],
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await expect(
      listMeetingsForWorkspace({
        teamId: "team_123",
        userId: "user_123",
        domain: "iosg.vc",
        canCreateMeetings: true,
      }, undefined, { now: new Date("2026-06-28T12:00:00.000Z") }),
    ).resolves.toMatchObject([
      expect.objectContaining({
        id: "11111111-1111-4111-8111-111111111111",
        title: "IOSG <> Nascent",
      }),
    ]);
  });

  it("does not load detected entities for dashboard table rows", async () => {
    select
      .mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              orderBy: vi.fn().mockResolvedValue([
                {
                  id: "11111111-1111-4111-8111-111111111111",
                  teamId: "team_123",
                  title: "Nascent intro",
                  platform: "google_meet",
                  status: "ready",
                  transcriptJobStatus: null,
                  recallBotId: null,
                  startedAt: new Date("2026-06-20T10:00:00.000Z"),
                  createdAt: new Date("2026-06-20T09:00:00.000Z"),
                  calendarAttendeeEmails: [],
                },
                {
                  id: "22222222-2222-4222-8222-222222222222",
                  teamId: "team_123",
                  title: "Nascent follow up",
                  platform: "google_meet",
                  status: "ready",
                  transcriptJobStatus: null,
                  recallBotId: null,
                  startedAt: new Date("2026-06-27T10:00:00.000Z"),
                  createdAt: new Date("2026-06-27T09:00:00.000Z"),
                  calendarAttendeeEmails: [],
                },
              ]),
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      });
    const { listMeetingsForWorkspace } = await import("@/lib/meeting-queries");

    await expect(
      listMeetingsForWorkspace(
        {
          teamId: "team_123",
          userId: "user_123",
          domain: "iosg.vc",
          canCreateMeetings: true,
        },
        undefined,
        { now: new Date("2026-06-28T10:00:00.000Z") },
      ),
    ).resolves.toMatchObject([
      expect.objectContaining({
        id: "22222222-2222-4222-8222-222222222222",
        relatedMeetings: [],
      }),
      expect.objectContaining({
        id: "11111111-1111-4111-8111-111111111111",
        relatedMeetings: [],
      }),
    ]);
    expect(select).toHaveBeenCalledTimes(3);
    expect(select.mock.calls[1][0]).not.toHaveProperty("normalizedValue");
    expect(select.mock.calls[1][0]).not.toHaveProperty("type");
  });
});

describe("buildMeetingLibraryPage", () => {
  afterEach(() => {
    vi.resetModules();
  });

  it("sorts visible library meetings by newest started time across platforms", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        libraryMeeting({
          id: "11111111-1111-4111-8111-111111111111",
          title: "Older upload",
          platform: "upload",
          startedAt: "2026-06-27T10:00:00.000Z",
        }),
        libraryMeeting({
          id: "22222222-2222-4222-8222-222222222222",
          title: "Newest meet",
          platform: "google_meet",
          startedAt: "2026-06-27T12:00:00.000Z",
        }),
        libraryMeeting({
          id: "33333333-3333-4333-8333-333333333333",
          title: "Middle zoom",
          platform: "zoom",
          startedAt: "2026-06-27T11:00:00.000Z",
        }),
      ],
      { now: new Date("2026-06-28T12:00:00.000Z") },
    );

    expect(page.meetings.map((meeting) => meeting.title)).toEqual([
      "Newest meet",
      "Middle zoom",
      "Older upload",
    ]);
  });

  it.each(["smart", "time_desc"] as const)(
    "limits scheduled meetings to 48 hours before grouping and pagination with %s sorting",
    async (sort) => {
      const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");
      const page = buildMeetingLibraryPage(
        [
          ...["in_person", "zoom"].flatMap((platform) =>
            [
              ["today", "2026-06-28T14:00:00.000Z"],
              ["inside", "2026-06-30T11:59:59.999Z"],
              ["boundary", "2026-06-30T12:00:00.000Z"],
              ["later", "2026-07-10T12:00:00.000Z"],
            ].map(([label, startedAt]) => ({
              ...libraryMeeting({
                id: `${platform}-${label}`,
                title: `${platform} ${label}`,
                platform: platform as "in_person" | "zoom",
                startedAt,
              }),
              status: "scheduled" as const,
              hasRecallBot: platform === "zoom",
            })),
          ),
          libraryMeeting({
            id: "past",
            title: "Past transcript",
            platform: "zoom",
            startedAt: "2026-06-28T10:00:00.000Z",
          }),
        ],
        { now: new Date("2026-06-28T12:00:00.000Z"), sort, pageSize: 5 },
      );

      expect(page.meetings.map((meeting) => meeting.id).sort()).toEqual([
        "in_person-inside", "in_person-today", "past", "zoom-inside", "zoom-today",
      ]);
      expect(page.hasNextPage).toBe(false);
    },
  );

  it("keeps today's meetings together before tomorrow in the viewer's timezone", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");
    const meetings = [
      libraryMeeting({ id: "earlier", title: "Morning call", platform: "zoom", startedAt: "2026-12-07T16:45:00Z" }),
      { ...libraryMeeting({ id: "video", title: "Video call", platform: "zoom", startedAt: "2026-12-08T01:00:00Z" }), status: "scheduled" as const, hasRecallBot: true },
      libraryMeeting({ id: "in-person", title: "Local introduction", platform: "in_person", startedAt: "2026-12-07T18:00:00Z", status: "scheduled" }),
      libraryMeeting({ id: "tomorrow", title: "Local dinner", platform: "in_person", startedAt: "2026-12-08T23:30:00Z", status: "scheduled" }),
      libraryMeeting({ id: "yesterday", title: "Earlier recording", platform: "zoom", startedAt: "2026-12-07T03:00:00Z", status: "processing" }),
    ];
    const options = {
      now: new Date("2026-12-07T17:58:00Z"),
      timeZone: "America/New_York",
      pageSize: 3,
    };

    const today = buildMeetingLibraryPage(meetings, options);
    expect(today.meetings.map((meeting) => meeting.id)).toEqual(["video", "in-person", "earlier"]);
    expect(today.hasNextPage).toBe(true);
    const nextPage = buildMeetingLibraryPage(meetings, { ...options, page: 2 });
    expect(nextPage.meetings.map((meeting) => meeting.id)).toEqual(["tomorrow", "yesterday"]);
  });

  it("hides cancelled meetings from the library", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        libraryMeeting({
          id: "11111111-1111-4111-8111-111111111111",
          title: "Cancelled partner sync",
          platform: "google_meet",
          startedAt: "2026-06-27T12:00:00.000Z",
          status: "cancelled",
        }),
        libraryMeeting({
          id: "22222222-2222-4222-8222-222222222222",
          title: "Ready founder call",
          platform: "zoom",
          startedAt: "2026-06-27T11:00:00.000Z",
        }),
      ],
      { now: new Date("2026-06-28T12:00:00.000Z") },
    );

    expect(page.meetings.map((meeting) => meeting.title)).toEqual([
      "Ready founder call",
    ]);
    expect(page.hasOlderMeetings).toBe(false);
  });

  it("shows the last six months by default and reports older history", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        libraryMeeting({
          id: "11111111-1111-4111-8111-111111111111",
          title: "Recent founder call",
          platform: "google_meet",
          startedAt: "2026-06-27T12:00:00.000Z",
        }),
        libraryMeeting({
          id: "22222222-2222-4222-8222-222222222222",
          title: "Older board prep",
          platform: "zoom",
          startedAt: "2025-11-27T12:00:00.000Z",
        }),
      ],
      { now: new Date("2026-06-28T12:00:00.000Z") },
    );

    expect(page.historyMonths).toBe(6);
    expect(page.hasOlderMeetings).toBe(true);
    expect(page.meetings.map((meeting) => meeting.title)).toEqual([
      "Recent founder call",
    ]);
  });

  it("loads older meetings when the history window expands", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        libraryMeeting({
          id: "11111111-1111-4111-8111-111111111111",
          title: "Recent founder call",
          platform: "google_meet",
          startedAt: "2026-06-27T12:00:00.000Z",
        }),
        libraryMeeting({
          id: "22222222-2222-4222-8222-222222222222",
          title: "Older board prep",
          platform: "zoom",
          startedAt: "2025-11-27T12:00:00.000Z",
        }),
      ],
      {
        historyMonths: 12,
        now: new Date("2026-06-28T12:00:00.000Z"),
      },
    );

    expect(page.historyMonths).toBe(12);
    expect(page.meetings.map((meeting) => meeting.title)).toEqual([
      "Recent founder call",
      "Older board prep",
    ]);
  });

  it("shows two months of related meetings by default without shrinking the library", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        libraryMeeting({
          id: "11111111-1111-4111-8111-111111111111",
          title: "Nascent follow up",
          platform: "google_meet",
          externalParticipantKeys: ["email:founder@nascent.xyz"],
          startedAt: "2026-06-27T12:00:00.000Z",
        }),
        libraryMeeting({
          id: "22222222-2222-4222-8222-222222222222",
          title: "Nascent monthly check in",
          platform: "google_meet",
          externalParticipantKeys: ["email:founder@nascent.xyz"],
          startedAt: "2026-05-27T12:00:00.000Z",
        }),
        libraryMeeting({
          id: "33333333-3333-4333-8333-333333333333",
          title: "Nascent old intro",
          platform: "google_meet",
          externalParticipantKeys: ["email:founder@nascent.xyz"],
          startedAt: "2026-03-27T12:00:00.000Z",
        }),
        libraryMeeting({
          id: "44444444-4444-4444-8444-444444444444",
          title: "Standalone quarterly review",
          platform: "zoom",
          startedAt: "2026-03-27T12:00:00.000Z",
        }),
      ],
      { now: new Date("2026-06-28T12:00:00.000Z") },
    );

    expect(page.historyMonths).toBe(6);
    expect(page.relatedHistoryMonths).toBe(2);
    expect(page.meetings.map((meeting) => meeting.title)).toEqual([
      "Nascent follow up",
      "Standalone quarterly review",
    ]);
    expect(page.meetings[0]).toMatchObject({
      title: "Nascent follow up",
      hasMoreRelatedMeetings: true,
      relatedMeetings: [
        expect.objectContaining({ title: "Nascent monthly check in" }),
      ],
    });
    expect(
      page.meetings[0]?.relatedMeetings?.map((meeting) => meeting.title),
    ).toEqual(["Nascent monthly check in"]);
    expect(page.meetings[0]?.olderRelatedMeetings?.map((meeting) => meeting.title)).toEqual(["Nascent old intro"]);
    expect(page.meetings[1]?.relatedMeetings).toEqual([]);
  });

  it("keeps older related meetings hidden until the related window expands", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");
    const meetings = [
      libraryMeeting({
        id: "11111111-1111-4111-8111-111111111111",
        title: "Nascent follow up",
        platform: "google_meet",
        externalParticipantKeys: ["email:founder@nascent.xyz"],
        startedAt: "2026-06-27T12:00:00.000Z",
      }),
      libraryMeeting({
        id: "22222222-2222-4222-8222-222222222222",
        title: "Nascent intro",
        platform: "google_meet",
        externalParticipantKeys: ["email:founder@nascent.xyz"],
        startedAt: "2025-11-27T12:00:00.000Z",
      }),
      libraryMeeting({
        id: "33333333-3333-4333-8333-333333333333",
        title: "Old unrelated call",
        platform: "zoom",
        startedAt: "2025-11-27T12:00:00.000Z",
      }),
    ];

    const page = buildMeetingLibraryPage(meetings, {
      now: new Date("2026-06-28T12:00:00.000Z"),
    });

    expect(page.meetings).toHaveLength(1);
    expect(page.meetings[0]).toMatchObject({
      title: "Nascent follow up",
      hasMoreRelatedMeetings: true,
      relatedMeetings: [],
    });

    const expandedPage = buildMeetingLibraryPage(meetings, {
      now: new Date("2026-06-28T12:00:00.000Z"),
      relatedHistoryMonths: 12,
    });

    expect(expandedPage.meetings).toHaveLength(1);
    expect(expandedPage.meetings[0]).toMatchObject({
      title: "Nascent follow up",
      relatedMeetings: [expect.objectContaining({ title: "Nascent intro" })],
    });
  });

  it("uses stable meeting titles when searching older related meetings", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");
    const meetings = [
      libraryMeeting({
        id: "11111111-1111-4111-8111-111111111111",
        title: "David <> YP",
        platform: "zoom",
        startedAt: "2026-06-27T12:00:00.000Z",
      }),
      libraryMeeting({
        id: "22222222-2222-4222-8222-222222222222",
        title: "David <> YP",
        platform: "zoom",
        startedAt: "2025-11-27T12:00:00.000Z",
      }),
    ];

    const page = buildMeetingLibraryPage(meetings, {
      now: new Date("2026-06-28T12:00:00.000Z"),
    });

    expect(page.meetings[0]).toMatchObject({
      title: "David <> YP",
      hasMoreRelatedMeetings: true,
      relatedMeetings: [],
    });

    const expandedPage = buildMeetingLibraryPage(meetings, {
      now: new Date("2026-06-28T12:00:00.000Z"),
      relatedHistoryMonths: 12,
    });

    expect(expandedPage.meetings[0]).toMatchObject({
      title: "David <> YP",
      relatedMeetings: [expect.objectContaining({ title: "David <> YP" })],
    });
  });

  it("retains started bot meetings when their status notification is missing", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");
    const page = buildMeetingLibraryPage([
      { ...libraryMeeting({ id: "late", title: "Hanwei", platform: "zoom", startedAt: "2026-06-28T10:00:00Z" }), status: "scheduled", hasRecallBot: true },
      { ...libraryMeeting({ id: "future", title: "Hanwei", platform: "zoom", startedAt: "2026-06-29T10:00:00Z" }), status: "scheduled", hasRecallBot: true },
    ], { now: new Date("2026-06-28T12:00:00Z") });
    expect(page.meetings.map(m => m.id)).toContain("late");
    expect(page.meetings.find(m => m.id === "future")?.relatedMeetings).toEqual([]);
  });

  it("folds duplicate meeting titles into one tree in smart order", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        {
          ...libraryMeeting({
            id: "11111111-1111-4111-8111-111111111111",
            title: "David <> YP",
            platform: "zoom",
            startedAt: "2026-06-27T10:00:00.000Z",
          }),
          status: "ready" as const,
        },
        {
          ...libraryMeeting({
            id: "22222222-2222-4222-8222-222222222222",
            title: "David <> YP",
            platform: "zoom",
            startedAt: "2026-06-29T15:00:00.000Z",
          }),
          hasRecallBot: true,
          status: "scheduled" as const,
        },
        libraryMeeting({
          id: "33333333-3333-4333-8333-333333333333",
          title: "Weekly working report",
          platform: "zoom",
          startedAt: "2026-06-28T10:00:00.000Z",
        }),
      ],
      {
        now: new Date("2026-06-28T12:00:00.000Z"),
        sort: "smart",
      },
    );

    expect(page.meetings.map((meeting) => meeting.title)).toEqual([
      "Weekly working report",
      "David <> YP",
    ]);
    expect(page.meetings[1]).toMatchObject({
      id: "22222222-2222-4222-8222-222222222222",
      status: "scheduled",
      relatedMeetings: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          title: "David <> YP",
          startedAt: "2026-06-27T10:00:00.000Z",
          status: "ready",
        },
      ],
    });
  });

  it("leads a group with its newest ready recording when a later invite was missed", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");
    const title = "IOSG Ventures IC Meeting";
    const now = new Date("2026-11-17T17:00:00.000Z");
    const meetings = [
      libraryMeeting({
        id: "missed-invite",
        title,
        platform: "zoom",
        startedAt: "2026-11-13T06:00:00.000Z",
        status: "missed",
      }),
      libraryMeeting({
        id: "different-meeting",
        title: "Portfolio review",
        platform: "zoom",
        startedAt: "2026-11-13T04:00:00.000Z",
      }),
      libraryMeeting({
        id: "latest-recording",
        title,
        platform: "zoom",
        startedAt: "2026-11-13T01:30:00.000Z",
      }),
      libraryMeeting({
        id: "previous-recording",
        title,
        platform: "zoom",
        startedAt: "2026-11-06T01:30:00.000Z",
      }),
    ];

    const page = buildMeetingLibraryPage(meetings, { now });

    expect(page.meetings.map((meeting) => meeting.id)).toEqual([
      "different-meeting",
      "latest-recording",
    ]);
    expect(page.meetings[1]).toMatchObject({
      status: "ready",
      relatedMeetings: [
        { id: "missed-invite", status: "missed" },
        { id: "previous-recording", status: "ready" },
      ],
    });
    expect(
      buildMeetingLibraryPage(meetings, { now, sort: "time_desc" }).meetings.map(
        (meeting) => meeting.id,
      ),
    ).toEqual([
      "missed-invite",
      "different-meeting",
      "latest-recording",
      "previous-recording",
    ]);

    const onlyOlderRecording = buildMeetingLibraryPage(
      meetings.filter((meeting) => meeting.id !== "latest-recording"),
      { now },
    );

    expect(onlyOlderRecording.meetings[0]).toMatchObject({
      id: "missed-invite",
      status: "missed",
      relatedMeetings: [{ id: "previous-recording", status: "ready" }],
    });
  });

  it("keeps introductions separate even when smart folding sees identical titles", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");
    const page = buildMeetingLibraryPage([
      libraryMeeting({ id: "a", title: "Partner catchup", platform: "zoom", startedAt: "2026-06-27T10:00:00.000Z", externalParticipantKeys: ["domain:alpha.test"] }),
      libraryMeeting({ id: "intro", title: "Partner catchup", platform: "zoom", startedAt: "2026-03-27T10:00:00.000Z", externalParticipantKeys: ["domain:alpha.test", "domain:beta.test"] }),
    ], { now: new Date("2026-06-28T12:00:00.000Z"), sort: "smart" });

    expect(page.meetings.map((meeting) => meeting.id)).toEqual(["a", "intro"]);
    expect(page.meetings.every((meeting) => meeting.relatedMeetings?.length === 0)).toBe(true);
  });

  it("keeps a ready transcript visible when a newer related scheduled meeting is capped", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        {
          ...libraryMeeting({
            id: "11111111-1111-4111-8111-111111111111",
            title: "Test",
            platform: "zoom",
            startedAt: "2026-07-01T01:00:00.000Z",
          }),
          hasRecallBot: true,
          status: "scheduled" as const,
        },
        {
          ...libraryMeeting({
            id: "22222222-2222-4222-8222-222222222222",
            title: "Bingx - IOSG Biweekly catch-up",
            platform: "zoom",
            startedAt: "2026-07-01T01:30:00.000Z",
          }),
          hasRecallBot: true,
          status: "scheduled" as const,
        },
        {
          ...libraryMeeting({
            id: "33333333-3333-4333-8333-333333333333",
            title: "Test",
            platform: "zoom",
            startedAt: "2026-07-01T01:30:00.000Z",
          }),
          hasRecallBot: true,
          status: "scheduled" as const,
        },
        {
          ...libraryMeeting({
            id: "44444444-4444-4444-8444-444444444444",
            title: "Internal Meeting - Investment Strategy",
            platform: "zoom",
            startedAt: "2026-07-21T02:00:00.000Z",
          }),
          hasRecallBot: true,
          status: "scheduled" as const,
        },
        {
          ...libraryMeeting({
            id: "55555555-5555-4555-8555-555555555555",
            title: "Internal Meeting - Investment Strategy",
            platform: "zoom",
            startedAt: "2026-06-30T02:00:00.000Z",
          }),
          status: "ready" as const,
          transcriptJobStatus: "completed" as const,
        },
      ],
      {
        now: new Date("2026-06-30T03:00:00.000Z"),
        sort: "smart",
      },
    );

    expect(page.meetings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "55555555-5555-4555-8555-555555555555",
          title: "Internal Meeting - Investment Strategy",
          status: "ready",
        }),
      ]),
    );
  });

  it("keeps duplicate meeting titles flat for explicit time sorting", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        libraryMeeting({
          id: "11111111-1111-4111-8111-111111111111",
          title: "David <> YP",
          platform: "zoom",
          startedAt: "2026-06-27T10:00:00.000Z",
        }),
        libraryMeeting({
          id: "22222222-2222-4222-8222-222222222222",
          title: "David <> YP",
          platform: "zoom",
          startedAt: "2026-06-28T10:00:00.000Z",
        }),
      ],
      {
        now: new Date("2026-06-28T12:00:00.000Z"),
        sort: "time_desc",
      },
    );

    expect(page.meetings).toHaveLength(2);
    expect(page.meetings[0]?.relatedMeetings).toEqual([]);
    expect(page.meetings[1]?.relatedMeetings).toEqual([]);
  });

  it("sorts visible library meetings by duration when requested", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        libraryMeeting({
          id: "11111111-1111-4111-8111-111111111111",
          title: "Short sync",
          platform: "zoom",
          startedAt: "2026-06-27T10:00:00.000Z",
          endedAt: "2026-06-27T10:20:00.000Z",
          durationMs: 10 * 60 * 1000,
        }),
        libraryMeeting({
          id: "22222222-2222-4222-8222-222222222222",
          title: "Deep diligence",
          platform: "google_meet",
          startedAt: "2026-06-27T09:00:00.000Z",
          endedAt: "2026-06-27T10:30:00.000Z",
          durationMs: 5 * 60 * 1000,
        }),
        libraryMeeting({
          id: "33333333-3333-4333-8333-333333333333",
          title: "Transcript only upload",
          platform: "upload",
          startedAt: "2026-06-27T11:00:00.000Z",
          durationMs: 120 * 60 * 1000,
        }),
      ],
      {
        now: new Date("2026-06-28T12:00:00.000Z"),
        sort: "duration_desc",
      },
    );

    expect(page.meetings.map((meeting) => meeting.title)).toEqual([
      "Transcript only upload",
      "Short sync",
      "Deep diligence",
    ]);
  });

  it("sorts visible library meetings by participant count when requested", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        libraryMeeting({
          id: "11111111-1111-4111-8111-111111111111",
          title: "Small sync",
          platform: "zoom",
          startedAt: "2026-06-27T12:00:00.000Z",
          participantCount: 2,
        }),
        libraryMeeting({
          id: "22222222-2222-4222-8222-222222222222",
          title: "Large review",
          platform: "google_meet",
          startedAt: "2026-06-27T11:00:00.000Z",
          participantCount: 8,
        }),
      ],
      {
        now: new Date("2026-06-28T12:00:00.000Z"),
        sort: "participants_desc",
      },
    );

    expect(page.meetings.map((meeting) => meeting.title)).toEqual([
      "Large review",
      "Small sync",
    ]);
  });

  it("filters visible library meetings by review status", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        libraryMeeting({
          id: "11111111-1111-4111-8111-111111111111",
          title: "Ready transcript",
          platform: "google_meet",
          startedAt: "2026-06-27T12:00:00.000Z",
        }),
        {
          ...libraryMeeting({
            id: "22222222-2222-4222-8222-222222222222",
            title: "Failed recording",
            platform: "zoom",
            startedAt: "2026-06-27T11:00:00.000Z",
          }),
          status: "failed" as const,
        },
      ],
      {
        now: new Date("2026-06-28T12:00:00.000Z"),
        status: "failed",
      },
    );

    expect(page.meetings.map((meeting) => meeting.title)).toEqual([
      "Failed recording",
    ]);
  });

  it("filters visible library meetings by missed bot joins", async () => {
    const { buildMeetingLibraryPage } = await import("@/lib/meeting-queries");

    const page = buildMeetingLibraryPage(
      [
        {
          ...libraryMeeting({
            id: "11111111-1111-4111-8111-111111111111",
            title: "Missed bot join",
            platform: "zoom",
            startedAt: "2026-06-27T12:00:00.000Z",
          }),
          status: "missed" as const,
        },
        libraryMeeting({
          id: "22222222-2222-4222-8222-222222222222",
          title: "Ready transcript",
          platform: "google_meet",
          startedAt: "2026-06-27T11:00:00.000Z",
        }),
      ],
      {
        now: new Date("2026-06-28T12:00:00.000Z"),
        status: "missed",
      },
    );

    expect(page.meetings.map((meeting) => meeting.title)).toEqual([
      "Missed bot join",
    ]);
  });
});

describe("getMeetingDashboardSummaryForWorkspace", () => {
  afterEach(() => {
    getWorkspace.mockReset();
    select.mockReset();
    databaseSql.mockReset();
    vi.resetModules();
  });

  it("builds dashboard counts for the effective user instead of the visible table", async () => {
    const meetingWhere = vi.fn().mockResolvedValue([
      {
        id: "11111111-1111-4111-8111-111111111111",
        title: "Founder intro",
        status: "scheduled",
        transcriptJobStatus: null,
        recallBotId: "bot_123",
        startedAt: new Date("2999-01-01T14:00:00.000Z"),
        createdAt: new Date("2026-06-27T10:00:00.000Z"),
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        title: "Uncovered partner sync",
        status: "scheduled",
        transcriptJobStatus: null,
        recallBotId: null,
        startedAt: new Date("2999-01-01T15:00:00.000Z"),
        createdAt: new Date("2026-06-27T10:00:00.000Z"),
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        title: "Ready transcript",
        status: "ready",
        transcriptJobStatus: null,
        recallBotId: "bot_456",
        startedAt: new Date("2026-06-27T10:00:00.000Z"),
        createdAt: new Date("2026-06-27T10:00:00.000Z"),
      },
      {
        id: "44444444-4444-4444-8444-444444444444",
        title: "Failed recording",
        status: "failed",
        transcriptJobStatus: null,
        recallBotId: "bot_789",
        startedAt: new Date("2026-06-27T09:00:00.000Z"),
        createdAt: new Date("2026-06-27T09:00:00.000Z"),
      },
      {
        id: "55555555-5555-4555-8555-555555555555",
        title: "Cancelled partner sync",
        status: "cancelled",
        transcriptJobStatus: null,
        recallBotId: null,
        startedAt: new Date("2026-06-27T08:00:00.000Z"),
        createdAt: new Date("2026-06-27T08:00:00.000Z"),
      },
    ]);
    databaseSql.mockResolvedValue([]);

    select.mockReturnValueOnce({
      from: () => ({
        where: meetingWhere,
      }),
    });
    const { getMeetingDashboardSummaryForWorkspace } =
      await import("@/lib/meeting-queries");

    await expect(
      getMeetingDashboardSummaryForWorkspace({
        teamId: "22222222-2222-4222-8222-222222222222",
        userId: "11111111-1111-4111-8111-111111111111",
        domain: "example.com",
      }),
    ).resolves.toMatchObject({
      upcomingBotJoins: 1,
      readyTranscripts: 1,
      failedMeetings: 1,
      scheduledWithoutBot: 1,
      needsAttention: 2,
      nextBotJoin: {
        title: "Founder intro",
        startedAt: "2999-01-01T14:00:00.000Z",
      },
    });

    expectScopesDashboardToUser(
      meetingWhere.mock.calls[0][0],
      "11111111-1111-4111-8111-111111111111",
    );
    // Segment totals come from one security-definer call. Aggregating the
    // segments here runs their row policies and speaker_name() per segment.
    expect(select).toHaveBeenCalledTimes(1);
    expect(databaseSql).toHaveBeenCalledTimes(1);
    const [strings, ...params] = databaseSql.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const statsSql = strings.join("$").replace(/\s+/g, " ");

    expect(statsSql).toContain(
      "from app_private.dashboard_meeting_segment_stats( $::uuid, $::uuid, $::timestamptz, $::timestamptz, $::text[] )",
    );
    expect(statsSql).not.toContain("app_private.speaker_name");
    expect(statsSql).not.toContain("transcript_segments");
    expect(params[0]).toBe("22222222-2222-4222-8222-222222222222");
    expect(params[1]).toBe("11111111-1111-4111-8111-111111111111");
    expect(params[3]).toEqual(expect.any(String));
    expect(
      new Date(params[3] as string).getTime() -
        new Date(params[2] as string).getTime(),
    ).toBe(14 * 24 * 60 * 60 * 1000);
    expect(params[4]).toEqual([]);
  });

  it("builds user stats from transcript segments", async () => {
    select
      .mockReturnValueOnce({
        from: () => ({
          where: vi.fn().mockResolvedValue([
            {
              id: "11111111-1111-4111-8111-111111111111",
              title: "Current founder call",
              status: "ready",
              transcriptJobStatus: null,
              recallBotId: null,
              startedAt: new Date("2026-06-27T10:00:00.000Z"),
              createdAt: new Date("2026-06-27T10:00:00.000Z"),
            },
            {
              id: "22222222-2222-4222-8222-222222222222",
              title: "Previous review",
              status: "ready",
              transcriptJobStatus: null,
              recallBotId: null,
              startedAt: new Date("2026-06-18T10:00:00.000Z"),
              createdAt: new Date("2026-06-18T10:00:00.000Z"),
            },
          ]),
        }),
      });
    databaseSql.mockResolvedValue([
      {
        meeting_id: "11111111-1111-4111-8111-111111111111",
        total_duration_ms: 30000,
        user_duration_ms: 10000,
        user_texts: ["one two three four"],
        max_end_ms: 30000,
        hard_emotion_score: 20000,
        chill_emotion_score: 10000,
        neutral_emotion_score: 0,
      },
      {
        meeting_id: "22222222-2222-4222-8222-222222222222",
        total_duration_ms: 8000,
        user_duration_ms: 8000,
        user_texts: ["one two"],
        max_end_ms: 8000,
        hard_emotion_score: 0,
        chill_emotion_score: 0,
        neutral_emotion_score: 8000,
      },
    ]);
    const { getMeetingDashboardSummaryForWorkspace } =
      await import("@/lib/meeting-queries");

    await expect(
      getMeetingDashboardSummaryForWorkspace(
        {
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "11111111-1111-4111-8111-111111111111",
          domain: "example.com",
        },
        {
          now: new Date("2026-06-28T12:00:00.000Z"),
          userEmail: "test@iosg.vc",
          userName: "Test",
        },
      ),
    ).resolves.toMatchObject({
      userStats: {
        thisWeekMeetings: 1,
        lastWeekMeetings: 1,
        meetingChangePercent: 0,
        meetingHours: 0,
        spokenWords: 4,
        talkSharePercent: 33,
        dominantEmotion: "hard",
      },
    });

    const params = databaseSql.mock.calls[0]?.slice(1);

    expect(params).toEqual([
      "22222222-2222-4222-8222-222222222222",
      "11111111-1111-4111-8111-111111111111",
      "2026-06-14T12:00:00.000Z",
      "2026-06-28T12:00:00.000Z",
      expect.arrayContaining(["test", "test@iosg.vc"]),
    ]);
  });
});

function meetingRow(overrides: {
  id: string;
  title: string;
  platform?: "google_meet" | "in_person";
  status:
    | "scheduled"
    | "recording"
    | "processing"
    | "ready"
    | "failed"
    | "missed";
  recallBotId?: string | null;
  startedAt: string;
}) {
  return {
    id: overrides.id,
    teamId: "team_123",
    title: overrides.title,
    platform: overrides.platform ?? "google_meet",
    status: overrides.status,
    transcriptJobStatus: null,
    recallBotId: overrides.recallBotId ?? null,
    startedAt: new Date(overrides.startedAt),
    createdAt: new Date(overrides.startedAt),
    calendarAttendeeEmails: null,
  };
}

function libraryMeeting(overrides: {
  id: string;
  title: string;
  platform:
    | "google_meet"
    | "in_person"
    | "microsoft_teams"
    | "zoom"
    | "upload";
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  externalParticipantKeys?: string[];
  participantCount?: number;
  primaryEntity?: string;
  status?:
    | "scheduled"
    | "recording"
    | "processing"
    | "ready"
    | "failed"
    | "missed"
    | "cancelled";
}) {
  return {
    id: overrides.id,
    title: overrides.title,
    platform: overrides.platform,
    status: overrides.status ?? "ready",
    transcriptJobStatus: null,
    hasRecallBot: false,
    startedAt: overrides.startedAt,
    endedAt: overrides.endedAt ?? null,
    durationMs: overrides.durationMs,
    externalParticipantKeys: overrides.externalParticipantKeys ?? [],
    participantCount: overrides.participantCount,
    primaryEntity: overrides.primaryEntity ?? null,
    accessScope: "workspace" as const,
    relatedMeetings: [],
  };
}
