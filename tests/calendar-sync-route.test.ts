import { afterEach, describe, expect, it, vi } from "vitest";

const {
  send,
  assertCanCreateMeetings,
  getCurrentUser,
  getWorkspace,
  listCalendarAccountsForWorkspace,
  syncRecallCalendarEventsForWorkspace,
} =
  vi.hoisted(() => ({
    send: vi.fn(),
    assertCanCreateMeetings: vi.fn(),
    getCurrentUser: vi.fn(),
    getWorkspace: vi.fn(),
    listCalendarAccountsForWorkspace: vi.fn(),
    syncRecallCalendarEventsForWorkspace: vi.fn(),
  }));

vi.mock("@/inngest/client", () => ({ inngest: { send } }));

class RecallCalendarConnectionError extends Error {}

vi.mock("@/lib/auth", () => ({
  getCurrentUser,
}));

vi.mock("@/lib/workspace", () => ({
  assertCanCreateMeetings,
  getOrCreateWorkspaceForSessionUser: getWorkspace,
}));

vi.mock("@/lib/recall-calendar", () => ({
  RecallCalendarConnectionError,
  listCalendarAccountsForWorkspace,
  syncRecallCalendarEventsForWorkspace,
}));

async function postCalendarSync(body: unknown = { autoJoinEnabled: true }) {
  const { POST } = await import("@/app/api/calendar/sync/route");

  return POST(
    new Request("https://app.example.com/api/calendar/sync", {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
      },
    }),
  );
}

vi.mock("@/lib/organization-workspaces", () => ({ selectOrganizationWorkspace: vi.fn() }));

