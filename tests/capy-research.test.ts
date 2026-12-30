import workflow from "../formal/workflow.json";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getMeetingOwnerWorkspace: vi.fn(),
  getComposedMeetingForFollowup: vi.fn(),
  getCurrentMeetingFollowup: vi.fn(),
  getFollowupSourceHash: () => "source",
}));
vi.mock("@/lib/meeting-research-store", () => ({
  queueResearch: async () => true,
  recordResearchThread: vi.fn(),
}));
vi.mock("@/lib/meeting-followup-generation", () => mocks);
vi.mock("@/lib/meeting-composition", () => mocks);
vi.mock("@/lib/meeting-followup-source", () => mocks);

import { startMeetingResearch } from "@/lib/capy-research";

const send = vi.fn();
beforeEach(() => {
  vi.stubEnv("CAPY_AUTHOR_ID", "user");
  vi.stubEnv("CAPY_API_KEY", "key");
  vi.stubEnv("CAPY_RESEARCH_OWNER_ID", "owner");
  vi.stubEnv("CAPY_RESEARCH_PROJECT_ID", "research");
  vi.stubEnv("CAPY_DEVICE_ID", "lima");
  vi.stubEnv("CAPY_RESEARCH_PROMPT", "Classify the question.");
  vi.stubGlobal("fetch", send);
  send.mockImplementation(async () => Response.json({ id: "jam", projectId: "research", authorId: "user", visibility: "private" }));
  mocks.getMeetingOwnerWorkspace.mockResolvedValue({ userId: "owner" });
  mocks.getComposedMeetingForFollowup.mockResolvedValue({ canManage: true });
  mocks.getCurrentMeetingFollowup.mockReturnValue({
    research: ["A", "A", "B", "C", "D"].map(question => ({ question, evidence: ["raw transcript"] })),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it("starts private threads on the selected device with stable request IDs and no raw excerpts", async () => {
  await startMeetingResearch("meeting");
  expect(send).toHaveBeenCalledTimes(3);
  const bodies = () => send.mock.calls.map(([, options]) => JSON.parse(options.body));
  const first = bodies()[0];
  expect(first).toMatchObject({ visibility: "private", projectId: "research",
    device: { deviceId: "lima", workspace: { kind: "worktree" } } });
  expect(first).not.toHaveProperty("authorId");
  expect(first.message).toMatch(/^Classify the question/);
  expect(first.message).toContain("Tape Writing v1");
  expect(first.message).toContain("/opt/tape-writing/current");
  expect(first.message).not.toContain("raw transcript");
  expect(new Set(bodies().map(b => b.requestId)).size).toBe(3);
  await startMeetingResearch("meeting");
  expect(bodies().slice(3).map(b => b.requestId)).toEqual(bodies().slice(0, 3).map(b => b.requestId));
  expect(new Set(bodies().map(b => b.requestId)).size).toBe(workflow.unique);
});

it("skips other owners, invalidated followups and missing device settings", async () => {
  mocks.getMeetingOwnerWorkspace.mockResolvedValueOnce({ userId: "other" });
  await startMeetingResearch("meeting");
  mocks.getCurrentMeetingFollowup.mockReturnValueOnce(null);
  await startMeetingResearch("meeting");
  vi.stubEnv("CAPY_DEVICE_ID", "");
  await startMeetingResearch("meeting");
  expect(send).not.toHaveBeenCalled();
});

it("surfaces a device failure without retrying in the cloud", async () => {
  send.mockResolvedValueOnce(new Response("private details", { status: 409 }));
  await expect(startMeetingResearch("meeting")).rejects.toThrow("Capy thread creation failed (HTTP 409)");
  expect(send).toHaveBeenCalledTimes(1);
});

it("stops before sending further questions if the thread is shared", async () => {
  send.mockResolvedValueOnce(Response.json({ id: "jam", projectId: "research", authorId: "user", visibility: "org" }));
  await expect(startMeetingResearch("meeting")).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});
