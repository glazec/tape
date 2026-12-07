vi.mock("@/lib/meeting-composition", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/meeting-composition")>(),
  listReadableMeetingSources: vi.fn(async () => []),
}));
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";

const { attachSpeakerIdentities, createReadUrl, getCurrentUser, getWorkspace, select } = vi.hoisted(
  () => ({
    attachSpeakerIdentities: vi.fn(async (_id: string, segments: unknown[]) => segments),
    createReadUrl: vi.fn(),
    getCurrentUser: vi.fn(),
    getWorkspace: vi.fn(),
    select: vi.fn(),
  }),
);

vi.mock("@/lib/speaker-identity", () => ({ attachSpeakerIdentities }));

vi.mock("@/lib/auth", () => ({
  getCurrentUser,
}));

vi.mock("@/lib/r2", () => ({
  createReadUrl,
}));

vi.mock("@/lib/workspace", () => ({
  getOrCreateWorkspaceForSessionUser: getWorkspace,
}));

vi.mock("@/db/client", () => ({
  db: {
    select,
  },
}));

const dialect = new PgDialect();

function toQuery(condition: SQL) {
  return dialect.sqlToQuery(condition);
}

async function getMeetingExport(
  url = "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/export",
) {
  const { GET } = await import("@/app/api/meetings/[meetingId]/export/route");

  return GET(new Request(url), {
    params: Promise.resolve({
      meetingId: "11111111-1111-4111-8111-111111111111",
    }),
  });
}

