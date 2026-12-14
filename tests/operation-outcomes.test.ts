import { StepError } from "inngest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sanitizeSentryLog } from "@/lib/sentry/config";
import { captureAudioError, playWithTelemetry } from "@/lib/telemetry/audio-outcomes";
import { captureProcessingOutcome } from "@/lib/telemetry/processing-outcomes";
import { TapeTelemetryMiddleware } from "@/lib/telemetry/inngest-middleware";
import { sendMeetingEmail } from "@/inngest/meeting-email";

const { track, snapshot, isEnabled } = vi.hoisted(() => ({
  track: vi.fn(), snapshot: vi.fn(), isEnabled: vi.fn(() => true),
}));
vi.mock("@sentry/nextjs", () => ({ isEnabled, logger: { info: track } }));
vi.mock("@/lib/meeting-email-records", () => ({ loadMeetingEmailSnapshot: snapshot }));
vi.mock("@/lib/provider-credit", () => ({}));
vi.mock("@/lib/vendors/openrouter", () => ({}));
vi.mock("@/lib/telemetry/server", () => ({}));

const events = () => track.mock.calls.map(([, attributes]) => attributes);
afterEach(() => {
  vi.clearAllMocks();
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
      ["tape.operation", { "tape.operation": "audio_preload", "tape.result": "failure", "tape.reason": "network", "tape.retry": false }],
      ["tape.operation", { "tape.operation": "audio_playback", "tape.result": "success", "tape.reason": "none", "tape.retry": true }],
      ["tape.operation", { "tape.operation": "audio_interruption", "tape.result": "failure", "tape.reason": "network", "tape.retry": false }],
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
      ["tape.operation", { "tape.operation": "audio_playback", "tape.result": "failure", "tape.reason": "network", "tape.retry": false }],
    ]);
  });

  it("ignores cancellations and tracks user intent waiting for metadata", async () => {
    const audio = player();
    vi.mocked(audio.play).mockRejectedValue(new DOMException("cancelled", "AbortError"));
    await expect(playWithTelemetry(audio)).rejects.toThrow();
    expect(track).not.toHaveBeenCalled();
    audio.src = "another-part";
    captureAudioError(audio, "play");
    expect(track).toHaveBeenCalledWith("tape.operation", expect.objectContaining({ "tape.operation": "audio_playback", "tape.result": "failure" }));
  });

  it("does not count automatic playlist transitions or seeks as user starts", async () => {
    const audio = player();
    await playWithTelemetry(audio, false, true);
    Object.assign(audio, { paused: false });
    await playWithTelemetry(audio);
    expect(track).not.toHaveBeenCalled();
    captureAudioError(audio);
    expect(track).toHaveBeenCalledWith("tape.operation", expect.objectContaining({ "tape.operation": "audio_interruption" }));
  });

  it("counts a blocked continuation once as an interruption even without a media event", async () => {
    const audio = player();
    vi.mocked(audio.play).mockRejectedValue(new DOMException("blocked", "NotAllowedError"));
    await expect(playWithTelemetry(audio, false, true)).rejects.toThrow();
    expect(track).toHaveBeenCalledExactlyOnceWith("tape.operation", expect.objectContaining({
      "tape.operation": "audio_interruption", "tape.reason": "blocked",
    }));
    captureAudioError(audio);
    expect(track).toHaveBeenCalledOnce();
  });
});

describe("processing outcomes", () => {
  it("sends only bounded properties and stable terminal dedupe keys", () => {
    captureProcessingOutcome("transcription", "private-job", "retry", "empty transcript");
    captureProcessingOutcome("transcription", "private-job", "failure", new Error("429 private@example.com"));
    captureProcessingOutcome("transcription", "private-job", "success");
    const [retry, failure, success] = events();
    expect(retry["tape.result"]).toBe("retry");
    expect(retry["tape.operation_key"]).not.toBe(failure["tape.operation_key"]);
    expect(failure["tape.operation_key"]).toBe(success["tape.operation_key"]);
    expect(failure).toMatchObject({ "tape.operation": "transcription", "tape.result": "failure", "tape.reason": "rate_limit" });
    expect(JSON.stringify(events())).not.toContain("private");
  });

  it("sends nothing if the runtime has no enabled Sentry client", () => {
    isEnabled.mockReturnValueOnce(false).mockReturnValueOnce(false);
    captureProcessingOutcome("translation", "run", "success");
    captureAudioError({ src: "private" } as HTMLAudioElement);
    expect(track).not.toHaveBeenCalled();
  });

  it("does not attach SDK user, replay or arbitrary attributes to operation logs", () => {
    const attributes = { "tape.operation": "translation", "tape.result": "failure", "tape.reason": "network" };
    const log = sanitizeSentryLog({
      message: "tape.operation", level: "info",
      attributes: { ...attributes, "user.email": "private@example.com", "user.id": "person", "sentry.replay_id": "replay", url: "private" },
    });
    expect(log.attributes).toEqual(attributes);
  });

  it("does not let reporting errors affect processing or playback", async () => {
    track.mockImplementationOnce(() => { throw new Error("offline"); });
    expect(() => captureProcessingOutcome("translation", "run", "success")).not.toThrow();
    track.mockImplementationOnce(() => { throw new Error("offline"); });
    const audio = { paused: true, src: "private", play: async () => {} } as unknown as HTMLAudioElement;
    await expect(playWithTelemetry(audio)).resolves.toBeUndefined();
  });

  it("counts only retryable, fresh, relevant steps", () => {
    const retry = (id: string, isFinalAttempt = false, memoized = false) =>
      TapeTelemetryMiddleware.prototype.onStepError({
        ctx: { runId: "run", attempt: 1 }, error: new Error("timeout"), isFinalAttempt,
        stepInfo: { options: { id }, hashedId: "step", memoized },
      } as never);
    retry("translate-transcript-batch-0");
    retry("translate-transcript-batch-0", true);
    retry("translate-transcript-batch-0", false, true);
    retry("complete-transcript-polish");
    expect(events()).toMatchObject([{ "tape.operation": "translation", "tape.result": "retry", "tape.reason": "timeout" }]);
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
    expect(track).not.toHaveBeenCalled();
    await execute({ action: "sent", recipientCount: 5 });
    await expect(execute(new StepError("send-team-meeting-email", { name: "Error", message: "Resend failed" }))).rejects.toThrow();
    expect(events()).toMatchObject([
      { "tape.operation": "meeting_email", "tape.result": "success", "tape.reason": "none" },
      { "tape.operation": "meeting_email", "tape.result": "failure", "tape.reason": "provider" },
    ]);
    expect(events()[0]["tape.operation_key"]).toBe(events()[1]["tape.operation_key"]);
  });
});
