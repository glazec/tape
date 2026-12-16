import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  generateAudioWaveform,
  createReadUrl,
  findRecallRecordingMediaUrl,
  getCurrentUser,
  getWorkspace,
  limit,
  retrieveRecallBot,
  retrieveRecallRecording,
  where,
} = vi.hoisted(() => ({
  generateAudioWaveform: vi.fn(),
  createReadUrl: vi.fn(),
  findRecallRecordingMediaUrl: vi.fn(),
  getCurrentUser: vi.fn(),
  getWorkspace: vi.fn(),
  limit: vi.fn(),
  retrieveRecallBot: vi.fn(),
  retrieveRecallRecording: vi.fn(),
  where: vi.fn(),
}));

where.mockImplementation(() => ({
  orderBy: () => ({
    limit,
  }),
}));

const dialect = new PgDialect();

function toQuery(condition: SQL) {
  return dialect.sqlToQuery(condition);
}

vi.mock("@/lib/audio-waveform-server", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/audio-waveform-server")>(),
  generateAudioWaveform,
}));

vi.mock("@/lib/auth", () => ({
  getCurrentUser,
}));

vi.mock("@/lib/workspace", () => ({
  getOrCreateWorkspaceForSessionUser: getWorkspace,
}));

vi.mock("@/lib/r2", () => ({
  createReadUrl,
}));

vi.mock("@/lib/vendors/recall", () => ({
  findRecallRecordingMediaUrl,
  retrieveRecallBot,
  retrieveRecallRecording,
}));

const { execute, recordingMp3 } = vi.hoisted(() => ({ execute: vi.fn(), recordingMp3: vi.fn() }));
vi.mock("@/lib/media-conversion", () => ({ recordingMp3 }));
vi.mock("@/db/client", () => ({
  db: {
    execute,
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          leftJoin: () => ({
            where,
          }),
        }),
        leftJoin: () => ({
          where,
        }),
      }),
    }),
  },
}));

async function getMeetingAudio(
  url = "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio",
  headers?: HeadersInit,
  signal?: AbortSignal,
) {
  const { GET } = await import("@/app/api/meetings/[meetingId]/audio/route");

  return GET(new Request(url, { headers, signal }), {
    params: Promise.resolve({
      meetingId: "11111111-1111-4111-8111-111111111111",
    }),
  });
}

