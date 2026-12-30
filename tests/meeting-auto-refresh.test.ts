// @vitest-environment happy-dom
import capture from "../formal/capture.json";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));

import {
  MeetingAutoRefresh,
  shouldAutoRefreshMeeting,
} from "@/components/meeting-auto-refresh";
import { buildMeetingLiveRevision } from "@/lib/meeting-live-revision";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  mocks.refresh.mockReset();
});

describe("shouldAutoRefreshMeeting", () => {
  it("polls while a transcript is still processing and empty", () => {
    expect(
      shouldAutoRefreshMeeting({
        meetingStatus: "processing",
        segmentCount: 0,
        transcriptJobStatus: "running",
      }),
    ).toBe(true);
  });

  it("keeps polling after partial transcript segments are available", () => {
    expect(
      shouldAutoRefreshMeeting({
        meetingStatus: "processing",
        segmentCount: 3,
        transcriptJobStatus: "running",
      }),
    ).toBe(true);
  });

  it("polls while translation is active after transcript segments exist", () => {
    expect(
      shouldAutoRefreshMeeting({
        meetingStatus: "ready",
        segmentCount: 3,
        transcriptJobStatus: "completed",
        translationStatus: "running",
      }),
    ).toBe(true);
  });

  it("polls during live activity on a missed meeting", () => {
    expect(
      shouldAutoRefreshMeeting({
        hasLiveActivity: true,
        meetingStatus: "missed",
        segmentCount: 0,
        transcriptJobStatus: null,
      }),
    ).toBe(true);
  });

  it("does not poll terminal statuses", () => {
    expect(
      shouldAutoRefreshMeeting({
        meetingStatus: "failed",
        segmentCount: 0,
        transcriptJobStatus: "failed",
      }),
    ).toBe(false);
  });

  it("does not poll missed bot joins", () => {
    expect(
      shouldAutoRefreshMeeting({
        meetingStatus: "missed",
        segmentCount: 0,
        transcriptJobStatus: null,
      }),
    ).toBe(false);
  });
});

