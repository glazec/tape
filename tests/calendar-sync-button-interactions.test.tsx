// @vitest-environment happy-dom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { refresh, replace } = vi.hoisted(() => ({ refresh: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, replace }) }));

import { CalendarSyncButton } from "@/components/calendar-sync-button";

describe("CalendarSyncButton interactions", () => {
  beforeEach(() => {
    refresh.mockReset();
    replace.mockReset();
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("syncs manually and refreshes the dashboard", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response({ syncedEventCount: 2 }));
    render(<CalendarSyncButton />);
    fireEvent.click(screen.getByRole("button", { name: "Sync calendar" }));
    expect(await screen.findByText("Captured 2 upcoming calendar events.")).toBeTruthy();
    expect(refresh).toHaveBeenCalled();
  });

  it("syncs only the selected connected email", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response({ syncedEventCount: 2 }));
    render(<CalendarSyncButton connectionId="account-two" teamId="company" />);
    fireEvent.click(screen.getByRole("button", { name: "Sync calendar" }));
    expect(await screen.findByText("Captured 2 upcoming calendar events.")).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith("/api/calendar/sync", expect.objectContaining({
      body: JSON.stringify({ autoJoinEnabled: true, connectionId: "account-two", teamId: "company" }),
    }));
  });

  it("disconnects only the selected connected email", async () => {
    vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
    vi.mocked(fetch).mockResolvedValueOnce(response({ disconnected: true }));
    render(<CalendarSyncButton connectionId="account-two" teamId="company" />);
    openDisconnect();
    expect(await screen.findByText(/Existing meeting transcripts were kept/)).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith("/api/calendar/disconnect", expect.objectContaining({
      body: JSON.stringify({ connectionId: "account-two", teamId: "company" }),
    }));
  });

  it("auto syncs once and removes the OAuth query through replace", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response({ failedEventCount: 1, syncedEventCount: 1 }));
    const { rerender } = render(<CalendarSyncButton autoSync />);
    expect(await screen.findByText(/1 event needs review/)).toBeTruthy();
    expect(replace).toHaveBeenCalledWith("/dashboard");
    rerender(<CalendarSyncButton autoSync />);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps account failures visible even when every returned event synced", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response({
      failedAccounts: [{ accountEmail: "work@example.com", reconnect: false }],
      failedEventCount: 0, syncedEventCount: 2, historyRepairQueued: true,
    }));
    render(<CalendarSyncButton autoSync multipleAccounts />);
    const warning = await screen.findByRole("alert");
    expect(warning.textContent).toContain("work@example.com");
    expect(warning.textContent).toContain("after retry");
    expect(warning.textContent).toContain("Captured 2");
    expect(screen.getByRole("link", { name: "Manage accounts" }).getAttribute("href")).toBe("/settings/team#connected-accounts");
    expect(replace).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();

    vi.mocked(fetch).mockResolvedValueOnce(response({ syncedEventCount: 3 }));
    fireEvent.click(screen.getByRole("button", { name: "Sync calendar" }));
    expect(await screen.findByText("Captured 3 upcoming calendar events.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(replace).toHaveBeenCalledWith("/dashboard");
  });

  it("offers reconnection when calendar access expired", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response({ reconnect: true }, 409));
    render(<CalendarSyncButton />);
    fireEvent.click(screen.getByRole("button", { name: "Sync calendar" }));
    expect(await screen.findByText(/Calendar access expired/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect calendar" })).toBeTruthy();
  });

  it("reports sync network failures", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("network"));
    render(<CalendarSyncButton />);
    fireEvent.click(screen.getByRole("button", { name: "Sync calendar" }));
    expect(await screen.findByText(/could not be captured/)).toBeTruthy();
  });

  it("disconnects after confirmation and reports service failures", async () => {
    vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
    vi.mocked(fetch).mockResolvedValueOnce(response({}));
    const { unmount } = render(<CalendarSyncButton />);
    openDisconnect();
    expect(await screen.findByText(/Existing meeting transcripts were kept/)).toBeTruthy();
    expect(refresh).toHaveBeenCalled();
    unmount();

    vi.mocked(fetch).mockReset().mockResolvedValueOnce(response({}, 500));
    render(<CalendarSyncButton />);
    openDisconnect();
    expect(await screen.findByText("Calendar could not be disconnected.")).toBeTruthy();
  });

  it("does not disconnect when confirmation is declined", async () => {
    vi.stubGlobal("confirm", vi.fn().mockReturnValue(false));
    render(<CalendarSyncButton />);
    openDisconnect();
    await waitFor(() => expect(fetch).not.toHaveBeenCalled());
  });
});

function openDisconnect() {
  fireEvent.click(screen.getByRole("button", { name: "Calendar options" }));
  fireEvent.click(screen.getByText("Disconnect calendar"));
}

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
