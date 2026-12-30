import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  getOrCreateWorkspaceForSessionUser: vi.fn(),
  getComposedMeetingForFollowup: vi.fn(),
  getFollowupSourceHash: () => "current",
  getCurrentMeetingFollowup: () => ({ research: [{ question: "Q1" }, { question: "Q2" }] }),
  readMeetingResearch: vi.fn(),
  canStartMeetingResearch: vi.fn(),
  startSelectedResearch: vi.fn(),
  pendingResearch: vi.fn(),
  pendingResearchFiling: vi.fn(),
  confirmResearchFiling: vi.fn(),
  saveResearch: vi.fn(),
}));
vi.mock("@/lib/auth", () => mocks);
vi.mock("@/lib/workspace", () => mocks);
vi.mock("@/lib/meeting-composition", () => mocks);
vi.mock("@/lib/meeting-followup-source", () => mocks);
vi.mock("@/db/client", () => mocks);
vi.mock("@/lib/meeting-research-store", () => mocks);

vi.mock("@/lib/capy-research", () => ({ ...mocks, researchConfigured: () => true }));
import { GET, POST } from "@/app/api/meetings/[meetingId]/research/route";
import { parseResearchReport, readResearchResult, syncMeetingResearch } from "@/lib/capy-research-results";

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const get = (source = "current") => GET(new Request("https://example.com/?sourceHash=" + source), {
  params: Promise.resolve({ meetingId: "11111111-1111-4111-8111-111111111111" }),
});

it("checks the reader and composed source before loading private records", async () => {
  expect((await get()).status).toBe(401);
  mocks.getCurrentUser.mockResolvedValue({ id: "reader" });
  expect((await get()).status).toBe(404);
  mocks.getComposedMeetingForFollowup.mockResolvedValue({ canManage: false });
  expect((await get("old")).status).toBe(409);
  expect(mocks.readMeetingResearch).not.toHaveBeenCalled();
  mocks.readMeetingResearch.mockResolvedValue([
    { question: "old", report: "unrelated" },
    { question: "Q2", status: "completed", answer: "A", report: "B", threadId: "secret" },
  ]);
  const response = await get();
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual([null, { status: "completed", answer: "A", report: "B" }]);
});

it("preserves full Markdown, flags unfinished work and limits the preview to two sentences", () => {
  const report = "增长 2.5%。基数较小。第三句。\n\n---\n\n## 数据\n[来源](https://example.org)";
  expect(parseResearchReport(report)).toEqual({ status: "completed", answer: "增长 2.5%。基数较小。", report });
  expect(parseResearchReport("[INCOMPLETE]\n" + report).status).toBe("incomplete");
  expect(parseResearchReport("Which year?").status).toBe("incomplete");
});

it("reads paginated results without copying a later private exchange", async () => {
  vi.stubEnv("CAPY_AUTHOR_ID", "author");
  vi.stubEnv("CAPY_RESEARCH_PROJECT_ID", "project");
  const report = "Yes. Costs fell.\n---\n# Details";
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ status: "idle", visibility: "private", projectId: "project", authorId: "author" }))
    .mockResolvedValueOnce(Response.json({ items: [{ source: "user" }], cursor: "next" }))
    .mockResolvedValueOnce(Response.json({ items: [
      { source: "assistant", text: report }, { source: "user" }, { source: "assistant", text: "private" },
    ] }));
  vi.stubGlobal("fetch", fetcher);
  expect(await readResearchResult("id")).toEqual({ status: "completed", answer: "Yes. Costs fell.", report });
  expect(fetcher.mock.calls[2][0]).toContain("after=next");
});

function setupFiling(visibility: string) {
  vi.stubEnv("CAPY_API_KEY", "key");
  vi.stubEnv("CAPY_AUTHOR_ID", "author");
  vi.stubEnv("CAPY_RESEARCH_PROJECT_ID", "project");
  vi.stubEnv("CAPY_RESEARCH_FOLDER_ID", "folder");
  mocks.pendingResearch.mockResolvedValue([]);
  mocks.pendingResearchFiling.mockResolvedValue(["a", "b"]);
  const folder = { id: "folder", kind: "custom", visibility, section: "threads" };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ items: [folder] }));
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

it("never files a private report into a shared folder", async () => {
  const fetcher = setupFiling("shared");
  await expect(syncMeetingResearch()).rejects.toThrow("private thread folder");
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(mocks.confirmResearchFiling).not.toHaveBeenCalled();
});