describe("MeetingAutoRefresh polling transitions", () => {
  const base = {
    meetingId: "primary",
    updatedAt: "2026-12-30T10:00:00.000Z",
    segmentCount: 0,
    transcriptJobStatus: null,
  };
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(5000); });

  it("ignores transient errors, rechecks access on denial and stops after unmount", async () => {
    vi.useFakeTimers();
    const { pollMeetingStatus } = await import("@/lib/poll-meeting-status");
    const fetchStatus = vi.fn();
    vi.stubGlobal("fetch", fetchStatus);
    const changed = vi.fn();
    const stop = pollMeetingStatus("primary", 5000, changed, mocks.refresh);
    for (const status of [503, 401, 403, 404]) {
      fetchStatus.mockResolvedValueOnce(new Response(null, { status }));
      await tick();
      expect(mocks.refresh).toHaveBeenCalledTimes(status === 503 ? 0 : 1);
      mocks.refresh.mockClear();
    }
    stop();
    await tick();
    expect(fetchStatus).toHaveBeenCalledTimes(4);
    expect(changed).not.toHaveBeenCalled();
  });

  it.each(capture.stalled)("recovers a hung request at $elapsed seconds, recent=$recent", async row => {
    vi.useFakeTimers();
    const { pollMeetingStatus } = await import("@/lib/poll-meeting-status");
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      signals.push(init.signal!);
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal("fetch", fetchMock);
    // Hold the first request open, then deliver a single tick at the model time.
    const stop = pollMeetingStatus("primary", 5000, () => true, mocks.refresh,
      Date.now() + (row.recent ? 120_000 : 6000));
    try {
      await vi.advanceTimersByTimeAsync(5000);
      vi.setSystemTime(Date.now() + (row.elapsed - 5) * 1000);
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchMock).toHaveBeenCalledTimes(row.due ? 2 : 1);
      expect(signals[0].aborted).toBe(row.elapsed >= 15);
    } finally {
      stop();
    }
  });

  it("ignores late responses and retains the replacement request", async () => {
    vi.useFakeTimers();
    const { pollMeetingStatus } = await import("@/lib/poll-meeting-status");
    const first = Promise.withResolvers<Response>();
    const next = Promise.withResolvers<Response>();
    const fetchMock = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    vi.stubGlobal("fetch", fetchMock);
    const stop = pollMeetingStatus("primary", 5000, () => true, mocks.refresh);
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      first.resolve(new Response("{}", { status: 200 }));
      await vi.advanceTimersByTimeAsync(5000);
      expect(mocks.refresh).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      next.resolve(new Response("{}", { status: 200 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.refresh).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it.each(capture.ticks)("matches Lean tick at $elapsed seconds, recent=$recent, visible=$visible", async row => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(!row.visible);
    const fetchMock = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal("fetch", fetchMock);
    const { pollMeetingStatus } = await import("@/lib/poll-meeting-status");
    const stop = pollMeetingStatus("primary", row.elapsed * 1000, () => false, mocks.refresh,
      Date.now() + (row.recent ? 120_000 : 0));
    try {
      await vi.advanceTimersByTimeAsync(row.elapsed * 1000);
      expect(fetchMock).toHaveBeenCalledTimes(row.due ? 1 : 0);
    } finally {
      stop();
      hidden.mockRestore();
    }
  });

  it.each(["missed", "failed", "ready"] as const)("detects local capture on %s, then slows polling after expiry", async (meetingStatus) => {
    vi.useFakeTimers();
    const props = { ...base, meetingStatus, liveRevision: "idle", watchLiveRecordingUntil: Date.now() + 11000 };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, json: async () => ({ ...props, liveRevision: "started" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const view = render(createElement(MeetingAutoRefresh, props));
    await tick();
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    view.rerender(createElement(MeetingAutoRefresh, { ...props, liveRevision: "started", hasLiveActivity: true }));
    await tick();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    view.rerender(createElement(MeetingAutoRefresh, props));
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("slows an idle watch without requiring a rerender", async () => {
    vi.useFakeTimers();
    const props = { ...base, meetingStatus: "ready" as const, watchLiveRecordingUntil: Date.now() + 10000 };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => props });
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(MeetingAutoRefresh, props));
    await tick();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("detects a new capture on an old meeting within one visible minute", async () => {
    vi.useFakeTimers();
    const props = { ...base, meetingStatus: "ready" as const, liveRevision: "idle", watchLiveRecordingUntil: Date.now() - 1 };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...props, liveRevision: "started" }) });
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(MeetingAutoRefresh, props));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes once per recorder joining or leaving across parts, regardless of part order", async () => {
    vi.useFakeTimers();
    const primary = { id: "primary", status: "ready", activeLocalRecorders: [{ userId: "u1" }] };
    const source = { id: "source", status: "failed", botState: "joining" };
    const one = buildMeetingLiveRevision([primary, source]);
    const two = buildMeetingLiveRevision([primary, { ...source, activeLocalRecorders: [{ userId: "u2" }] }]);
    const props = { ...base, meetingStatus: "ready" as const, hasLiveActivity: true, botState: null };
    let liveRevision = buildMeetingLiveRevision([source, primary]);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ...props, liveRevision }) })));
    const view = render(createElement(MeetingAutoRefresh, { ...props, liveRevision: one }));
    await tick();
    expect(mocks.refresh).not.toHaveBeenCalled();
    liveRevision = two;
    await tick();
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    view.rerender(createElement(MeetingAutoRefresh, { ...props, liveRevision: two }));
    await tick();
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    liveRevision = one;
    await tick();
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps polling a ready primary while a continuation bot joins", async () => {
    vi.useFakeTimers();
    const revision = (botState: string) => buildMeetingLiveRevision([
      { id: "primary", status: "ready" },
      { id: "source", status: "scheduled", botState, hasRecallBot: true },
    ]);
    const props = { ...base, meetingStatus: "ready" as const, liveRevision: revision("joining"), hasLiveActivity: true };
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true, json: async () => ({ ...props, liveRevision: revision("waiting_room") }),
    })));
    render(createElement(MeetingAutoRefresh, props));
    await tick();
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("does not loop on a child showing a waiting bot or a local fallback", async () => {
    vi.useFakeTimers();
    const props = { ...base, meetingStatus: "scheduled" as const };
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true, json: async () => ({ ...props, meetingStatus: "recording", botState: "joining" }),
    })));
    render(createElement(MeetingAutoRefresh, props));
    await tick();
    await tick();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});
