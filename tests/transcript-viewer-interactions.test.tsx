// @vitest-environment happy-dom

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { TranscriptViewer, type TranscriptSegment } from "@/components/transcript-viewer";
import { MeetingFollowup } from "@/components/meeting-followup";
import { SPEAKER_LABELS_CHANGED } from "@/lib/meeting-connections";

const segments: TranscriptSegment[] = [
  { id: "seg_1", speaker: "Speaker 1", startMs: 0, endMs: 30_000, text: "raw opening words", polishedText: "Polished opening words", translatedText: "开场白", emotionLabel: "hard" },
  { id: "seg_2", speaker: "Speaker 2", startMs: 30_000, endMs: 60_000, text: "second speaker has enough words for a useful pace chart", emotionLabel: "chill" },
];

const visualAssets = [
  { id: "image_1", capturedAt: null, timestampMs: 5_000, url: "/images/one" },
  { id: "image_2", capturedAt: null, timestampMs: 40_000, url: "/images/two" },
];

describe("TranscriptViewer interactions", () => {
  beforeEach(() => {
    refresh.mockReset();
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(1);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  });

  afterEach(() => {
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(window, "requestIdleCallback", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(window, "cancelIdleCallback", {
      configurable: true,
      value: undefined,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps the same audio element and shows new translations when refreshed segments arrive", () => {
    const untranslated = segments.map((segment) => ({ ...segment, polishedText: null, translatedText: null }));
    const props = { audioUrl: "/api/meetings/m/audio?proxy=1", preferredTranslationLanguage: "zh-CN" as const };
    const { rerender } = render(<TranscriptViewer {...props} segments={untranslated} />);
    const audio = document.querySelector("audio");
    expect(audio).toBeTruthy();
    expect(screen.queryByText("开场白")).toBeNull();

    rerender(<TranscriptViewer {...props} segments={segments} />);

    expect(document.querySelector("audio")).toBe(audio);
    expect(screen.getByText("开场白")).toBeTruthy();
  });

  it("keeps every cited source target when duplicate transcript lines collapse", () => {
    render(<TranscriptViewer segments={[segments[0], { ...segments[0], id: "duplicate-source" }]} />);
    expect(document.getElementById("duplicate-source")).toBeTruthy();
    expect(document.getElementById("seg_1")).toBeTruthy();
    expect(document.querySelectorAll("[data-transcript-word-index=\"0\"]")).toHaveLength(1);
    expect(document.getElementById("seg_1")?.textContent).toContain("Polished opening words");
  });

  it("switches transcript language and text version", async () => {
    render(<TranscriptViewer segments={segments} />);
    expect(document.getElementById("seg_1")?.textContent).toContain("Polished opening words");

    fireEvent.click(screen.getByLabelText("Transcript style"));
    const rawOption = await screen.findByRole("option", { name: "Raw" });
    fireEvent.pointerDown(rawOption, { pointerType: "mouse" });
    fireEvent.click(rawOption);
    await waitFor(() =>
      expect(document.getElementById("seg_1")?.textContent).toContain(
        "raw opening words",
      ),
    );

    fireEvent.click(screen.getByLabelText("Transcript language"));
    const chineseOption = await screen.findByRole("option", {
      name: "Simplified Chinese",
    });
    fireEvent.pointerDown(chineseOption, { pointerType: "mouse" });
    fireEvent.click(chineseOption);
    await waitFor(() =>
      expect(document.getElementById("seg_1")?.textContent).toContain("开场白"),
    );

    fireEvent.click(screen.getByLabelText("Transcript language"));
    const originalOption = await screen.findByRole("option", {
      name: "Original language",
    });
    fireEvent.pointerDown(originalOption, { pointerType: "mouse" });
    fireEvent.click(originalOption);
    await waitFor(() =>
      expect(document.getElementById("seg_1")?.textContent).toContain(
        "Polished opening words",
      ),
    );
  });

  it("validates, saves, scopes, and cancels speaker edits", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 200 }));
    render(
      <TranscriptViewer
        meetingId="meeting/one"
        segments={segments}
        speakerSuggestions={[{ email: "alice@example.com", name: "Alice Smith" }]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit speaker Speaker 1" }));
    const input = screen.getByLabelText("Speaker name");
    await screen.findByRole("option", {
      name: /Alice Smith.*alice@example.com/,
    });
    fireEvent.change(input, { target: { value: "Bob" } });
    expect(
      screen.queryByRole("option", {
        name: /Alice Smith.*alice@example.com/,
      }),
    ).toBeNull();
    expect(
      screen.getByRole("option", { name: /Use as label only/ }),
    ).toBeTruthy();
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save speaker" }));
    expect(await screen.findByText("Add a speaker name.")).toBeTruthy();

    const restoredAliceOption = await screen.findByRole("option", {
      name: /Alice Smith.*alice@example.com/,
    });
    fireEvent.pointerDown(restoredAliceOption, { pointerType: "mouse" });
    fireEvent.click(restoredAliceOption);
    fireEvent.click(screen.getByRole("button", { name: "This line" }));
    fireEvent.click(screen.getByRole("button", { name: "Save speaker" }));
    await waitFor(() =>
      expect(screen.queryByLabelText("Speaker name")).toBeNull(),
    );
    expect(
      screen.getByRole("button", { name: "Edit speaker Alice Smith" }),
    ).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith(
      "/api/meetings/meeting%2Fone/speakers",
      expect.objectContaining({ method: "PATCH" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Rename Speaker 2 everywhere" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel speaker edit" }));
    expect(screen.queryByLabelText("Speaker name")).toBeNull();
  });

  it("keeps the speaker editor open after a failed save", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 500 }));
    render(<TranscriptViewer meetingId="meeting" segments={segments} />);
    fireEvent.click(screen.getByRole("button", { name: "Rename Speaker 1 everywhere" }));
    fireEvent.change(screen.getByLabelText("Speaker name"), { target: { value: "Alice" } });
    fireEvent.click(screen.getByRole("button", { name: "Save speaker" }));
    expect(await screen.findByText("Speaker name could not be saved. Try again.")).toBeTruthy();
    expect(screen.getByLabelText("Speaker name")).toBeTruthy();
  });

  it("updates the connection group only after the speaker save succeeds", async () => {
    let complete!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    render(<>
      <MeetingFollowup canGenerate={false} initialResult={null} meetingId="meeting" meetingTitle="Meeting" meetingStartedAt={null} sourceHash="hash" segments={segments} initialConnections={[{
        kind: "team", name: "Debt team", company: "Citi", title: null,
        context: "Works with the debt team.", relationship: "works_with", speakerSegmentId: "seg_1",
        evidence: [{ segmentId: "seg_1" }],
      }]} />
      <TranscriptViewer meetingId="meeting" segments={segments} />
    </>);
    fireEvent.click(screen.getByRole("button", { name: "Rename Speaker 1 everywhere" }));
    fireEvent.change(screen.getByLabelText("Speaker name"), { target: { value: "Alice" } });
    fireEvent.click(screen.getByRole("button", { name: "Save speaker" }));
    expect(screen.getByRole("heading", { name: "@Speaker 1" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "@Alice" })).toBeNull();
    await act(async () => complete(new Response(null, { status: 500 })));
    expect(screen.getByRole("heading", { name: "@Speaker 1" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "@Alice" })).toBeNull();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 200 }));
    fireEvent.click(screen.getByRole("button", { name: "Save speaker" }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(screen.getByRole("heading", { name: "@Alice" })).toBeTruthy();
  });

  it("submits the typed speaker name when suggestions are visible", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 200 }));
    render(
      <TranscriptViewer
        meetingId="meeting"
        segments={segments}
        speakerSuggestions={[
          { email: "alice@example.com", name: "Alice Smith" },
        ]}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Edit speaker Speaker 1" }),
    );
    const input = screen.getByLabelText("Speaker name");
    fireEvent.change(input, { target: { value: "Alicia" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const [, request] = vi.mocked(fetch).mock.calls[0] ?? [];
    expect(JSON.parse(String(request?.body))).toMatchObject({
      speaker: "Alicia",
    });
  });

  it("publishes only the corrected segment after a line-specific speaker save", async () => {
    const changed = vi.fn();
    window.addEventListener(SPEAKER_LABELS_CHANGED, changed);
    try {
      vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 200 }));
      render(<TranscriptViewer meetingId="meeting" segments={[
        segments[0]!, { ...segments[1]!, speaker: segments[0]!.speaker },
      ]} />);
      fireEvent.click(screen.getAllByRole("button", { name: "Edit speaker Speaker 1" })[0]);
      fireEvent.click(screen.getByRole("button", { name: "This line" }));
      fireEvent.change(screen.getByLabelText("Speaker name"), { target: { value: "Alice" } });
      fireEvent.click(screen.getByRole("button", { name: "Save speaker" }));
      await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
      expect((changed.mock.calls[0][0] as CustomEvent).detail).toEqual([{ id: segments[0]!.id, speaker: "Alice" }]);
      expect(refresh).toHaveBeenCalled();
    } finally {
      window.removeEventListener(SPEAKER_LABELS_CHANGED, changed);
    }
  });

  it("requires explicit identity selection even for literal email labels", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 200 }));
    render(<TranscriptViewer meetingId="meeting" segments={[{ ...segments[0]!, speaker: "yiping@iosf.vc" }]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit speaker yiping@iosf.vc" }));
    expect(screen.queryByRole("checkbox", { name: /Use edited name across this workspace/ })).toBeNull();
    fireEvent.change(screen.getByLabelText("Speaker name"), { target: { value: "Yiping" } });
    fireEvent.click(screen.getByRole("button", { name: "Save speaker" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body))).toMatchObject({ speaker: "Yiping", linkAction: "preserve" });
  });

  it("keeps a typed name when creating a person from a chosen meeting email", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 200 }));
    render(<TranscriptViewer meetingId="meeting" segments={segments} speakerSuggestions={[{ name: "Yiping", email: "yiping@iosf.vc" }, { name: "Yiping", email: "yiping@other.vc" }]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit speaker Speaker 1" }));
    expect(screen.queryByRole("checkbox", { name: /Use edited name across this workspace/ })).toBeNull();
    const choice = await screen.findByRole("option", { name: /Yiping.*yiping@iosf.vc/ });
    fireEvent.pointerDown(choice, { pointerType: "mouse" });
    fireEvent.click(choice);
    fireEvent.change(screen.getByLabelText("Speaker name"), { target: { value: "Yiping Chen" } });
    fireEvent.keyDown(screen.getByLabelText("Speaker name"), { key: "Escape" });
    expect(screen.getByRole("group", { name: "New person Yiping Chen" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save speaker" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body))).toMatchObject({ speaker: "Yiping Chen", participantEmail: "yiping@iosf.vc", linkAction: "create" });
  });

  it("does not infer email from a local part or remember this line corrections", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 200 }));
    const view = render(<TranscriptViewer meetingId="meeting" segments={[{ ...segments[0]!, speaker: "yiping" }]} speakerSuggestions={[{ name: "Yiping", email: "yiping@iosf.vc" }]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit speaker yiping" }));
    expect(screen.queryByRole("checkbox", { name: /Use edited name across this workspace/ })).toBeNull();
    view.unmount();
    render(<TranscriptViewer meetingId="meeting" segments={[{ ...segments[0]!, speaker: "yiping@iosf.vc" }]} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit speaker yiping@iosf.vc" }));
    fireEvent.click(screen.getByRole("button", { name: "This line" }));
    expect(screen.queryByRole("checkbox", { name: /Use edited name across this workspace/ })).toBeNull();
    fireEvent.change(screen.getByLabelText("Speaker name"), { target: { value: "Yiping" } });
    fireEvent.click(screen.getByRole("button", { name: "Save speaker" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const payload = JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body));
    expect(payload.preferredName).toBeUndefined();
    expect(payload.participantEmail).toBeUndefined();
  });

  it("hands off an accepted retry to server progress and restores recovery on failure", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ queued: true }));
    const summary = { hasTranslations: false, status: "failed" as const, totalSegments: 2, translatedSegments: 0 };
    const viewer = (status: "failed" | "running" | "completed") => (
      <TranscriptViewer meetingId="meeting" segments={segments} translationSummary={{ ...summary, status }} />
    );
    const { rerender } = render(viewer("failed"));
    fireEvent.click(screen.getByRole("button", { name: "Retry translation" }));
    expect(await screen.findByText("Translation queued")).toBeTruthy();
    rerender(viewer("failed"));
    expect(screen.getByText(/Waiting for translation to start/)).toBeTruthy();
    rerender(viewer("running"));
    expect(screen.getByText("Translation in progress")).toBeTruthy();
    rerender(viewer("failed"));
    expect(screen.getByRole("button", { name: "Retry translation" })).toBeTruthy();
    rerender(viewer("completed"));
    expect(screen.queryByText(/Translation queued|Translation did not finish/)).toBeNull();
  });

  it("keeps checking an accepted retry but does not hide unchanged failures indefinitely", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ queued: true }));
      const summary = { hasTranslations: false, status: "failed" as const, totalSegments: 2, translatedSegments: 0 };
      render(<TranscriptViewer meetingId="meeting" segments={segments} translationSummary={summary} />);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Retry translation" }));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(refresh).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(85000); });
      expect(screen.getByText(/No translation update yet/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Retry translation" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("queues translation and reports service failures", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 200 }));
    const summary = { hasTranslations: false, status: "failed" as const, totalSegments: 2, translatedSegments: 0 };
    const { unmount } = render(<TranscriptViewer meetingId="meeting" segments={segments} translationSummary={summary} />);
    fireEvent.click(screen.getByRole("button", { name: "Retry translation" }));
    expect(await screen.findByText("Translation queued")).toBeTruthy();
    expect(refresh).toHaveBeenCalled();
    unmount();

    vi.mocked(fetch).mockReset().mockRejectedValueOnce(new Error("network"));
    render(<TranscriptViewer meetingId="meeting" segments={segments} translationSummary={summary} />);
    fireEvent.click(screen.getByRole("button", { name: "Retry translation" }));
    expect(await screen.findByText("Could not start translation.")).toBeTruthy();
  });

  it("opens the overview, navigates the lightbox, and returns focus", async () => {
    render(<TranscriptViewer segments={segments} visualAssets={visualAssets} />);
    const browse = screen.getByRole("button", { name: "Browse all captured images" });
    browse.focus();
    fireEvent.click(browse);
    expect(screen.getByRole("dialog", { name: "Captured image overview" })).toBeTruthy();

    const overview = screen.getByRole("dialog", { name: "Captured image overview" });
    fireEvent.click(within(overview).getByRole("button", { name: "Open image from 0:40" }));
    expect(screen.getByText("2 of 2")).toBeTruthy();
    fireEvent.keyDown(document, { key: "ArrowLeft" });
    expect(await screen.findByText("1 of 2")).toBeTruthy();

    const gallery = screen.getByRole("dialog", { name: "Meeting image gallery" });
    const image = gallery.querySelector("[aria-busy] img") as HTMLImageElement;
    fireEvent.load(image);
    expect(screen.queryByText("Loading image 1 of 2")).toBeNull();
    fireEvent.error(image);
    expect(screen.getByRole("alert").textContent).toContain("Image could not be loaded");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Captured image overview" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("seeks and controls playback from transcript and player controls", async () => {
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;
    Object.defineProperties(audio, {
      duration: { configurable: true, value: 60 },
      paused: { configurable: true, value: true },
    });
    fireEvent.durationChange(audio);

    fireEvent.click(screen.getByRole("button", { name: "Play from 0:30" }));
    await waitFor(() => expect(audio.currentTime).toBe(30));
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Skip forward 5 seconds" }));
    expect(audio.currentTime).toBe(35);
    fireEvent.click(screen.getByRole("button", { name: "Skip back 5 seconds" }));
    expect(audio.currentTime).toBe(30);

    fireEvent.change(screen.getByLabelText("Audio progress"), { target: { value: "12" } });
    expect(audio.currentTime).toBe(12);
    fireEvent.change(screen.getByText("Playback speed").parentElement?.querySelector("select") as HTMLSelectElement, { target: { value: "1.5" } });
    expect(audio.playbackRate).toBe(1.5);

    fireEvent.play(audio);
    expect(await screen.findByRole("button", { name: "Pause audio" })).toBeTruthy();
    Object.defineProperty(audio, "paused", { configurable: true, value: false });
    fireEvent.click(screen.getByRole("button", { name: "Pause audio" }));
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    fireEvent.ended(audio);
  });

  it("plays multiple audio sources as one continuous recording", async () => {
    render(
      <TranscriptViewer
        audioParts={[
          { audioUrl: "/first.mp3", durationMs: 30_000, id: "first" },
          { audioUrl: "/second.mp3", durationMs: 30_000, id: "second" },
        ]}
        segments={segments}
      />,
    );
    const audio = document.querySelector("audio") as HTMLAudioElement;
    Object.defineProperty(audio, "paused", {
      configurable: true,
      value: false,
    });

    fireEvent.change(
      screen.getByText("Playback speed").parentElement?.querySelector(
        "select",
      ) as HTMLSelectElement,
      { target: { value: "1.5" } },
    );
    fireEvent.ended(audio);
    await waitFor(() => expect(audio.getAttribute("src")).toBe("/second.mp3"));
    fireEvent.canPlay(audio);
    expect(audio.currentTime).toBe(0);
    expect(audio.playbackRate).toBe(1.5);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Audio progress"), {
      target: { value: "12" },
    });
    await waitFor(() => expect(audio.getAttribute("src")).toBe("/first.mp3"));
    fireEvent.canPlay(audio);
    expect(audio.currentTime).toBe(12);

    fireEvent.click(screen.getByRole("button", { name: "Play from 0:30" }));
    await waitFor(() => expect(audio.getAttribute("src")).toBe("/second.mp3"));
    fireEvent.canPlay(audio);
    expect(audio.currentTime).toBe(0);
  });

  it("seeks only after a completed waveform tap and keeps the page position", () => {
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;
    Object.defineProperty(audio, "duration", { configurable: true, value: 60 });
    fireEvent.durationChange(audio);
    const waveform = screen.getByRole("button", { name: /Audio waveform/ });
    vi.spyOn(waveform, "getBoundingClientRect").mockReturnValue(rect(100, 400));
    fireEvent.pointerDown(waveform, { clientX: 300 });
    fireEvent.pointerCancel(waveform, { clientX: 300 });
    expect(audio.currentTime).toBe(0);
    fireEvent.click(waveform, { clientX: 300, detail: 1 });
    expect(audio.currentTime).toBe(30);
    expect(window.scrollTo).not.toHaveBeenCalled();

    const trend = screen.getByText("Words per minute trend").previousElementSibling as HTMLElement;
    vi.spyOn(trend, "getBoundingClientRect").mockReturnValue(rect(100, 400));
    fireEvent.pointerMove(trend, { clientX: 200 });
    fireEvent.pointerLeave(trend);
  });

  it("ignores keyboard-generated waveform clicks", () => {
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;
    Object.defineProperties(audio, {
      currentTime: { configurable: true, value: 20, writable: true },
      duration: { configurable: true, value: 60 },
    });
    fireEvent.durationChange(audio);
    const waveform = screen.getByRole("button", { name: /Audio waveform/ });
    vi.spyOn(waveform, "getBoundingClientRect").mockReturnValue(rect(100, 400));

    fireEvent.keyDown(waveform, { key: " " });
    fireEvent.click(waveform, { clientX: 0, detail: 0 });
    fireEvent.keyDown(waveform, { key: "Enter" });
    fireEvent.click(waveform, { clientX: 0, detail: 0 });

    expect(audio.currentTime).toBe(20);
    expect(window.scrollTo).not.toHaveBeenCalled();
  });

  it("changes audio progress without moving the transcript viewport", () => {
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;
    Object.defineProperty(audio, "duration", { configurable: true, value: 60 });
    fireEvent.durationChange(audio);

    fireEvent.change(screen.getByLabelText("Audio progress"), {
      target: { value: "12" },
    });

    expect(audio.currentTime).toBe(12);
    expect(window.scrollTo).not.toHaveBeenCalled();
  });

  it("seeks across recording parts from the waveform", async () => {
    render(
      <TranscriptViewer
        audioParts={[
          { audioUrl: "/first.mp3", durationMs: 30_000, id: "first" },
          { audioUrl: "/second.mp3", durationMs: 30_000, id: "second" },
        ]}
        segments={segments}
      />,
    );
    const audio = document.querySelector("audio") as HTMLAudioElement;
    const waveform = screen.getByRole("button", {
      name: /Transcript activity waveform/,
    });
    vi.spyOn(waveform, "getBoundingClientRect").mockReturnValue(rect(100, 400));

    fireEvent.click(waveform, { clientX: 400, detail: 1 });

    await waitFor(() => expect(audio.getAttribute("src")).toBe("/second.mp3"));
    fireEvent.canPlay(audio);
    expect(audio.currentTime).toBe(15);
    expect(window.scrollTo).not.toHaveBeenCalled();
  });

  it("fills the listened portion of the recording waveform", () => {
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;
    Object.defineProperty(audio, "duration", { configurable: true, value: 60 });
    Object.defineProperty(audio, "currentTime", {
      configurable: true,
      value: 30,
      writable: true,
    });
    fireEvent.durationChange(audio);
    fireEvent.timeUpdate(audio);

    const waveform = screen.getByRole("button", { name: /Audio waveform/ });
    const bars = [...waveform.querySelectorAll(".flex-1")];
    expect(bars).toHaveLength(120);
    expect(
      bars
        .slice(0, 60)
        .every((bar) => bar.classList.contains("bg-foreground/75")),
    ).toBe(true);
    expect(
      bars
        .slice(60)
        .every((bar) => bar.classList.contains("bg-muted-foreground/30")),
    ).toBe(true);
  });

  it("decodes a short audio file into a waveform during idle time", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const decodeAudioData = vi.fn().mockResolvedValue({
      length: 4,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array([0.1, -0.7, 0.4, 1]),
    });
    const AudioContextMock = class { close = close; decodeAudioData = decodeAudioData; };
    Object.defineProperty(window, "AudioContext", { configurable: true, value: AudioContextMock });
    Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: (callback: () => void) => {
      callback();
      return 1;
    }});
    Object.defineProperty(window, "cancelIdleCallback", { configurable: true, value: vi.fn() });
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(3)),
    } as unknown as Response);

    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    await waitFor(() => expect(decodeAudioData).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledWith("/audio.mp3?proxy=1", expect.objectContaining({ credentials: "include" }));
    expect(close).toHaveBeenCalled();
  });

  it("uses actual audio levels for a long meeting without decoding audio in the browser", async () => {
    Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: (callback: () => void) => { callback(); return 1; } });
    Object.defineProperty(window, "cancelIdleCallback", { configurable: true, value: vi.fn() });
    const peaks = [0, 0.02, 0.2, 0.5].flatMap((level) => Array(300).fill(level));
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ peaks })));
    render(<TranscriptViewer audioUrl="/api/meetings/meeting/audio?recording=part" segments={[
      { id: "long", speaker: "Speaker 1", startMs: 0, endMs: 3_600_000, text: "steady speech" },
    ]} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      "/api/meetings/meeting/audio?recording=part&waveform=1",
      expect.objectContaining({ credentials: "include" }),
    ));
    const waveform = screen.getByRole("button", { name: /Audio waveform/ });
    await waitFor(() => expect(waveform.querySelector(".animate-pulse")).toBeNull());
    const heights = [...waveform.querySelectorAll<HTMLElement>(".flex-1")].map((bar) => parseInt(bar.style.height, 10));
    expect(heights[0]).toBe(2);
    expect(heights[35]).toBeLessThan(5);
    expect(heights[65]).toBeGreaterThan(5);
    expect(heights[119]).toBe(29);
  });

  it("keeps playback available when server waveform generation fails", async () => {
    Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: (callback: () => void) => { callback(); return 1; } });
    Object.defineProperty(window, "cancelIdleCallback", { configurable: true, value: vi.fn() });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
    render(<TranscriptViewer audioUrl="/api/meetings/meeting/audio" segments={segments} />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("button", { name: /Transcript activity waveform/ }).querySelector(".animate-pulse")).toBeNull());
    expect((screen.getByRole("button", { name: "Play audio" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows transcript activity changes in the long recording waveform", () => {
    const bucketDurationMs = 30_000;
    const activeSegments = Array.from({ length: 120 }, (_, index) => {
      const isActiveHalf = index < 60;
      const durationMs = isActiveHalf ? bucketDurationMs : 3_000;

      return {
        id: `activity_${index}`,
        speaker: "Speaker 1",
        startMs: index * bucketDurationMs,
        endMs: index * bucketDurationMs + durationMs,
        text: "steady pace ".repeat(isActiveHalf ? 25 : 3),
      };
    });
    const longRecordingSegments: TranscriptSegment[] = activeSegments;

    render(
      <TranscriptViewer
        audioUrl="/long-recording.mp3"
        segments={longRecordingSegments}
      />,
    );

    const waveform = screen.getByRole("button", {
      name: /Transcript activity waveform/,
    });
    const heights = [...waveform.querySelectorAll<HTMLElement>(".flex-1")].map(
      (bar) => Number.parseInt(bar.style.height, 10),
    );
    const average = (values: number[]) =>
      values.reduce((sum, value) => sum + value, 0) / values.length;

    expect(heights).toHaveLength(120);
    expect(average(heights.slice(0, 60))).toBeGreaterThan(
      average(heights.slice(60)) + 8,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps steady long recording activity visibly strong", () => {
    render(
      <TranscriptViewer
        audioUrl="/steady-long-recording.mp3"
        segments={[
          {
            id: "steady_activity",
            speaker: "Speaker 1",
            startMs: 0,
            endMs: 60 * 60 * 1_000,
            text: "steady ".repeat(180),
          },
        ]}
      />,
    );

    const waveform = screen.getByRole("button", {
      name: /Transcript activity waveform/,
    });
    const heights = [...waveform.querySelectorAll<HTMLElement>(".flex-1")].map(
      (bar) => Number.parseInt(bar.style.height, 10),
    );

    expect(heights).toHaveLength(120);
    // Bars top out at 29px, so 17px keeps steady speech above half height.
    expect(heights.every((height) => height >= 17)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("stops showing waveform activity when background audio loading fails", async () => {
    Object.defineProperty(window, "requestIdleCallback", {
      configurable: true,
      value: (callback: () => void) => {
        callback();
        return 1;
      },
    });
    Object.defineProperty(window, "cancelIdleCallback", {
      configurable: true,
      value: vi.fn(),
    });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 404 }));

    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    const waveform = screen.getByRole("button", { name: /Audio waveform/ });

    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await waitFor(() =>
      expect(waveform.querySelector(".animate-pulse")).toBeNull(),
    );
  });

  it("retries a temporary server waveform outage without failing playback", async () => {
    Object.defineProperty(window, "requestIdleCallback", {
      configurable: true,
      value: (callback: () => void) => {
        callback();
        return 1;
      },
    });
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ peaks: [0.2, 0.5, 0.8] }));

    render(<TranscriptViewer audioUrl="/api/meetings/a/audio" segments={segments} />);

    expect(await screen.findByTitle("Audio volume")).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("previews a speaker across clips and stops at the end", async () => {
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={[
      { id: "a1", speaker: "Alice", startMs: 0, endMs: 1000, text: "one" },
      { id: "b1", speaker: "Bob", startMs: 1000, endMs: 2000, text: "two" },
      { id: "a2", speaker: "Alice", startMs: 2000, endMs: 3000, text: "three" },
    ]} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;
    Object.defineProperty(audio, "paused", { configurable: true, value: false });
    fireEvent.click(screen.getByRole("button", { name: "Preview Alice" }));
    await waitFor(() => expect(audio.currentTime).toBe(0));
    audio.currentTime = 1.1;
    fireEvent.timeUpdate(audio);
    expect(audio.currentTime).toBe(2);
    audio.currentTime = 3.1;
    fireEvent.timeUpdate(audio);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
  });

  it("streams protected recordings through the range proxy", () => {
    render(<TranscriptViewer audioUrl="/api/meetings/meeting_1/audio?recording=part_1" segments={segments} />);
    expect(document.querySelector("audio")?.getAttribute("src")).toBe(
      "/api/meetings/meeting_1/audio?recording=part_1&proxy=1",
    );
  });

  it("waits for metadata before seeking to a speaker in a long recording", async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockClear();
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={[
      { id: "late", speaker: "Alice", startMs: 3_600_000, endMs: 3_610_000, text: "hello" },
    ]} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;
    Object.defineProperty(audio, "readyState", { configurable: true, value: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Preview Alice" }));
    expect(audio.currentTime).toBe(0);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    Object.defineProperty(audio, "readyState", { configurable: true, value: 1 });
    fireEvent.loadedMetadata(audio);
    await waitFor(() => expect(audio.currentTime).toBe(3600));
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
  });

  it("does not finish a speaker preview while a backwards seek is pending", async () => {
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;
    fireEvent.click(screen.getByRole("button", { name: "Preview Speaker 1" }));
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
    Object.defineProperty(audio, "seeking", { configurable: true, value: true });
    audio.currentTime = 50;
    fireEvent.timeUpdate(audio);
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    Object.defineProperty(audio, "seeking", { configurable: true, value: false });
    audio.currentTime = 30;
    fireEvent.timeUpdate(audio);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
  });

  it("does not report interrupted play requests as broken recordings", async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new DOMException("interrupted", "AbortError"));
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    fireEvent.click(screen.getByRole("button", { name: "Preview Speaker 1" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an image in its transcript row and covers translation status variants", () => {
    const { unmount } = render(<TranscriptViewer segments={segments} visualAssets={visualAssets} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Open image from 0:40" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Show in transcript" }));
    expect(window.scrollTo).toHaveBeenCalled();
    unmount();

    const statuses = [
      { status: "queued" as const, title: "Translation queued" },
      { status: "partial" as const, title: "Translation partially available" },
    ];
    for (const item of statuses) {
      const view = render(<TranscriptViewer segments={segments} translationSummary={{
        hasTranslations: false,
        status: item.status,
        totalSegments: 2,
        translatedSegments: item.status === "partial" ? 1 : 0,
      }} />);
      expect(screen.getByText(item.title)).toBeTruthy();
      view.unmount();
    }

    const notStarted = render(<TranscriptViewer segments={segments} translationSummary={{
      hasTranslations: false,
      status: "not_started",
      totalSegments: 2,
      translatedSegments: 0,
    }} />);
    expect(screen.getByText("Translation not started")).toBeTruthy();
    notStarted.unmount();
  });

  it("reports playback rejection instead of leaving the player looking healthy", async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new Error("blocked"));
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;
    const transcriptButton = screen.getByRole("button", { name: "Play transcript from 0:00" });
    const secondWord = transcriptButton.querySelector('[data-transcript-word-index="1"]') as HTMLElement;
    fireEvent.click(secondWord);
    await waitFor(() => expect(audio.currentTime).toBeGreaterThan(0));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Recording could not be played. Try playing it again.",
    );
  });

  it("reports playback rejection from the persistent audio controls", async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
      new Error("blocked"),
    );
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);

    fireEvent.click(screen.getByRole("button", { name: "Play audio" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Recording could not be played. Try playing it again.",
    );
  });

  it("reports media loading failures and clears the error after recovery", async () => {
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;

    fireEvent.error(audio);
    expect(screen.getByRole("alert").textContent).toContain(
      "Recording could not be played. Try playing it again.",
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry audio" }));
    });
    expect(screen.getByRole("alert")).toBeTruthy();

    fireEvent.canPlay(audio);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reloads a failed media source from the current position when playback is retried", async () => {
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (this: HTMLMediaElement) {
      this.currentTime = 0;
    });
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;

    audio.currentTime = 18;
    fireEvent.error(audio);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry audio" }));
      expect(load).toHaveBeenCalledTimes(1);
      fireEvent.canPlay(audio);
    });
    expect(audio.currentTime).toBe(18);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("does not restart a retry that is already loading", async () => {
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    let resume!: () => void;
    vi.mocked(HTMLMediaElement.prototype.play).mockReturnValueOnce(new Promise<void>(resolve => {
      resume = resolve;
    }));
    render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);

    fireEvent.error(document.querySelector("audio")!);
    const retry = screen.getByRole("button", { name: "Retry audio" });
    fireEvent.click(retry);
    fireEvent.click(retry);

    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => resume());
  });

  it("does not apply a failed retry's position to a different recording", async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new Error("network"));
    const { rerender } = render(<TranscriptViewer audioUrl="/first.mp3" segments={segments} />);
    const audio = document.querySelector("audio") as HTMLAudioElement;
    audio.currentTime = 18;
    fireEvent.error(audio);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry audio" }));
    });

    rerender(<TranscriptViewer audioUrl="/second.mp3" segments={segments} />);
    audio.currentTime = 0;
    fireEvent.canPlay(audio);

    expect(audio.currentTime).toBe(0);
  });

  it("uses the compact waveform on mobile and responds to media query changes", () => {
    let change: (() => void) | undefined;
    vi.mocked(window.matchMedia).mockReturnValue({
      matches: true,
      addEventListener: vi.fn((_event, listener) => { change = listener as () => void; }),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    const { unmount } = render(<TranscriptViewer audioUrl="/audio.mp3" segments={segments} />);
    expect(screen.getByRole("button", { name: /Audio waveform/ }).querySelectorAll(".flex-1").length).toBe(56);
    change?.();
    unmount();
  });
});

function rect(left: number, width: number): DOMRect {
  return { left, width, right: left + width, top: 0, bottom: 100, height: 100, x: left, y: 0, toJSON: () => ({}) };
}