describe("GET /api/meetings/[meetingId]/export", () => {
  afterEach(() => {
    attachSpeakerIdentities.mockClear();
    createReadUrl.mockReset();
    getCurrentUser.mockReset();
    getWorkspace.mockReset();
    select.mockReset();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("returns 401 when the request is unauthenticated", async () => {
    getCurrentUser.mockResolvedValue(null);

    const response = await getMeetingExport();

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" });
    expect(select).not.toHaveBeenCalled();
  });

  it("exports transcript text for an authenticated workspace meeting", async () => {
    const segmentWhere = vi.fn((condition: SQL) => {
      void condition;

      return {
        orderBy: vi.fn().mockResolvedValue([
          {
            speaker: "Speaker 1",
            startMs: 20000,
            endMs: 23000,
            text: "We should ship this update now.",
            emotionLabel: "hard",
          },
          {
            speaker: null,
            startMs: 80500,
            endMs: null,
            text: "Second line.",
            emotionLabel: null,
          },
        ]),
      };
    });

    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });

    select
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: "11111111-1111-4111-8111-111111111111",
                title: "Nascent Sync",
              },
            ]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: segmentWhere,
        }),
      });

    const response = await getMeetingExport();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(response.headers.get("content-disposition")).toContain(
      "Nascent Sync transcript.txt",
    );
    const body = await response.text();

    expect(body).toContain("Raw Transcript");
    expect(body).toContain(
      "[0:20] Speaker 1 | emotion: Hard | wpm: 120: We should ship this update now.",
    );
    expect(body).toContain(
      "[1:20] Unknown speaker | emotion: unknown | wpm: unknown: Second line.",
    );
    expect(select).toHaveBeenCalledTimes(2);
    const segmentQuery = toQuery(segmentWhere.mock.calls[0][0]);
    expect(segmentQuery.sql).toContain('"transcript_segments"."job_id"');
    expect(segmentQuery.sql).toContain("from transcript_jobs");
    expect(segmentQuery.sql).toContain("current_jobs.status = 'completed'");
  });

  it("exports preferred names for every authorized source part without identity metadata", async () => {
    const primaryId = "11111111-1111-4111-8111-111111111111";
    const sourceId = "22222222-2222-4222-8222-222222222222";
    const workspace = { teamId: "team", userId: "viewer" };
    const { listReadableMeetingSources } = await import("@/lib/meeting-composition");
    vi.mocked(listReadableMeetingSources).mockResolvedValueOnce([{ id: sourceId, title: "Source", startedAt: new Date("2026-11-02"), createdAt: new Date("2026-11-02") }] as Awaited<ReturnType<typeof listReadableMeetingSources>>);
    getCurrentUser.mockResolvedValue({ id: "viewer", email: "viewer@example.test" });
    getWorkspace.mockResolvedValue(workspace);
    const segment = { id: "s1", meetingSpeakerId: "g1", speaker: "Speaker 1", startMs: 0, endMs: 1000, text: "Original evidence.", emotionLabel: null };
    select.mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => [{ id: primaryId, title: "Primary", startedAt: new Date("2026-11-01"), createdAt: new Date("2026-11-01") }] }) }) });
    for (let index = 0; index < 2; index++) select.mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: async () => [segment] }) }) });
    attachSpeakerIdentities.mockResolvedValueOnce([{ ...segment, speaker: "Alice Q", participantEmail: "private@example.test" }]);
    attachSpeakerIdentities.mockResolvedValueOnce([{ ...segment, speaker: "Maya", participantEmail: "private@example.test" }]);
    const response = await getMeetingExport();
    const body = await response.text();
    expect(body).toContain("Alice Q | emotion:");
    expect(body).toContain("Maya | emotion:");
    expect(body).toContain("Original evidence.");
    expect(body).not.toContain("Speaker 1");
    expect(body).not.toContain("private@example.test");
    expect(attachSpeakerIdentities).toHaveBeenNthCalledWith(1, primaryId, [segment], { workspace });
    expect(attachSpeakerIdentities).toHaveBeenNthCalledWith(2, sourceId, [segment], { workspace });
  });

  it("keeps text export raw when a language query is present", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });

    select
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: "11111111-1111-4111-8111-111111111111",
                title: "Nascent Sync",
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
                speaker: "Speaker 1",
                startMs: 20000,
                endMs: 23000,
                text: "First line.",
                translatedText: "第一句。",
                emotionLabel: "neutral",
              },
              {
                speaker: null,
                startMs: 80500,
                endMs: null,
                text: "Second line.",
                translatedText: null,
                emotionLabel: null,
              },
            ]),
          }),
        }),
      });

    const response = await getMeetingExport(
      "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/export?format=text&language=zh",
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain(
      "Nascent Sync transcript.txt",
    );
    const body = await response.text();

    expect(body).toContain("Raw Transcript");
    expect(body).toContain(
      "[0:20] Speaker 1 | emotion: Neutral | wpm: 40: First line.",
    );
    expect(body).not.toContain("Chinese Transcript");
    expect(body).not.toContain("第一句。");
  });

  it("uses the next segment timestamp for wpm when segment end time is missing", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });

    select
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: "11111111-1111-4111-8111-111111111111",
                title: "Nascent Sync",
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
                speaker: "Speaker 1",
                startMs: 20000,
                endMs: null,
                text: "Follow up now.",
                translatedText: null,
                emotionLabel: "neutral",
              },
              {
                speaker: "Speaker 2",
                startMs: 26000,
                endMs: null,
                text: "Done.",
                translatedText: null,
                emotionLabel: "chill",
              },
            ]),
          }),
        }),
      });

    const response = await getMeetingExport();

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain(
      "[0:20] Speaker 1 | emotion: Neutral | wpm: 30: Follow up now.",
    );
  });

  it("uses explicit share access for shared only text exports", async () => {
    const where = vi.fn((condition: SQL) => {
      void condition;

      return {
        limit: vi.fn().mockResolvedValue([]),
      };
    });

    getCurrentUser.mockResolvedValue({
      id: "auth_user_123",
      email: "reader@partner.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({
      teamId: "guest_team_123",
      userId: "user_123",
      domain: "partner.com",
      canCreateMeetings: false,
    });
    select.mockReturnValueOnce({
      from: () => ({
        where,
      }),
    });

    const response = await getMeetingExport();

    expect(response.status).toBe(404);
    const query = toQuery(where.mock.calls[0][0]);
    expect(query.sql).not.toContain('"meetings"."team_id" =');
    expect(query.sql).toContain('"meeting_access"');
    expect(query.params).toEqual([
      "11111111-1111-4111-8111-111111111111",
      "user_123",
      "user_123",
      "admin",
      "owner",
      "user_123",
    ]);
  });

  it("exports meeting images as a zip archive", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });

    select
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: "11111111-1111-4111-8111-111111111111",
                title: "Nascent Sync",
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
                id: "asset_1",
                mimeType: "image/png",
                objectKey: "teams/team_123/img-1.png",
                timestampMs: 65000,
              },
              {
                id: "asset_2",
                mimeType: "image/jpeg",
                objectKey: "teams/team_123/img-2.jpg",
                timestampMs: null,
              },
            ]),
          }),
        }),
      });
    createReadUrl.mockResolvedValue("https://r2.example.com/signed");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation(
          async () => new Response(new Uint8Array([137, 80, 78, 71])),
        ),
    );

    const response = await getMeetingExport(
      "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/export?format=images",
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    expect(response.headers.get("content-disposition")).toContain(
      "Nascent Sync images.zip",
    );
    const body = new Uint8Array(await response.arrayBuffer());

    expect(Array.from(body.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const bodyText = new TextDecoder().decode(body);

    expect(bodyText).toContain("image-01-1m05s.png");
    expect(bodyText).toContain("image-02.jpg");
    expect(createReadUrl).toHaveBeenCalledTimes(2);
  });

  it("returns 404 when an images export has no captured images", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });

    select
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: "11111111-1111-4111-8111-111111111111",
                title: "Nascent Sync",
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

    const response = await getMeetingExport(
      "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/export?format=images",
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: "Meeting has no images",
    });
  });

  it("names image entries with sequence, timestamp, and extension", async () => {
    const { buildImageEntryName } = await import("@/lib/meeting-image-export");

    expect(buildImageEntryName(0, 65000, "image/png")).toBe(
      "image-01-1m05s.png",
    );
    expect(buildImageEntryName(11, null, "image/jpeg")).toBe("image-12.jpg");
    expect(buildImageEntryName(2, 0, "application/octet-stream")).toBe(
      "image-03-0m00s.bin",
    );
  });

  it("rejects the legacy in-memory multipart archive format", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });

    const response = await getMeetingExport(
      "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/export?format=audio-parts",
    );

    expect(response.status).toBe(400);
    expect(select).not.toHaveBeenCalled();
  });

  it("redirects MP3 exports to the authenticated meeting audio route", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });

    const response = await getMeetingExport(
      "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/export?format=mp3",
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?download=1",
    );
    expect(select).not.toHaveBeenCalled();
  });
});