describe("GET /api/meetings/[meetingId]/audio", () => {
  afterEach(() => {
    execute.mockReset();
    recordingMp3.mockReset();
    generateAudioWaveform.mockReset();
    createReadUrl.mockReset();
    findRecallRecordingMediaUrl.mockReset();
    getCurrentUser.mockReset();
    getWorkspace.mockReset();
    limit.mockReset();
    retrieveRecallBot.mockReset();
    retrieveRecallRecording.mockReset();
    where.mockReset();
    where.mockImplementation(() => ({
      orderBy: () => ({
        limit,
      }),
    }));
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("returns 401 when the request is unauthenticated", async () => {
    getCurrentUser.mockResolvedValue(null);

    const response = await getMeetingAudio();

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" });
    expect(createReadUrl).not.toHaveBeenCalled();
  });

  it("requires authentication before generating waveform data", async () => {
    getCurrentUser.mockResolvedValue(null);
    const response = await getMeetingAudio("https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?waveform=1");
    expect(response.status).toBe(401);
    expect(generateAudioWaveform).not.toHaveBeenCalled();
  });

  it("does not generate a waveform for an inaccessible meeting", async () => {
    getCurrentUser.mockResolvedValue({ id: "user_123", email: "user@example.com" });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([]);
    const response = await getMeetingAudio("https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?waveform=1");
    expect(response.status).toBe(404);
    expect(generateAudioWaveform).not.toHaveBeenCalled();
  });

  it("returns private audio peaks for the authorized current asset", async () => {
    getCurrentUser.mockResolvedValue({ id: "user_123", email: "user@example.com" });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([{ objectKey: "replacement.mp3" }]);
    createReadUrl.mockResolvedValue("https://r2.example.com/replacement.mp3");
    generateAudioWaveform.mockResolvedValue([0, 0.1, 0.8]);
    const response = await getMeetingAudio("https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?waveform=1");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ peaks: [0, 0.1, 0.8] });
    expect(generateAudioWaveform).toHaveBeenCalledWith("https://r2.example.com/replacement.mp3", "object:replacement.mp3");
  });

  it("returns a recoverable response when waveform generation fails", async () => {
    getCurrentUser.mockResolvedValue({ id: "user_123", email: "user@example.com" });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([{ objectKey: "audio.mp3" }]);
    createReadUrl.mockResolvedValue("https://r2.example.com/audio.mp3");
    generateAudioWaveform.mockRejectedValue(new Error("decoder failure with private URL"));
    const response = await getMeetingAudio("https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?waveform=1");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Audio waveform unavailable" });
  });

  it("lets the viewer fall back when the recording is too large for a waveform", async () => {
    const { WaveformSourceTooLargeError } = await import("@/lib/audio-waveform-server");
    getCurrentUser.mockResolvedValue({ id: "user_123", email: "user@example.com" });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([{ objectKey: "audio.mp3" }]);
    createReadUrl.mockResolvedValue("https://r2.example.com/audio.mp3");
    generateAudioWaveform.mockRejectedValue(new WaveformSourceTooLargeError());

    const response = await getMeetingAudio("https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?waveform=1");

    expect(response.status).toBe(422);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("redirects authenticated workspace users to a signed audio URL", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([
      { objectKey: "users/user_123/uploads/audio.mp3" },
    ]);
    createReadUrl.mockResolvedValue("https://r2.example.com/audio.mp3");

    const response = await getMeetingAudio();

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://r2.example.com/audio.mp3",
    );
    expect(createReadUrl).toHaveBeenCalledWith({
      key: "users/user_123/uploads/audio.mp3",
    });
    expect(retrieveRecallBot).not.toHaveBeenCalled();
  });

  it("ranks the replacement transcript generation ahead of older synthesized audio", async () => {
    const orderBy = vi.fn(() => ({ limit }));
    where.mockImplementation(() => ({ orderBy }));
    getCurrentUser.mockResolvedValue({ id: "user_123", email: "user@example.com" });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([{ objectKey: "replacement.mp3" }]);
    createReadUrl.mockResolvedValue("https://r2.example.com/replacement.mp3");
    await getMeetingAudio();
    const ordering = orderBy.mock.calls[0] as unknown as SQL[];
    const first = toQuery(ordering[0]).sql;
    expect(first).toContain("latest_replace");
    expect(first).toContain("audio_job.media_asset_id");
    expect(first).toContain("audio_job.recording_id");
    expect(first).toMatch(/desc$/);
    expect(toQuery(ordering[1]).sql).toContain("synthesized_audio");
  });

  it("prefers synthesized local recorder audio over raw audio assets", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([
      {
        objectKey: "teams/team_123/meetings/meeting_123/assets/synthesized.wav",
      },
    ]);
    createReadUrl.mockResolvedValue("https://r2.example.com/synthesized.wav");

    const response = await getMeetingAudio();

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://r2.example.com/synthesized.wav",
    );
    expect(createReadUrl).toHaveBeenCalledWith({
      key: "teams/team_123/meetings/meeting_123/assets/synthesized.wav",
    });
  });

  it("uses explicit share access for shared only users", async () => {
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
    limit.mockResolvedValue([]);

    const response = await getMeetingAudio();

    expect(response.status).toBe(404);
    const query = toQuery(where.mock.calls[0][0] as SQL);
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

  it("proxies authenticated R2 audio when waveform decoding requests same-origin media", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([
      { objectKey: "users/user_123/uploads/audio.mp3" },
    ]);
    createReadUrl.mockResolvedValue("https://r2.example.com/audio.mp3");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("fake mp3", {
        headers: { "content-type": "audio/mpeg" },
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await getMeetingAudio(
      "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?proxy=1",
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(response.headers.get("location")).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith("https://r2.example.com/audio.mp3", expect.objectContaining({ cache: "no-store" }));
    await expect(response.text()).resolves.toBe("fake mp3");
  });

  it.each(["r2", "recall"])("preserves seek ranges and refreshes %s URLs for each request", async (source) => {
    getCurrentUser.mockResolvedValue({ id: "user_123", email: "user@example.com" });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([source === "r2"
      ? { objectKey: "audio.mp3" }
      : { recallRecordingId: "recording_123" }]);
    retrieveRecallRecording.mockResolvedValue({ id: "recording_123" });
    const resolveUrl = source === "r2" ? createReadUrl : findRecallRecordingMediaUrl;
    resolveUrl.mockReturnValueOnce("https://media.example.com/first")
      .mockReturnValueOnce("https://media.example.com/refreshed");
    const fetchMock = vi.fn().mockImplementation(() => new Response("part", {
      status: 206,
      headers: {
        "content-type": "audio/mpeg",
        "accept-ranges": "bytes",
        "content-range": "bytes 100-103/10000",
        "content-length": "4",
        "etag": '"recording-v1"',
      },
    }));
    vi.stubGlobal("fetch", fetchMock);
    for (const url of ["first", "refreshed"]) {
      const response = await getMeetingAudio(
        "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?proxy=1",
        { Range: "bytes=100-103", "If-Range": '"recording-v1"' },
      );
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe("bytes 100-103/10000");
      expect(response.headers.get("accept-ranges")).toBe("bytes");
      expect(response.headers.get("content-length")).toBe("4");
      expect(response.headers.get("etag")).toBe('"recording-v1"');
      expect(fetchMock).toHaveBeenLastCalledWith(`https://media.example.com/${url}`, expect.objectContaining({
        headers: expect.any(Headers),
      }));
      const forwarded = fetchMock.mock.calls.at(-1)?.[1].headers as Headers;
      expect(forwarded.get("range")).toBe("bytes=100-103");
      expect(forwarded.get("if-range")).toBe('"recording-v1"');
      await expect(response.text()).resolves.toBe("part");
    }
  });

  it("treats a client disconnect during the upstream fetch as a canceled request", async () => {
    getCurrentUser.mockResolvedValue({ id: "user_123", email: "user@example.com" });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([{ objectKey: "audio.mp3" }]);
    createReadUrl.mockResolvedValue("https://r2.example.com/audio.mp3");
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async (_url: string, options: RequestInit) => {
      controller.abort();
      options.signal?.throwIfAborted();
    }));

    const response = await getMeetingAudio(
      "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?proxy=1",
      { Range: "bytes=0-1" },
      controller.signal,
    );

    expect(response.status).toBe(499);
  });

  it("preserves unsatisfiable range responses", async () => {
    getCurrentUser.mockResolvedValue({ id: "user_123", email: "user@example.com" });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([{ objectKey: "audio.mp3" }]);
    createReadUrl.mockResolvedValue("https://media.example.com/audio.mp3");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, {
      status: 416, headers: { "content-range": "bytes */10000" },
    })));
    const response = await getMeetingAudio(
      "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?proxy=1",
      { Range: "bytes=20000-" },
    );
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */10000");
  });

  it("streams authenticated R2 audio as an attachment when download is requested", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([
      {
        objectKey: "users/user_123/uploads/audio.mp3",
        title: "Nascent Sync",
      },
    ]);
    createReadUrl.mockResolvedValue("https://r2.example.com/audio.mp3");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("fake mp3", {
        headers: { "content-type": "audio/mpeg" },
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await getMeetingAudio(
      "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?download=1",
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="Nascent Sync audio.mp3"',
    );
    expect(response.headers.get("location")).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith("https://r2.example.com/audio.mp3", expect.objectContaining({ cache: "no-store" }));
    await expect(response.text()).resolves.toBe("fake mp3");
  });

  it("serves a verified recording part without contacting Recall", async () => {
    const id = "33333333-3333-4333-8333-333333333333";
    const key = `recall/${id}/video_mixed`;
    getCurrentUser.mockResolvedValue({ id: "user_123", email: "user@example.com" });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([{ recallBotId: "bot", recallRecordingId: id }]);
    execute.mockResolvedValueOnce({ rows: [{ object_key: key }] });
    createReadUrl.mockResolvedValue("https://bucket.example.com/video");

    const response = await getMeetingAudio();

    expect(response.headers.get("location")).toBe("https://bucket.example.com/video");
    expect(createReadUrl).toHaveBeenCalledWith({ key });
    expect(toQuery(execute.mock.calls[0][0]).params).toContain("11111111-1111-4111-8111-111111111111");
    expect(retrieveRecallBot).not.toHaveBeenCalled();
    expect(retrieveRecallRecording).not.toHaveBeenCalled();
  });

  it("exports MP3 audio from archived video", async () => {
    const id = "33333333-3333-4333-8333-333333333333";
    getCurrentUser.mockResolvedValue({ id: "user_123", email: "user@example.com" });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([{ recallRecordingId: id, title: "Meeting" }]);
    execute.mockResolvedValueOnce({ rows: [{ object_key: `recall/${id}/video_mixed` }] });
    createReadUrl.mockResolvedValue("https://bucket.example.com/video");
    recordingMp3.mockResolvedValue(new TextEncoder().encode("mp3"));
    const response = await getMeetingAudio("https://app.example.com/audio?download=1");
    expect(recordingMp3).toHaveBeenCalledWith("https://bucket.example.com/video");
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    await expect(response.text()).resolves.toBe("mp3");
  });

  it("redirects Recall recordings to the vendor audio URL when no R2 asset exists", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([
      {
        objectKey: null,
        recallBotId: "bot_123",
        recallRecordingId: "recording_123",
      },
    ]);
    retrieveRecallBot.mockResolvedValue({ recordings: [] });
    findRecallRecordingMediaUrl.mockReturnValue(
      "https://recall.example.com/audio.mp3",
    );

    const response = await getMeetingAudio();

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://recall.example.com/audio.mp3",
    );
    expect(createReadUrl).not.toHaveBeenCalled();
    expect(retrieveRecallBot).toHaveBeenCalledWith("bot_123");
    expect(findRecallRecordingMediaUrl).toHaveBeenCalledWith(
      { recordings: [] },
      "recording_123",
    );
    expect(retrieveRecallRecording).not.toHaveBeenCalled();
  });

  it("plays the selected recording part instead of the meeting's latest recording", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([
      {
        objectKey: null,
        recallBotId: "bot_part_1",
        recallRecordingId: "recording_part_1",
      },
    ]);
    retrieveRecallBot.mockResolvedValue({ recordings: [] });
    findRecallRecordingMediaUrl.mockReturnValue(
      "https://recall.example.com/part-1.mp3",
    );

    const response = await getMeetingAudio(
      "https://app.example.com/api/meetings/11111111-1111-4111-8111-111111111111/audio?recording=44444444-4444-4444-8444-444444444444",
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://recall.example.com/part-1.mp3",
    );
    expect(retrieveRecallBot).toHaveBeenCalledWith("bot_part_1");
    expect(findRecallRecordingMediaUrl).toHaveBeenCalledWith(
      { recordings: [] },
      "recording_part_1",
    );
  });

  it("redirects manual Recall recordings that do not have a bot", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([
      {
        objectKey: null,
        recallBotId: null,
        recallRecordingId: "recording_123",
      },
    ]);
    retrieveRecallRecording.mockResolvedValue({
      id: "recording_123",
      media_shortcuts: {},
    });
    findRecallRecordingMediaUrl.mockReturnValue(
      "https://recall.example.com/manual-recording.mp4",
    );

    const response = await getMeetingAudio();

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://recall.example.com/manual-recording.mp4",
    );
    expect(retrieveRecallBot).not.toHaveBeenCalled();
    expect(retrieveRecallRecording).toHaveBeenCalledWith("recording_123");
    expect(findRecallRecordingMediaUrl).toHaveBeenCalledWith(
      { id: "recording_123", media_shortcuts: {} },
      "recording_123",
    );
  });

  it("falls back to the recording when a linked Recall bot is unavailable", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([
      {
        objectKey: null,
        recallBotId: "deleted_bot",
        recallRecordingId: "recording_123",
      },
    ]);
    retrieveRecallBot.mockRejectedValue(new Error("Recall bot not found"));
    retrieveRecallRecording.mockResolvedValue({ id: "recording_123" });
    findRecallRecordingMediaUrl.mockReturnValue(
      "https://recall.example.com/recovered-recording.mp4",
    );

    const response = await getMeetingAudio();

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://recall.example.com/recovered-recording.mp4",
    );
    expect(retrieveRecallBot).toHaveBeenCalledWith("deleted_bot");
    expect(retrieveRecallRecording).toHaveBeenCalledWith("recording_123");
  });

  it("falls back to the recording when the bot response omits its media", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([
      {
        objectKey: null,
        recallBotId: "bot_123",
        recallRecordingId: "recording_123",
      },
    ]);
    retrieveRecallBot.mockResolvedValue({ recordings: [] });
    retrieveRecallRecording.mockResolvedValue({ id: "recording_123" });
    findRecallRecordingMediaUrl
      .mockReturnValueOnce(null)
      .mockReturnValueOnce("https://recall.example.com/direct-recording.mp4");

    const response = await getMeetingAudio();

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://recall.example.com/direct-recording.mp4",
    );
    expect(retrieveRecallBot).toHaveBeenCalledWith("bot_123");
    expect(retrieveRecallRecording).toHaveBeenCalledWith("recording_123");
  });

  it("returns 404 when a Recall recording has no playable media URL", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    getWorkspace.mockResolvedValue({ teamId: "team_123" });
    limit.mockResolvedValue([
      {
        objectKey: null,
        recallBotId: "bot_123",
        recallRecordingId: "recording_123",
      },
    ]);
    retrieveRecallBot.mockResolvedValue({ recordings: [] });
    findRecallRecordingMediaUrl.mockReturnValue(null);

    const response = await getMeetingAudio();

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: "Audio not found",
    });
  });
});