describe("POST /api/calendar/sync", () => {
  listCalendarAccountsForWorkspace.mockResolvedValue([]);

  afterEach(() => {
    send.mockReset();
    assertCanCreateMeetings.mockReset();
    getCurrentUser.mockReset();
    getWorkspace.mockReset();
    syncRecallCalendarEventsForWorkspace.mockReset();
    listCalendarAccountsForWorkspace.mockReset();
    listCalendarAccountsForWorkspace.mockResolvedValue([]);
    vi.resetModules();
  });

  it("returns 401 when unauthenticated", async () => {
    getCurrentUser.mockResolvedValue(null);

    const response = await postCalendarSync();

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" });
    expect(syncRecallCalendarEventsForWorkspace).not.toHaveBeenCalled();
  });

  it("captures upcoming Recall Calendar events for the authenticated user", async () => {
    const sessionUser = {
      id: "auth_user_123",
      email: "alice@example.com",
      name: null,
    };
    const workspace = {
      userId: "11111111-1111-4111-8111-111111111111",
      teamId: "22222222-2222-4222-8222-222222222222",
      domain: "example.com",
    };

    getCurrentUser.mockResolvedValue(sessionUser);
    getWorkspace.mockResolvedValue(workspace);
    assertCanCreateMeetings.mockResolvedValue(undefined);
    syncRecallCalendarEventsForWorkspace.mockResolvedValue({
      connectionId: "33333333-3333-4333-8333-333333333333",
      syncedEventCount: 2,
    });

    const response = await postCalendarSync({ autoJoinEnabled: true });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      historyRepairQueued: true,
      connectionId: "33333333-3333-4333-8333-333333333333",
      syncedEventCount: 2,
    });
    expect(send).toHaveBeenCalledWith({ name: "calendar/history.repair", data: {
      connectionId: "33333333-3333-4333-8333-333333333333",
      teamId: workspace.teamId, userId: workspace.userId, requestedAt: expect.any(String),
    } });
    expect(syncRecallCalendarEventsForWorkspace).toHaveBeenCalledWith({
      workspace,
      autoJoinEnabled: true,
    });
  });

  it("syncs every connected account when none is named", async () => {
    const workspace = {
      userId: "11111111-1111-4111-8111-111111111111",
      teamId: "22222222-2222-4222-8222-222222222222",
      domain: "example.com",
    };
    const first = "33333333-3333-4333-8333-333333333333";
    const second = "44444444-4444-4444-8444-444444444444";

    getCurrentUser.mockResolvedValue({ id: "auth_user_123", email: "alice@example.com", name: null });
    getWorkspace.mockResolvedValue(workspace);
    assertCanCreateMeetings.mockResolvedValue(undefined);
    listCalendarAccountsForWorkspace.mockResolvedValue([{ id: first }, { id: second, accountEmail: "work@example.com" }]);
    syncRecallCalendarEventsForWorkspace
      .mockResolvedValueOnce({ connectionId: first, failedEventCount: 0, syncedEventCount: 5 })
      .mockRejectedValue(new Error("Recall unavailable"));

    const response = await postCalendarSync({ autoJoinEnabled: true });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      connectionId: first,
      failedAccounts: [{ accountEmail: "work@example.com", reconnect: false }],
      failedEventCount: 0,
      syncedEventCount: 5,
      historyRepairQueued: true,
    });
    expect(syncRecallCalendarEventsForWorkspace).toHaveBeenCalledWith({ workspace, autoJoinEnabled: true, connectionId: second });
    expect(syncRecallCalendarEventsForWorkspace.mock.calls.map(([input]) => input.connectionId)).toEqual([first, second, second]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("counts a recovered account once and skips retry for lost access", async () => {
    getCurrentUser.mockResolvedValue({ id: "auth-user" });
    getWorkspace.mockResolvedValue({ teamId: "team", userId: "user" });
    listCalendarAccountsForWorkspace.mockResolvedValue([
      { id: "a" }, { id: "b", accountEmail: "lost@example.com" }, { id: "c" },
    ]);
    syncRecallCalendarEventsForWorkspace
      .mockRejectedValueOnce(new Error("network"))
      .mockRejectedValueOnce(new RecallCalendarConnectionError())
      .mockResolvedValueOnce({ connectionId: "c", syncedEventCount: 3, failedEventCount: 1 })
      .mockResolvedValueOnce({ connectionId: "a", syncedEventCount: 2, failedEventCount: 0 });
    const response = await postCalendarSync({ autoJoinEnabled: false });
    expect(await response.json()).toMatchObject({
      syncedEventCount: 5, failedEventCount: 1,
      failedAccounts: [{ accountEmail: "lost@example.com", reconnect: true }],
    });
    expect(syncRecallCalendarEventsForWorkspace.mock.calls.map(([input]) => input.connectionId)).toEqual(["a", "b", "c", "a"]);
    expect(send.mock.calls.map(([event]) => event.data.connectionId)).toEqual(["c", "a"]);
  });

  it("does not claim history is queued when the job dispatch fails", async () => {
    getCurrentUser.mockResolvedValue({ id: "auth-user", email: "alice@example.com" });
    getWorkspace.mockResolvedValue({ userId: "11111111-1111-4111-8111-111111111111", teamId: "22222222-2222-4222-8222-222222222222" });
    syncRecallCalendarEventsForWorkspace.mockResolvedValue({ connectionId: "33333333-3333-4333-8333-333333333333", syncedEventCount: 2 });
    send.mockRejectedValue(new Error("Queue unavailable"));
    const response = await postCalendarSync();
    expect(response.status).toBe(502);
    expect(await response.json()).not.toHaveProperty("historyRepairQueued");
  });

  it("returns a reconnect signal when calendar access is missing", async () => {
    const sessionUser = {
      id: "auth_user_123",
      email: "alice@example.com",
      name: null,
    };
    const workspace = {
      userId: "11111111-1111-4111-8111-111111111111",
      teamId: "22222222-2222-4222-8222-222222222222",
      domain: "example.com",
    };

    getCurrentUser.mockResolvedValue(sessionUser);
    getWorkspace.mockResolvedValue(workspace);
    assertCanCreateMeetings.mockResolvedValue(undefined);
    syncRecallCalendarEventsForWorkspace.mockRejectedValue(
      new RecallCalendarConnectionError(),
    );

    const response = await postCalendarSync({ autoJoinEnabled: true });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "Calendar is not connected",
      reconnect: true,
    });
  });

  it("rejects shared only users before syncing Recall Calendar", async () => {
    const { SharedOnlyAccessError } = await import("@/lib/access-errors");
    const sessionUser = {
      id: "auth_user_123",
      email: "reader@partner.com",
      name: null,
    };
    const workspace = {
      userId: "11111111-1111-4111-8111-111111111111",
      teamId: "22222222-2222-4222-8222-222222222222",
      domain: "partner.com",
      canCreateMeetings: false,
    };

    getCurrentUser.mockResolvedValue(sessionUser);
    getWorkspace.mockResolvedValue(workspace);
    assertCanCreateMeetings.mockRejectedValue(new SharedOnlyAccessError());

    const response = await postCalendarSync({ autoJoinEnabled: true });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Shared users cannot add meetings",
    });
    expect(syncRecallCalendarEventsForWorkspace).not.toHaveBeenCalled();
  });
});
