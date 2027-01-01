// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MeetingVisualLightbox,
  TranscriptViewer,
  type MeetingVisualAsset,
} from "@/components/transcript-viewer";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    refresh: vi.fn(),
  }),
}));

const { track } = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("@/lib/amplitude/client", () => ({ captureAmplitudeClientEvent: track }));

const visualAssets: MeetingVisualAsset[] = [
  {
    id: "image_123",
    capturedAt: null,
    timestampMs: 1_000,
    url: "/images/image_123",
  },
  {
    id: "image_456",
    capturedAt: null,
    timestampMs: 2_000,
    url: "/images/image_456",
  },
];

beforeEach(() => {
  track.mockClear();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("meeting image gallery", () => {
  it("returns to the overview after reviewing an image", () => {
    render(
      <TranscriptViewer
        segments={[
          {
            id: "segment_123",
            speaker: "Speaker 1",
            startMs: 0,
            endMs: 3_000,
            text: "Hello team",
          },
        ]}
        visualAssets={visualAssets}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Browse all captured images" }),
    );
    const overview = screen.getByRole("dialog", {
      name: "Captured image overview",
    });

    fireEvent.click(
      within(overview).getByRole("button", { name: "Open image from 0:01" }),
    );
    const lightbox = screen.getByRole("dialog", {
      name: "Meeting image gallery",
    });
    const fullImage = lightbox.querySelector<HTMLImageElement>(
      'img[src="/images/image_123"]',
    );

    expect(fullImage).not.toBeNull();
    const visit = { image_count: 2, visit_id: expect.any(String) };
    expect(track.mock.calls).toEqual([
      ["tape_images_available", visit],
      ["tape_image_overview_opened", visit],
    ]);
    fireEvent.load(fullImage!);
    expect(track).toHaveBeenCalledWith("tape_image_viewed", expect.objectContaining({ entry: "overview", visit_id: track.mock.calls[0][1].visit_id }));
    expect(within(lightbox).queryByRole("status")).toBeNull();

    fireEvent.click(
      within(lightbox).getByRole("button", { name: "Close image gallery" }),
    );
    expect(
      screen.getByRole("dialog", { name: "Captured image overview" }),
    ).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Captured image overview" }),
    ).toBeNull();
  });

  it("supports keyboard navigation and reports image failures", () => {
    const onClose = vi.fn();
    const onNavigate = vi.fn();

    render(
      <MeetingVisualLightbox
        assetIndex={0}
        onClose={onClose}
        onNavigate={onNavigate}
        onShowInTranscript={vi.fn()}
        visualAssets={visualAssets}
      />,
    );

    fireEvent.keyDown(document, { key: "ArrowRight" });
    expect(onNavigate).toHaveBeenCalledWith(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();

    const fullImage = screen
      .getByRole("dialog", { name: "Meeting image gallery" })
      .querySelector<HTMLImageElement>('img[src="/images/image_123"]');

    expect(fullImage).not.toBeNull();
    fireEvent.error(fullImage!);
    expect(track.mock.calls).toEqual([["tape_image_load_failed", { entry: "inline", position: 1 }]]);
    expect(screen.getByRole("alert").textContent).toBe(
      "Image could not be loaded",
    );
  });

  it.each([["Open image from 0:01", "inline"], ["Open 1 more images from this moment", "inline_more"]])(
    "measures only loaded foreground time from %s", (name, entry) => {
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      render(<TranscriptViewer segments={[{
        id: "segment", speaker: "Private speaker", text: "Private text", startMs: 0, endMs: 3000,
      }]} visualAssets={visualAssets} />);
      const visit_id = track.mock.calls[0][1].visit_id;
      track.mockClear();
      fireEvent.click(screen.getByRole("button", { name }));
      const current = () => screen.getByRole("dialog").querySelector("[aria-busy] img")!;
      fireEvent.load(current());
      expect(track).not.toHaveBeenCalled();
      now = 100;
      visibility.mockReturnValue("visible");
      fireEvent(document, new Event("visibilitychange"));
      const view = { entry, visit_id, position: entry === "inline" ? 1 : 2, view_id: expect.any(String) };
      expect(track).toHaveBeenCalledWith("tape_image_viewed", view);
      now = 350;
      fireEvent(window, new Event("blur"));
      visibility.mockReturnValue("hidden");
      fireEvent(document, new Event("visibilitychange"));
      now = 5000;
      visibility.mockReturnValue("visible");
      fireEvent(document, new Event("visibilitychange"));
      now = 5100;
      fireEvent.keyDown(document, { key: entry === "inline" ? "ArrowRight" : "ArrowLeft" });
      expect(track.mock.calls.map(([, props]) => props.duration_ms)).toEqual([undefined, 250, 100]);
      expect(new Set(track.mock.calls.map(([, props]) => props.view_id)).size).toBe(1);
      fireEvent.load(current());
      now = 5500;
      fireEvent(window, new Event("pagehide"));
      fireEvent.keyDown(document, { key: "Escape" });
      expect(track).toHaveBeenCalledTimes(5);
      expect(track).toHaveBeenLastCalledWith("tape_image_view_interval",
        expect.objectContaining({ entry: "navigation", duration_ms: 400 }));
      expect(JSON.stringify(track.mock.calls)).not.toMatch(/Private|image_123|image_456|images\//);
    },
  );

  it("does not count a cached previous load when quickly returning to the same image", () => {
    render(<TranscriptViewer segments={[]} visualAssets={visualAssets} />);
    fireEvent.click(screen.getByRole("button", { name: "Browse all captured images" }));
    fireEvent.click(screen.getByRole("button", { name: "Open image from 0:01" }));
    const current = () => screen.getByRole("dialog").querySelector("[aria-busy] img")!;
    fireEvent.load(current());
    fireEvent.keyDown(document, { key: "ArrowRight" });
    fireEvent.keyDown(document, { key: "ArrowLeft" });
    const views = () => track.mock.calls.filter(([name]) => name === "tape_image_viewed");
    expect(views()).toHaveLength(1);
    fireEvent.load(current());
    expect(views()).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Show in transcript" }));
    expect(track).toHaveBeenCalledWith("tape_image_to_transcript", expect.objectContaining({ entry: "navigation", position: 1 }));
  });
});
