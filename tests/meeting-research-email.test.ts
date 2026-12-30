import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  db: { execute: vi.fn() },
  readMeetingResearch: vi.fn(),
  getMeetingOwnerWorkspace: vi.fn(),
  getCurrentMeetingFollowup: vi.fn(),
  getFollowupSourceHash: (m: { hash: string }) => m.hash,
  getComposedMeetingForFollowup: vi.fn(),
  listEligibleMeetingParticipantEmails: vi.fn(),
  sendResendEmail: vi.fn(),
}));
vi.mock("@/db/client", () => mocks);
vi.mock("@/lib/meeting-composition", () => mocks);
vi.mock("@/lib/meeting-followup-source", () => mocks);
vi.mock("@/lib/meeting-followup-generation", () => mocks);
vi.mock("@/lib/meeting-participant-access", () => mocks);
vi.mock("@/lib/vendors/resend", () => mocks);
import { sendReadyResearchEmails } from "@/lib/meeting-research-email";

function pendingDigest() {
  mocks.db.execute.mockResolvedValueOnce({ rows: [{ meeting_id: "meeting", source_hash: "hash" }] })
    .mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [{ email: "owner@example.org" }] })
    .mockResolvedValueOnce({ rows: ["owner", "member", "revoked", "partial"].map(id => ({ id, email: id + "@example.org" })) });
}

beforeEach(() => {
  vi.stubEnv("RESEND_API_KEY", "test");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://example.org");
  vi.stubEnv("CAPY_RESEARCH_OWNER_ID", "owner");
  pendingDigest();
  mocks.getMeetingOwnerWorkspace.mockResolvedValue({ userId: "owner", teamId: "team" });
  mocks.getComposedMeetingForFollowup.mockImplementation(({ userId }) =>
    userId === "revoked" ? null : { title: "Test", hash: userId === "partial" ? "other" : "hash" });
  mocks.getCurrentMeetingFollowup.mockReturnValue({ research: [{ question: "A" }, { question: "B" }] });
  mocks.listEligibleMeetingParticipantEmails.mockResolvedValue(["member@example.org","revoked@example.org","partial@example.org"]);
  mocks.sendResendEmail.mockResolvedValue("receipt");
});
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); });

it("reuses one digest key after all results and excludes revoked or partial readers", async () => {
  mocks.readMeetingResearch.mockResolvedValue([{ question: "A", answer: "Answer A", status: "completed" },
    { question: "B", status: "incomplete", answer: "private clarification" }]);
  await sendReadyResearchEmails();
  expect(mocks.sendResendEmail).toHaveBeenCalledOnce();
  expect(mocks.sendResendEmail).toHaveBeenCalledWith(expect.objectContaining({
    to: ["owner@example.org"], bcc: ["member@example.org"],
    text: expect.stringContaining("Answer A"),
  }), "meeting-research/meeting/hash");
  expect(mocks.sendResendEmail.mock.calls[0][0].text).not.toContain("private clarification");
  // Simulate losing the receipt after the provider accepted the first request.
  pendingDigest();
  await sendReadyResearchEmails();
  expect(mocks.sendResendEmail.mock.calls[1]).toEqual(mocks.sendResendEmail.mock.calls[0]);
});

it("waits for the entire question set", async () => {
  mocks.readMeetingResearch.mockResolvedValue([{ question: "A", status: "completed" }]);
  await sendReadyResearchEmails();
  expect(mocks.sendResendEmail).not.toHaveBeenCalled();
});

it("keeps manual answers out of the participant digest", async () => {
  mocks.readMeetingResearch.mockResolvedValue([
    { question: "A", status: "completed", answer: "automatic" },
    { question: "B", status: "completed", answer: "manual", manual: true },
  ]);
  await sendReadyResearchEmails();
  const text = mocks.sendResendEmail.mock.calls[0][0].text;
  expect(text).toContain("automatic");
  expect(text).not.toContain("manual");
});
