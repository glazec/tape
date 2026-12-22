import { beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/meetings/[meetingId]/status/route";

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  workspace: vi.fn(),
  status: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getCurrentUser: mocks.user }));
vi.mock("@/lib/workspace", () => ({
  getOrCreateWorkspaceForSessionUser: mocks.workspace,
}));
vi.mock("@/lib/meeting-queries", () => ({
  getMeetingRefreshStatus: mocks.status,
}));

const meetingId = "30000000-0000-4000-8000-000000000001";
const request = (id = meetingId) =>
  GET(new Request("https://example.org"), {
    params: Promise.resolve({ meetingId: id }),
  });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.user.mockResolvedValue({ id: "user" });
  mocks.workspace.mockResolvedValue({ userId: "user", teamId: "team" });
});

it("rejects anonymous and invalid requests before reading meeting status", async () => {
  mocks.user.mockResolvedValueOnce(null);
  expect((await request()).status).toBe(401);
  expect((await request("bad")).status).toBe(404);
  expect(mocks.status).not.toHaveBeenCalled();
});

it("hides inaccessible meetings and never caches status", async () => {
  expect((await request()).status).toBe(404);
  mocks.status.mockResolvedValue({ meetingStatus: "processing" });
  const response = await request();
  expect(mocks.status).toHaveBeenCalledWith(
    { userId: "user", teamId: "team" },
    meetingId,
  );
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  expect(await response.json()).toEqual({ meetingStatus: "processing" });
});
