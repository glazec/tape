import { beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE, GET, POST } from "@/app/api/meetings/[meetingId]/related/route";

const mocks = vi.hoisted(() => ({
  currentUser: vi.fn(),
  workspace: vi.fn(),
  canEdit: vi.fn(),
  options: vi.fn(),
  add: vi.fn(),
  bridge: vi.fn(),
  remove: vi.fn(),
  list: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getCurrentUser: mocks.currentUser }));
vi.mock("@/lib/workspace", () => ({ getOrCreateWorkspaceForSessionUser: mocks.workspace }));
vi.mock("@/lib/meeting-queries", () => ({ listMeetingDetailRelatedMeetingsForWorkspace: mocks.list }));
vi.mock("@/lib/meeting-relations", () => ({
  MeetingRelationError: class extends Error {},
  canEditMeetingRelations: mocks.canEdit,
  listRelatedMeetingPickerOptions: mocks.options,
  addMeetingToRelatedGroup: mocks.add,
  bridgeSeriesToRelatedGroup: mocks.bridge,
  kickMeetingFromRelatedGroup: mocks.remove,
}));

const meetingId = "30000000-0000-4000-8000-000000000001";
const targetMeetingId = "30000000-0000-4000-8000-000000000002";
const url = `http://localhost/api/meetings/${meetingId}/related`;
const workspace = { userId: "user", teamId: "team", domain: "example.test" };
const context = { params: Promise.resolve({ meetingId }) };

function mutation(method: "POST" | "DELETE", body: unknown) {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("related meetings route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.currentUser.mockResolvedValue({ email: "user@example.test" });
    mocks.workspace.mockResolvedValue(workspace);
    mocks.canEdit.mockResolvedValue(true);
    mocks.options.mockResolvedValue({ meetings: [], series: [] });
    mocks.list.mockResolvedValue([{ id: targetMeetingId }]);
  });

  it("denies search and edits for a reader without edit access", async () => {
    mocks.canEdit.mockResolvedValue(false);
    expect((await GET(new Request(url), context)).status).toBe(403);
    expect((await POST(mutation("POST", { kind: "meeting", targetMeetingId }), context)).status).toBe(403);
    expect((await DELETE(mutation("DELETE", { targetMeetingId }), context)).status).toBe(403);
    expect(mocks.options).not.toHaveBeenCalled();
    expect(mocks.add).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("uses the authenticated workspace for search and each relation edit", async () => {
    const options = await GET(new Request(`${url}?query=Weekly`), context);
    expect(options.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.options).toHaveBeenCalledWith(workspace, meetingId, "Weekly");

    const added = await POST(mutation("POST", { kind: "meeting", targetMeetingId }), context);
    expect(await added.json()).toEqual({ updated: true, relatedMeetings: [{ id: targetMeetingId }] });
    expect(mocks.add).toHaveBeenCalledWith(workspace, meetingId, targetMeetingId);
    expect(mocks.bridge).not.toHaveBeenCalled();

    expect((await POST(mutation("POST", { kind: "series", representativeMeetingId: targetMeetingId }), context)).status).toBe(200);
    expect(mocks.bridge).toHaveBeenCalledWith(workspace, meetingId, targetMeetingId);
    expect((await DELETE(mutation("DELETE", { targetMeetingId }), context)).status).toBe(200);
    expect(mocks.remove).toHaveBeenCalledWith(workspace, meetingId, targetMeetingId);
  });

  it("rejects picker keys supplied by the caller", async () => {
    const response = await POST(mutation("POST", {
      kind: "series",
      representativeMeetingId: targetMeetingId,
      seriesKeys: ["calendar:other"],
    }), context);
    expect(response.status).toBe(400);
    expect(mocks.bridge).not.toHaveBeenCalled();
  });
});