it("acknowledges only successful filing outcomes and retries without regenerating reports", async () => {
  const fetcher = setupFiling("private");
  fetcher.mockResolvedValueOnce(Response.json({ outcomes: [
    { threadId: "a", outcome: "ok" }, { threadId: "b", outcome: "not_allowed" },
  ] }));
  await expect(syncMeetingResearch()).rejects.toThrow("could not file all");
  expect(mocks.confirmResearchFiling).toHaveBeenCalledWith("folder", ["a"]);
  mocks.pendingResearchFiling.mockResolvedValue(["b"]);
  fetcher.mockResolvedValueOnce(Response.json({ items: [
    { id: "folder", kind: "custom", visibility: "private", section: "threads" },
  ] })).mockResolvedValueOnce(Response.json({ outcomes: [{ threadId: "b", outcome: "ok" }] }));
  await syncMeetingResearch();
  expect(fetcher).toHaveBeenLastCalledWith("https://api.capy.ai/api/v1/folders/folder/threads",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ threadIds: ["b"] }) }));
  expect(mocks.confirmResearchFiling).toHaveBeenLastCalledWith("folder", ["b"]);
  expect(mocks.saveResearch).not.toHaveBeenCalled();
});

it("defers queued idle threads and repeated cursors until the next sync", async () => {
  vi.stubEnv("CAPY_AUTHOR_ID", "author");
  vi.stubEnv("CAPY_RESEARCH_PROJECT_ID", "project");
  const thread = { status: "idle", visibility: "private", projectId: "project", authorId: "author" };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...thread, queuedAt: "2026-12-30T19:15:11Z" }))
    .mockResolvedValueOnce(Response.json(thread))
    .mockResolvedValueOnce(Response.json({ items: [{ source: "user" }], cursor: "pending" }))
    .mockResolvedValueOnce(Response.json({ items: [], cursor: "pending" }));
  vi.stubGlobal("fetch", fetcher);
  expect(await readResearchResult("id")).toEqual({ status: "working" });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await readResearchResult("id")).toEqual({ status: "working" });
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it("requires separate reviewer calls and applies the pinned Writing thresholds without publishing metadata", async () => {
  vi.stubEnv("CAPY_AUTHOR_ID", "author");
  vi.stubEnv("CAPY_RESEARCH_PROJECT_ID", "project");
  const report = "Yes. Costs fell.\n---\n# Details";
  const receipt = {
    revision: "a".repeat(40),
    limits: {
      research: { max_reviews: 3, min_score_percent: 90, min_criterion_score: 4 },
      writing: { max_reviews: 4, min_score: 90, max_minor_issues: 3 },
    },
    scores: [5, 5, 5, 4, 4], writingScore: 90, minor: 3, researchRound: 1, writingRound: 1,
    verified: true, format: true, blocking: 0, meaningPreserved: true,
  };
  const read = async (data: unknown, calls = 2) => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ status: "idle", visibility: "private", projectId: "project", authorId: "author" }))
      .mockResolvedValueOnce(Response.json({ items: [
        { source: "user", text: "Tape Writing v1" },
        ...Array(calls).fill({ source: "tool", tool: "execute", calls: [{ tool: "subagent_create" }] }),
        { source: "assistant", text: report + (data ? "\nTAPE_REVIEW " + JSON.stringify(data) : "") },
      ] })));
    return readResearchResult("id");
  };
  expect(await read(receipt)).toEqual({ status: "completed", answer: "Yes. Costs fell.", report });
  expect((await read(receipt, 1)).status).toBe("incomplete");
  expect((await read(null)).status).toBe("incomplete");
  for (const change of [{ scores: [5, 5, 5, 5, 3] }, { scores: [5, 5, 4, 4, 4] },
    { minor: 4 }, { blocking: 1 }, { verified: false }, { writingScore: 89 }, { writingRound: 5 }]) {
    expect((await read({ ...receipt, ...change }, 8)).status).toBe("incomplete");
  }
  receipt.limits.writing.min_score = 95;
  expect((await read(receipt)).status).toBe("incomplete");
});

it("starts only a current saved question for an authorized reader and rejects duplicate submissions", async () => {
  mocks.getCurrentUser.mockResolvedValue({ id: "reader" });
  mocks.getOrCreateWorkspaceForSessionUser.mockResolvedValue({ userId: "reader" });
  mocks.getComposedMeetingForFollowup.mockResolvedValue({ canManage: false });
  const meetingId = "11111111-1111-4111-8111-111111111111";
  const post = (body: object, hash = "current") => POST(new Request("https://example.com/?sourceHash=" + hash, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ meetingId }) });
  mocks.canStartMeetingResearch.mockResolvedValue(false);
  expect((await post({ index: 1 })).status).toBe(403);
  mocks.canStartMeetingResearch.mockResolvedValue(true);
  expect((await post({ index: 1 }, "old")).status).toBe(409);
  expect((await post({ index: 1, question: "override" })).status).toBe(400);
  expect((await post({ index: 2 })).status).toBe(400);
  expect(mocks.startSelectedResearch).not.toHaveBeenCalled();
  mocks.startSelectedResearch.mockResolvedValueOnce(["id"]).mockResolvedValueOnce([]);
  expect((await post({ index: 1 })).status).toBe(202);
  expect(mocks.startSelectedResearch).toHaveBeenCalledWith(meetingId, "current", { question: "Q2" });
  expect((await post({ index: 1 })).status).toBe(409);
});
