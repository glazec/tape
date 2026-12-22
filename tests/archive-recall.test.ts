import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { archiveRecording, recordingFiles } from "@/lib/archive-recall";

const { execute, retrieve, send } = vi.hoisted(() => ({
  execute: vi.fn(), retrieve: vi.fn(), send: vi.fn(),
}));
vi.mock("@/db/client", () => ({ db: { execute } }));
vi.mock("@/lib/vendors/recall", () => ({ retrieveRecallRecording: retrieve }));
vi.mock("@/lib/r2", () => ({
  createR2Client: () => ({ send, destroy: vi.fn() }),
  parseR2Env: () => ({ R2_BUCKET: "tape" }),
}));

const id = "33333333-3333-4333-8333-333333333333";
const recording = {
  id, status: { code: "done" }, started_at: "2026-11-01T12:00:00Z",
  media_shortcuts: {
    meeting_metadata: { data: { title: "Meeting" } },
    video_mixed: { data: { download_url: "https://ap-northeast-1-recallai-production-bot-data.s3.amazonaws.com/movie.mp4" } },
    audio_mixed: { data: { download_url: "https://cdn.recall.ai/audio.raw" } },
    participant_events: { data: {
      participant_events_download_url: "https://api.recall.ai/events",
      speaker_timeline_download_url: "https://api.recall.ai/speakers",
      participants_download_url: "https://api.recall.ai/people",
    } },
  },
};

describe("recording archive", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it("rejects a different recording, missing media, or an untrusted host", () => {
    expect(() => recordingFiles(recording, "wrong")).toThrow();
    expect(() => recordingFiles({ ...recording, media_shortcuts: {} }, id)).toThrow();
    const unsafe = structuredClone(recording);
    unsafe.media_shortcuts.audio_mixed.data.download_url = "https://recall.ai.example.org/";
    expect(() => recordingFiles(unsafe, id)).toThrow();
  });

  it.each([true, false])("publishes files only when every readback matches (%s)", async (match) => {
    retrieve.mockResolvedValue(recording);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("abc")));
    let reads = 0;
    send.mockImplementation(async command => {
      if (command.input.Body) {
        expect(command.input.IfNoneMatch).toBe("*");
        await command.input.Body.toArray();
        if (!reads) throw Object.assign(new Error(), { name: "PreconditionFailed" });
        return {};
      }
      reads++;
      const data = reads === 6 ? JSON.stringify({ title: "Meeting" }) : "abc";
      return { ContentLength: data.length, Body: Readable.from([!match && reads === 6 ? "bad" : data]) };
    });
    execute.mockResolvedValue({ rows: Array(6) });
    if (match) {
      await expect(archiveRecording(id)).resolves.toBe(6);
      expect(execute).toHaveBeenCalledTimes(2);
    } else {
      await expect(archiveRecording(id)).rejects.toThrow("checksum mismatch");
      expect(execute).toHaveBeenCalledOnce();
    }
    expect(reads).toBe(6);
  });
});
