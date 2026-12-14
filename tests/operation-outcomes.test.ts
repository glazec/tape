import { StepError } from "inngest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureAudioError, playWithTelemetry } from "@/lib/telemetry/audio-outcomes";
import { captureProcessingOutcome } from "@/lib/telemetry/processing-outcomes";
import { TapeTelemetryMiddleware } from "@/lib/telemetry/inngest-middleware";
import { sendMeetingEmail } from "@/inngest/meeting-email";

const { track, snapshot } = vi.hoisted(() => ({ track: vi.fn(), snapshot: vi.fn() }));
vi.mock("@/lib/amplitude/client", () => ({ captureAmplitudeClientEvent: track }));
vi.mock("@/lib/meeting-email-records", () => ({ loadMeetingEmailSnapshot: snapshot }));
vi.mock("@/lib/provider-credit", () => ({}));
vi.mock("@/lib/vendors/openrouter", () => ({}));
vi.mock("@/lib/telemetry/server", () => ({}));

const request = vi.fn();
const events = () => request.mock.calls.map(([, init]) => JSON.parse(init.body).events[0]);
beforeEach(() => {
  vi.stubGlobal("fetch", request);
  vi.stubEnv("AMPLITUDE_SERVER_API_KEY", "test");
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("audio start outcomes", () => {
  const player = () => ({
    src: "https://private.invalid/meeting-id", paused: true,
    error: { code: 2 }, play: vi.fn().mockResolvedValue(undefined),
  }) as unknown as HTMLAudioElement;

  it("separates preload, retry and post-start interruption", async () => {
    const audio = player();
    captureAudioError(audio);
    captureAudioError(audio);
    await playWithTelemetry(audio, true);
    captureAudioError(audio);
    expect(track.mock.calls).toEqual([
      ["tape_operation_outcome", { operation: "audio_preload", outcome: "failure", reason: "network", retry: false }],
      ["tape_operation_outcome", { operation: "audio_playback", outcome: "success", reason: "none", retry: true }],
      ["tape_operation_outcome", { operation: "audio_interruption", outcome: "failure", reason: "network", retry: false }],
    ]);
  });

  it.each([true, false])("counts an error and play rejection once, error first: %s", async (first) => {
    const audio = player();
    vi.mocked(audio.play).mockRejectedValue(new Error("private"));
    const playing = playWithTelemetry(audio);
    if (first) captureAudioError(audio);
    await expect(playing).rejects.toThrow("private");
    captureAudioError(audio);
    expect(track.mock.calls).toEqual([
      ["tape_operation_outcome", { operation: "audio_playback", outcome: "failure", reason: "network", retry: false }],
    ]);
  });

  it("ignores cancellations and tracks user intent waiting for metadata", async () => {
    const audio = player();
    vi.mocked(audio.play).mockRejectedValue(new DOMException("cancelled", "AbortError"));
    await expect(playWithTelemetry(audio)).rejects.toThrow();
    expect(track).not.toHaveBeenCalled();
    audio.src = "another-part";
    captureAudioError(audio, "play");
    expect(track).toHaveBeenCalledWith("tape_operation_outcome", expect.objectContaining({ operation: "audio_playback", outcome: "failure" }));
  });

  it("does not count automatic playlist transitions or seeks as user starts", async () => {
    const audio = player();
    await playWithTelemetry(audio, false, true);
    Object.assign(audio, { paused: false });
    await playWithTelemetry(audio);
    expect(track).not.toHaveBeenCalled();
    captureAudioError(audio);
    expect(track).toHaveBeenCalledWith("tape_operation_outcome", expect.objectContaining({ operation: "audio_interruption" }));
  });
});

describe("processing outcomes", () => {
  it("sends only bounded properties and stable terminal dedupe keys", async () => {
    await captureProcessingOutcome("transcription", "private-job", "retry", "empty transcript");
    await captureProcessingOutcome("transcription", "private-job", "failure", new Error("429 private@example.com"));
    await captureProcessingOutcome("transcription", "private-job", "success");
    const [retry, failure, success] = events();
    expect(retry.event_type).toBe("tape_operation_retry");
    expect(retry.insert_id).not.toBe(failure.insert_id);
    expect(failure.insert_id).toBe(success.insert_id);
    expect(failure.event_properties).toEqual({ operation: "transcription", outcome: "failure", reason: "rate_limit" });
    expect(JSON.stringify(events())).not.toContain("private");
  });

  it("keeps disabled or unreachable analytics out of processing failures", async () => {
    vi.stubEnv("AMPLITUDE_SERVER_API_KEY", "");
    await captureProcessingOutcome("translation", "run", "success");
    expect(request).not.toHaveBeenCalled();
    vi.stubEnv("AMPLITUDE_SERVER_API_KEY", "test");
    request.mockRejectedValueOnce(new Error("offline"));
    await expect(captureProcessingOutcome("translation", "run", "success")).resolves.toBeUndefined();
  });

  it("counts only retryable, fresh, relevant steps", async () => {
    const retry = (id: string, isFinalAttempt = false, memoized = false) =>
      TapeTelemetryMiddleware.prototype.onStepError({
        ctx: { runId: "run", attempt: 1 }, error: new Error("timeout"), isFinalAttempt,
        stepInfo: { options: { id }, hashedId: "step", memoized },
      } as never);
    await retry("translate-transcript-batch-0");
    await retry("translate-transcript-batch-0", true);
    await retry("translate-transcript-batch-0", false, true);
    await retry("complete-transcript-polish");
    expect(events().map(event => event.event_properties)).toEqual([{ operation: "translation", reason: "timeout" }]);
  });

  it("counts one sent outcome for grouped delivery, not skips, and only exhausted failures", async () => {
    vi.stubEnv("RESEND_API_KEY", "test");
    const meetingId = "11111111-1111-4111-8111-111111111111";
    snapshot.mockResolvedValue({ action: "ready", anchorId: "anchor", jobIds: ["anchor"], delivery: { jobIds: ["anchor"], recipientEmails: ["private"] } });
    const execute = (result: unknown) => (sendMeetingEmail as unknown as { fn(input: unknown): Promise<unknown> }).fn({
      event: { data: { meetingId, sendCompletionEmail: true } },
      step: { run: async (id: string, fn: () => unknown) => {
        if (id !== "send-team-meeting-email") return fn();
        if (result instanceof Error) throw result;
        return result;
      } },
    });
    await execute({ action: "skipped" });
    await expect(execute(new Error("retryable"))).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    await execute({ action: "sent", recipientCount: 5 });
    await expect(execute(new StepError("send-team-meeting-email", { name: "Error", message: "Resend failed" }))).rejects.toThrow();
    expect(events().map(event => event.event_properties)).toEqual([
      { operation: "meeting_email", outcome: "success", reason: "none" },
      { operation: "meeting_email", outcome: "failure", reason: "provider" },
    ]);
    expect(events()[0].insert_id).toBe(events()[1].insert_id);
  });
});
