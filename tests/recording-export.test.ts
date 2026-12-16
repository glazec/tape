import { existsSync, readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { recordingMp3 } from "@/lib/media-conversion";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@/lib/video-frame-ffmpeg", () => ({ createProcessRunner: () => run }));

afterEach(() => vi.unstubAllGlobals());

it.each([true, false])("uses a local MP4 and removes it after export (success %s)", async success => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("video")));
  let path = "";
  run.mockImplementationOnce(async (_binary, args: string[]) => {
    path = args[args.indexOf("-i") + 1];
    expect(readFileSync(path, "utf8")).toBe("video");
    if (!success) throw new Error("encoding failed");
    return new Uint8Array([1]);
  });
  const result = recordingMp3("https://example.com/video?signature=secret");
  if (success) await expect(result).resolves.toEqual(new Uint8Array([1]));
  else await expect(result).rejects.toThrow("encoding failed");
  expect(path).toMatch(/video\.mp4$/);
  expect(existsSync(path)).toBe(false);
});
