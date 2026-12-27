import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadMeetingEmailSnapshot: vi.fn(),
  listPendingMeetingEmails: vi.fn(),
  markMeetingEmailsQueued: vi.fn(),
  prepareMeetingEmail: vi.fn(),
  beginMeetingEmailDelivery: vi.fn(),
  markMeetingEmailRecipientSent: vi.fn(),
  markMeetingEmailSent: vi.fn(),
  generateMeetingNotes: vi.fn(),
  sendResendEmail: vi.fn(),
  assertMeetingHasProviderCredit: vi.fn(),
}));
vi.mock("@/lib/meeting-email-records", () => mocks);
vi.mock("@/lib/vendors/resend", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/vendors/resend")>(),
  sendResendEmail: mocks.sendResendEmail,
}));
vi.mock("@/lib/vendors/openrouter", () => mocks);
vi.mock("@/lib/provider-credit", () => mocks);

import { reconcileMeetingEmails, sendMeetingEmail } from "@/inngest/meeting-email";
import { ResendRateLimitError } from "@/lib/vendors/resend";

const meetingId = "11111111-1111-4111-8111-111111111111";
const transcriptJobId = "22222222-2222-4222-8222-222222222222";
const payload = { from: "Tape <tape@inevitable.tech>", to: ["owner@example.com"], subject: "Tape: Meeting", text: "Ready", attachments: [] };
const recipientEmails = ["owner@example.com", "frank@iosg.vc", "guest@iosf.vc"];
const ready = () => ({
  action: "ready", meetingId, anchorId: transcriptJobId, jobIds: [transcriptJobId],
  title: "Meeting", recipientEmail: "owner@example.com", recipientEmails, ownerInternal: true,
  segments: [{ startMs: 0, speaker: "Jocy", text: "We ship on Monday." }],
  delivery: null,
});
const prepared = (overrides = {}) => ({ payload, jobIds: [transcriptJobId], preparedAt: new Date().toISOString(), recipientEmails, ...overrides });
const run = vi.fn(async (_name, fn) => fn());
const sleep = vi.fn();
function execute() {
  return (sendMeetingEmail as unknown as { fn: (input: unknown) => Promise<unknown> }).fn({
    event: { data: { meetingId, transcriptJobId, sendCompletionEmail: true }, ts: Date.now() },
    step: { run, sleep },
  });
}

beforeEach(() => {
  vi.stubEnv("RESEND_API_KEY", "test-key");
  mocks.loadMeetingEmailSnapshot.mockResolvedValue(ready());
  mocks.beginMeetingEmailDelivery.mockResolvedValue(true);
  mocks.generateMeetingNotes.mockResolvedValue("Ship Monday.");
  mocks.prepareMeetingEmail.mockImplementation(async (snapshot, email) => {
    const delivery = prepared({ payload: email, jobIds: snapshot.jobIds, grouped: !snapshot.delivery || !!snapshot.delivery.dispatchState, dispatchState: "prepared" });
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({ ...snapshot, delivery });
    return delivery;
  });
  mocks.sendResendEmail.mockResolvedValue("provider-id");
});
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

