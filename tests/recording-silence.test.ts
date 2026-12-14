import { afterEach, expect, it, vi } from "vitest";
import { isSilentRecording } from "@/lib/recording-silence";
import { generateAudioWaveform } from "@/lib/audio-waveform-server";

vi.mock("@/lib/audio-waveform-server", () => ({ generateAudioWaveform: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

it.each([
  [[0, 0], 2, true],
  [[0, 1], 2, false],
  [[0, 0], 4, false],
  [[], 0, false],
] as const)("checks the whole PCM stream %j with length %i", async (bytes, length, expected) => {
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array(bytes), {
    headers: { "content-length": String(length) },
  }));
  expect(await isSilentRecording("https://media.example/audio.raw", "job")).toBe(expected);
});

it("preserves quiet recordings and only skips confirmed silent tracks", async () => {
  const probe = () => isSilentRecording("https://media.example/audio.m4a", "job");
  vi.mocked(generateAudioWaveform).mockResolvedValueOnce([0, 0])
    .mockResolvedValueOnce([0, 0.00001]).mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error("decoder failed"));
  expect(await probe()).toBe(true);
  expect(await probe()).toBe(false);
  expect(await probe()).toBe(false);
  expect(await probe()).toBe(false);
});
