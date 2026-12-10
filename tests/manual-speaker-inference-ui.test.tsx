// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { MeetingViewTabs } from "@/components/meeting-view-tabs";
import {
  TranscriptViewer,
  type TranscriptSegment,
} from "@/components/transcript-viewer";
import {
  isEligibleForManualSpeakerInference,
  MANUAL_SPEAKER_INFERENCE_POLL_MS,
} from "@/components/use-manual-speaker-inference-status";

const unlabeledManualSegments: TranscriptSegment[] = [
  {
    id: "seg-1",
    speaker: "Speaker 1",
    sourceSpeaker: "Speaker 1",
    personId: null,
    speakerRevision: 0,
    startMs: 0,
    endMs: null,
    text: "Thanks for joining. Ready to walk through the launch plan?",
  },
];

const splitInferredSegments: TranscriptSegment[] = [
  {
    id: "seg-a",
    speaker: "Speaker A · AI inferred",
    sourceSpeaker: "Speaker A · AI inferred",
    meetingSpeakerId: "spk-a",
    personId: null,
    speakerRevision: 0,
    startMs: 0,
    endMs: null,
    text: "Thanks for joining.",
  },
  {
    id: "seg-b",
    speaker: "Speaker B · AI inferred",
    sourceSpeaker: "Speaker B · AI inferred",
    meetingSpeakerId: "spk-b",
    personId: null,
    speakerRevision: 0,
    startMs: 0,
    endMs: null,
    text: "Ready to walk through the launch plan?",
  },
];

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("manual transcript speaker inference progress UI", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    refresh.mockReset();
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("does not show a spinner based solely on generic Speaker 1 and stops when status is null", async () => {
    let resolveCheck!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveCheck = resolve;
        }),
    );

    render(
      <TranscriptViewer
        meetingId="meeting-1"
        navigationMeetingId="meeting-1"
        segments={unlabeledManualSegments}
        translationMeetingId="meeting-1"
      />,
    );

    expect(screen.queryByText("Identifying speakers…")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      "/api/meetings/meeting-1/uploads/transcript",
      expect.objectContaining({ cache: "no-store" }),
    );

    resolveCheck(Response.json({ speakerInferenceStatus: null }));
    await flushMicrotasks();

    expect(screen.queryByText("Identifying speakers…")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(refresh).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS * 3);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("polls while recognizing, refreshes once on completion, and preserves the Transcript tab", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        Response.json({ speakerInferenceStatus: "recognizing" }),
      )
      .mockResolvedValueOnce(
        Response.json({ speakerInferenceStatus: "recognizing" }),
      )
      .mockResolvedValueOnce(
        Response.json({ speakerInferenceStatus: "completed" }),
      );

    const view = render(
      <MeetingViewTabs
        initialView="notes"
        notes={<p>Notes panel</p>}
        transcript={
          <TranscriptViewer
            meetingId="meeting/1"
            navigationMeetingId="meeting/1"
            segments={unlabeledManualSegments}
            translationMeetingId="meeting/1"
          />
        }
      />,
    );

    // Switch to the Transcript tab (as a user reviewing a newly uploaded transcript would).
    fireEvent.click(screen.getByRole("tab", { name: "Transcript" }));
    expect(
      screen.getByRole("tab", { name: "Transcript" }).getAttribute("aria-selected"),
    ).toBe("true");

    await flushMicrotasks();

    expect(screen.getByRole("status").textContent).toContain(
      "Identifying speakers…",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      "/api/meetings/meeting%2F1/uploads/transcript",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(refresh).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status").textContent).toContain(
      "Identifying speakers…",
    );
    expect(refresh).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS);
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(screen.queryByText("Identifying speakers…")).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);

    // Server refresh delivers the newly split segments in place.
    view.rerender(
      <MeetingViewTabs
        initialView="notes"
        notes={<p>Notes panel</p>}
        transcript={
          <TranscriptViewer
            meetingId="meeting/1"
            navigationMeetingId="meeting/1"
            segments={splitInferredSegments}
            translationMeetingId="meeting/1"
          />
        }
      />,
    );

    expect(
      screen.getByRole("tab", { name: "Transcript" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(screen.getAllByText("Speaker A · AI inferred").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Speaker B · AI inferred").length).toBeGreaterThanOrEqual(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS * 3);
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes stale original segments once if recognition completes before the first check", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ speakerInferenceStatus: "completed" }),
    );

    render(
      <TranscriptViewer
        meetingId="meeting-done"
        segments={unlabeledManualSegments}
      />,
    );
    await flushMicrotasks();

    expect(screen.queryByRole("status")).toBeNull();
    expect(refresh).toHaveBeenCalledOnce();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS * 3);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("checks status for a single generic label other than Speaker 1", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ speakerInferenceStatus: "recognizing" }));
    render(<TranscriptViewer meetingId="meeting-generic" segments={[
      { ...unlabeledManualSegments[0]!, speaker: "Speaker 2", sourceSpeaker: "Speaker 2" },
    ]} />);
    await flushMicrotasks();
    expect(screen.getByText("Identifying speakers…")).toBeTruthy();
  });

  it("surfaces a simple failure indication for failed status for managers and read-only readers without polling further", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ speakerInferenceStatus: "failed" }),
    );

    const managerView = render(
      <TranscriptViewer
        meetingId="meeting-failed"
        segments={unlabeledManualSegments}
      />,
    );
    await flushMicrotasks();

    expect(screen.getByRole("status").textContent).toBe(
      "Could not identify speakers automatically. You can rename speakers manually.",
    );
    expect(refresh).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS * 2);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    managerView.unmount();

    // Authorized read-only shared reader: meetingId is null, translation/navigation IDs are present.
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ speakerInferenceStatus: "failed" }),
    );

    render(
      <TranscriptViewer
        meetingId={null}
        navigationMeetingId="meeting-failed"
        segments={unlabeledManualSegments}
        translationMeetingId="meeting-failed"
      />,
    );
    await flushMicrotasks();

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status").textContent).toBe(
      "Could not identify speakers automatically.",
    );
  });

  it("transitions cleanly from recognizing to failed without refreshing", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        Response.json({ speakerInferenceStatus: "recognizing" }),
      )
      .mockResolvedValueOnce(
        Response.json({ speakerInferenceStatus: "failed" }),
      );

    render(
      <TranscriptViewer
        meetingId="meeting-flaky"
        segments={unlabeledManualSegments}
      />,
    );
    await flushMicrotasks();
    expect(screen.getByRole("status").textContent).toContain(
      "Identifying speakers…",
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS);
    });

    expect(screen.queryByText("Identifying speakers…")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain(
      "Could not identify speakers automatically.",
    );
    expect(refresh).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS * 2);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not show a failure indication on HTTP errors or network failures", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 500 }));

    render(
      <TranscriptViewer
        meetingId="meeting-err"
        segments={unlabeledManualSegments}
      />,
    );
    await flushMicrotasks();

    expect(screen.queryByRole("status")).toBeNull();
    expect(refresh).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS * 2);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("skips polling for ineligible viewer contexts", () => {
    expect(isEligibleForManualSpeakerInference(null, unlabeledManualSegments)).toBe(false);
    expect(isEligibleForManualSpeakerInference("m1", [])).toBe(false);
    expect(isEligibleForManualSpeakerInference("m1", splitInferredSegments)).toBe(false);
    expect(
      isEligibleForManualSpeakerInference("m1", [
        ...unlabeledManualSegments,
        { id: "seg-2", speaker: "Speaker 2", startMs: 1000, endMs: null, text: "Hi" },
      ]),
    ).toBe(false);
    expect(
      isEligibleForManualSpeakerInference("m1", [
        { ...unlabeledManualSegments[0]!, speakerRevision: 1 },
      ]),
    ).toBe(false);
    expect(
      isEligibleForManualSpeakerInference("m1", [
        { ...unlabeledManualSegments[0]!, personId: "person-1" },
      ]),
    ).toBe(false);
    expect(
      isEligibleForManualSpeakerInference("m1", [
        { ...unlabeledManualSegments[0]!, emotionLabel: "neutral" },
      ]),
    ).toBe(false);

    render(
      <TranscriptViewer
        meetingId="meeting-ineligible"
        segments={splitInferredSegments}
      />,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("aborts stale requests and resets status on meetingId change and unmount", async () => {
    let resolveMeetingA!: (value: Response) => void;
    let signalA: AbortSignal | undefined;
    let resolveMeetingB!: (value: Response) => void;

    vi.mocked(fetch)
      .mockImplementationOnce((_url, init) => {
        signalA = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveMeetingA = resolve;
        });
      })
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveMeetingB = resolve;
          }),
      );

    const view = render(
      <TranscriptViewer
        meetingId="meeting-a"
        segments={unlabeledManualSegments}
      />,
    );

    expect(fetch).toHaveBeenCalledTimes(1);

    // Switch to a different meeting before meeting-a's response arrives.
    view.rerender(
      <TranscriptViewer
        meetingId="meeting-b"
        segments={unlabeledManualSegments}
      />,
    );

    expect(signalA?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/meetings/meeting-b/uploads/transcript",
      expect.objectContaining({ cache: "no-store" }),
    );

    // Stale response from meeting-a must be ignored.
    resolveMeetingA(Response.json({ speakerInferenceStatus: "recognizing" }));
    await flushMicrotasks();
    expect(screen.queryByRole("status")).toBeNull();

    // Meeting-b enters recognizing, then unmounts before its next poll completes.
    resolveMeetingB(Response.json({ speakerInferenceStatus: "recognizing" }));
    await flushMicrotasks();
    expect(screen.getByRole("status").textContent).toContain(
      "Identifying speakers…",
    );

    let resolveLateCompleted!: (value: Response) => void;
    let signalB2: AbortSignal | undefined;
    vi.mocked(fetch).mockImplementationOnce((_url, init) => {
      signalB2 = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveLateCompleted = resolve;
      });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS);
    });
    expect(fetch).toHaveBeenCalledTimes(3);

    view.unmount();
    expect(signalB2?.aborted).toBe(true);

    resolveLateCompleted(Response.json({ speakerInferenceStatus: "completed" }));
    await flushMicrotasks();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("retries transient 5xx responses while recognizing and stops cleanly if errors persist", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        Response.json({ speakerInferenceStatus: "recognizing" }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        Response.json({ speakerInferenceStatus: "completed" }),
      );

    render(
      <TranscriptViewer
        meetingId="meeting-retry"
        segments={unlabeledManualSegments}
      />,
    );
    await flushMicrotasks();
    expect(screen.getByRole("status").textContent).toContain(
      "Identifying speakers…",
    );

    // Transient 503 keeps the recognizing indicator and schedules a retry.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status").textContent).toContain(
      "Identifying speakers…",
    );

    // Recovery to completed refreshes once and stops.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS);
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole("status")).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("stops cleanly after repeated transient errors without showing a false failure indication", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        Response.json({ speakerInferenceStatus: "recognizing" }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));

    render(
      <TranscriptViewer
        meetingId="meeting-down"
        segments={unlabeledManualSegments}
      />,
    );
    await flushMicrotasks();
    expect(screen.getByRole("status").textContent).toContain(
      "Identifying speakers…",
    );

    for (let attempt = 0; attempt < 4; attempt += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS);
      });
    }

    expect(fetch).toHaveBeenCalledTimes(5);
    expect(screen.queryByRole("status")).toBeNull();
    expect(refresh).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANUAL_SPEAKER_INFERENCE_POLL_MS * 3);
    });
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});