describe("automatic meeting email", () => {
  it("recovers persisted completion when the original event dispatch was lost", async () => {
    mocks.listPendingMeetingEmails.mockResolvedValue([{ meetingId, transcriptJobId }]);
    const sendEvent = vi.fn();
    const result = await (reconcileMeetingEmails as unknown as { fn: (input: unknown) => Promise<unknown> }).fn({ step: { run, sendEvent } });
    expect(result).toEqual({ queued: 1 });
    expect(sendEvent).toHaveBeenCalledWith("dispatch-pending-meeting-emails", [{
      name: "meeting/send.completion-email", data: { meetingId, transcriptJobId, sendCompletionEmail: true },
    }]);
    expect(mocks.markMeetingEmailsQueued).toHaveBeenCalledWith([transcriptJobId]);
  });

  it("does not query the outbox when email is disabled", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const result = await (reconcileMeetingEmails as unknown as { fn: (input: unknown) => Promise<unknown> }).fn({ step: { run } });
    expect(result).toEqual({ queued: 0 });
    expect(mocks.listPendingMeetingEmails).not.toHaveBeenCalled();
  });

  it("does nothing when email is not configured", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    expect(await execute()).toEqual({ action: "skipped", reason: "email_disabled" });
    expect(mocks.loadMeetingEmailSnapshot).not.toHaveBeenCalled();
  });

  it("sends both attachments separately to the owner and each team participant", async () => {
    const legacy = prepared();
    mocks.prepareMeetingEmail.mockImplementationOnce(async (snapshot, email) => {
      const delivery = { ...legacy, payload: email };
      mocks.loadMeetingEmailSnapshot.mockResolvedValue({ ...snapshot, delivery });
      return delivery;
    });
    await execute();
    const email = mocks.sendResendEmail.mock.calls[0][0];
    expect(email.to).toEqual(["owner@example.com"]);
    expect(email.from).toBe("Tape <tape@inevitable.tech>");
    expect(email.attachments).toHaveLength(2);
    expect(mocks.sendResendEmail).toHaveBeenCalledWith(email, `meeting-email/${transcriptJobId}`);
    expect(mocks.sendResendEmail.mock.calls.map(([message]) => message.to)).toEqual(recipientEmails.map((address) => [address]));
    expect(new Set(mocks.sendResendEmail.mock.calls.map(([, key]) => key)).size).toBe(recipientEmails.length);
    expect(mocks.generateMeetingNotes).toHaveBeenCalledOnce();
    expect(mocks.markMeetingEmailSent).toHaveBeenCalledWith(transcriptJobId, "provider-id");
  });

  it("sends one completion email to the owner with both internal participants copied", async () => {
    expect(await execute()).toEqual({ action: "sent", recipientCount: 3 });
    expect(mocks.sendResendEmail).toHaveBeenCalledOnce();
    const [message, key] = mocks.sendResendEmail.mock.calls[0];
    expect(message.to).toEqual([recipientEmails[0]]);
    expect(message.cc).toEqual(recipientEmails.slice(1));
    expect(message.bcc).toBeUndefined();
    expect(message.attachments).toHaveLength(2);
    expect(key).toBe(`meeting-email/${transcriptJobId}`);
    expect(mocks.markMeetingEmailRecipientSent).not.toHaveBeenCalled();
    expect(mocks.markMeetingEmailSent).toHaveBeenCalledWith(transcriptJobId, "provider-id");
  });

  it("hides internal addresses from an external owner", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({ ...ready(), ownerInternal: false });
    await execute();
    expect(mocks.sendResendEmail).toHaveBeenCalledOnce();
    const [message] = mocks.sendResendEmail.mock.calls[0];
    expect(message.to).toEqual([recipientEmails[0]]);
    expect(message.cc).toBeUndefined();
    expect(message.bcc).toEqual(recipientEmails.slice(1));
  });

  it("retries the grouped request with one stable key and omits removed and newly added recipients", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({
      ...ready(), recipientEmails: [recipientEmails[0], recipientEmails[1], "new@example.com"],
      delivery: prepared({ grouped: true }),
    });
    mocks.sendResendEmail.mockRejectedValueOnce(new ResendRateLimitError("9"));
    await expect(execute()).rejects.toMatchObject({ name: "RetryAfterError", retryAfter: "9" });
    expect(mocks.markMeetingEmailSent).not.toHaveBeenCalled();
    expect(await execute()).toEqual({ action: "sent", recipientCount: 2 });
    expect(mocks.sendResendEmail.mock.calls).toEqual(Array(2).fill([
      { ...payload, cc: [recipientEmails[1]] }, `meeting-email/${transcriptJobId}`,
    ]));
  });

  it("omits copy headers when only the owner is eligible", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({
      ...ready(), recipientEmails: [recipientEmails[0]], delivery: prepared({ grouped: true }),
    });
    expect(await execute()).toEqual({ action: "sent", recipientCount: 1 });
    expect(mocks.sendResendEmail).toHaveBeenCalledWith(payload, `meeting-email/${transcriptJobId}`);
  });

  it("waits for every audio part before generating notes", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValueOnce({ action: "waiting" });
    await execute();
    expect(sleep).toHaveBeenCalledWith("wait-for-transcripts-0", "1m");
    expect(mocks.generateMeetingNotes).toHaveBeenCalledTimes(1);
  });

  it("skips duplicate and superseded transcript events", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({ action: "skipped", reason: "already_sent" });
    await execute();
    expect(mocks.sendResendEmail).not.toHaveBeenCalled();
    expect(mocks.generateMeetingNotes).not.toHaveBeenCalled();
  });

  it("rechecks the recording after notes generation", async () => {
    mocks.prepareMeetingEmail.mockImplementationOnce(async () => {
      mocks.loadMeetingEmailSnapshot.mockResolvedValue({ action: "skipped", reason: "transcript_superseded" });
      return prepared();
    });
    await execute();
    expect(mocks.sendResendEmail).not.toHaveBeenCalled();
    expect(mocks.markMeetingEmailSent).not.toHaveBeenCalled();
  });

  it("reuses the frozen payload after a provider or database failure", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({ ...ready(), delivery: prepared() });
    await execute();
    expect(mocks.generateMeetingNotes).not.toHaveBeenCalled();
    expect(mocks.sendResendEmail).toHaveBeenCalledWith(payload, `meeting-email/${transcriptJobId}`);
  });

  it("does not mark a rejected email as sent", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({ ...ready(), delivery: prepared() });
    mocks.sendResendEmail.mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(execute()).rejects.toThrow("provider unavailable");
    expect(mocks.sendResendEmail).toHaveBeenCalledTimes(3);
    expect(mocks.markMeetingEmailRecipientSent).not.toHaveBeenCalledWith(transcriptJobId, recipientEmails[0], expect.anything());
    expect(mocks.markMeetingEmailSent).not.toHaveBeenCalled();
  });

  it("stops the batch on a rate limit and resumes with the same unsent recipient key", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({ ...ready(), delivery: prepared() });
    mocks.sendResendEmail.mockResolvedValueOnce("owner-receipt")
      .mockRejectedValueOnce(new ResendRateLimitError("12"));
    await expect(execute()).rejects.toMatchObject({ name: "RetryAfterError", retryAfter: "12" });
    expect(mocks.sendResendEmail).toHaveBeenCalledTimes(2);
    expect(mocks.markMeetingEmailRecipientSent).toHaveBeenCalledOnce();
    expect(mocks.markMeetingEmailSent).not.toHaveBeenCalled();

    mocks.loadMeetingEmailSnapshot.mockResolvedValue({
      ...ready(), delivery: prepared({ providerIds: { [recipientEmails[0]]: "owner-receipt" } }),
    });
    await execute();
    expect(mocks.sendResendEmail.mock.calls[2][1]).toBe(mocks.sendResendEmail.mock.calls[1][1]);
    expect(mocks.sendResendEmail).toHaveBeenCalledTimes(4);
    expect(mocks.markMeetingEmailSent).toHaveBeenCalledWith(transcriptJobId, "owner-receipt");
  });

  it("uses normal Inngest backoff without sending more mail when the cooldown is absent", async () => {
    const error = new ResendRateLimitError(null);
    mocks.sendResendEmail.mockRejectedValueOnce(error);
    await expect(execute()).rejects.toBe(error);
    expect(mocks.sendResendEmail).toHaveBeenCalledOnce();
    expect(mocks.markMeetingEmailSent).not.toHaveBeenCalled();
  });

  if (process.env.TAPE_EXPLORATION === "1") {
    it("only retries recipients who still have access and lack a receipt", async () => {
      const { testAsync } = await import("@hegeldev/hegel");
      const g = await import("@hegeldev/hegel/generators");
      await testAsync(async tc => {
        const emails = [recipientEmails[0], ...Array.from({ length: tc.draw(g.integers({
          minValue: 1, maxValue: 8,
        })) }, (_, i) => `participant${i}@iosg.vc`)];
        const allowed = emails.filter((_, i) => i === 0 || tc.draw(g.booleans()));
        const sent = emails.filter(() => tc.draw(g.booleans()));
        const providerIds = Object.fromEntries(sent.map(email => [email, "receipt"]));
        mocks.sendResendEmail.mockClear();
        mocks.loadMeetingEmailSnapshot.mockResolvedValue({
          ...ready(), recipientEmails: allowed, delivery: prepared({ recipientEmails: emails, providerIds }),
        });
        await execute();
        expect(mocks.sendResendEmail.mock.calls.flatMap(([message]) => message.to).sort())
          .toEqual(allowed.filter(email => !sent.includes(email)).sort());
      }, { testCases: 250 });
    }, 30_000);
  }

  it("retries only unsent participants and drops recipients whose access was removed", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({
      ...ready(), recipientEmails: [recipientEmails[0], recipientEmails[1]],
      delivery: prepared({ providerIds: { [recipientEmails[0]]: "owner-receipt" } }),
    });
    await execute();
    expect(mocks.sendResendEmail).toHaveBeenCalledOnce();
    expect(mocks.sendResendEmail.mock.calls[0][0].to).toEqual([recipientEmails[1]]);
    expect(mocks.markMeetingEmailSent).toHaveBeenCalledWith(transcriptJobId, "owner-receipt");
  });

  it("expands a legacy owner-only payload while preserving the old provider request", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({ ...ready(), delivery: prepared({ recipientEmails: undefined }) });
    await execute();
    expect(mocks.generateMeetingNotes).not.toHaveBeenCalled();
    expect(mocks.sendResendEmail).toHaveBeenCalledWith(payload, `meeting-email/${transcriptJobId}`);
    expect(mocks.sendResendEmail).toHaveBeenCalledTimes(3);
  });

  it("stops ambiguous retries before the provider deduplication window expires", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({ ...ready(), delivery: prepared({ preparedAt: new Date(Date.now() - 24 * 3600000).toISOString() }) });
    await expect(execute()).rejects.toThrow("review required");
    expect(mocks.sendResendEmail).not.toHaveBeenCalled();
  });

  it("rebuilds unsent attachments once for the complete recording before contacting the provider", async () => {
    const snapshot = {
      ...ready(), jobIds: [transcriptJobId, "part-two"],
      segments: [...ready().segments, { startMs: 5000, speaker: "Bob", text: "Additional audio." }],
      delivery: prepared({ dispatchState: "prepared", grouped: true }),
    };
    mocks.loadMeetingEmailSnapshot.mockResolvedValue(snapshot);
    expect(await execute()).toEqual({ action: "sent", recipientCount: 3 });
    expect(mocks.generateMeetingNotes).toHaveBeenCalledOnce();
    expect(mocks.beginMeetingEmailDelivery).toHaveBeenCalledBefore(mocks.sendResendEmail);
    expect(mocks.sendResendEmail).toHaveBeenCalledOnce();
    const [message, key] = mocks.sendResendEmail.mock.calls[0];
    expect(key).toBe(`meeting-email/${transcriptJobId}`);
    expect(Buffer.from(message.attachments[1].content, "base64").toString()).toContain("Additional audio.");
  });

  it("does not send when the generation changes while claiming a prepared email", async () => {
    mocks.beginMeetingEmailDelivery.mockResolvedValueOnce(false);
    expect(await execute()).toEqual({ action: "skipped", reason: "recording_changed_after_preparation" });
    expect(mocks.sendResendEmail).not.toHaveBeenCalled();
  });

  it.each([
    { dispatchState: "sending" },
    { dispatchState: "prepared", providerIds: { "owner@example.com": "receipt" } },
  ])("preserves an ambiguous or partially sent payload after an append (%j)", async state => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({
      ...ready(), jobIds: [transcriptJobId, "part-two"], delivery: prepared(state),
    });
    expect(await execute()).toEqual({ action: "skipped", reason: "recording_changed_after_preparation" });
    expect(mocks.generateMeetingNotes).not.toHaveBeenCalled();
    expect(mocks.sendResendEmail).not.toHaveBeenCalled();
  });

  it("does not send a prepared attachment set after another audio part was added", async () => {
    mocks.loadMeetingEmailSnapshot.mockResolvedValue({ ...ready(), delivery: prepared({ jobIds: ["old-job"] }) });
    expect(await execute()).toEqual({ action: "skipped", reason: "recording_changed_after_preparation" });
    expect(mocks.sendResendEmail).not.toHaveBeenCalled();
  });

  it("does not send email when the user only requests a translation", async () => {
    const result = await (sendMeetingEmail as unknown as { fn: (input: unknown) => Promise<unknown> }).fn({
      event: { data: { meetingId, transcriptJobId }, ts: Date.now() }, step: { run, sleep },
    });
    expect(result).toEqual({ action: "skipped", reason: "not_transcript_completion" });
    expect(mocks.loadMeetingEmailSnapshot).not.toHaveBeenCalled();
  });
});
