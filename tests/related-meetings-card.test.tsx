// @vitest-environment happy-dom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { refresh } = vi.hoisted(() => ({
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

import { RelatedMeetingsCard } from "@/components/related-meetings-card";

const sampleMeeting = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Nascent intro",
  startedAt: "2026-06-20T12:00:00.000Z",
  hasMoreTranscriptSegments: true,
  transcriptPreview: [
    {
      id: "segment_1",
      speaker: "Founder",
      startMs: 42_000,
      text: "We discussed the next product milestone.",
    },
  ],
};

describe("RelatedMeetingsCard", () => {
  beforeEach(() => {
    refresh.mockReset();
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows related meeting links, start times, and transcript previews", () => {
    const html = renderToStaticMarkup(
      <RelatedMeetingsCard meetings={[sampleMeeting]} />,
    );

    expect(html).toContain("Related meetings");
    expect(html).toContain("Nascent intro");
    expect(html).toContain(
      'href="/meetings/11111111-1111-4111-8111-111111111111"',
    );
    expect(html).toContain("Started");
    expect(html).toContain('dateTime="2026-06-20T12:00:00.000Z"');
    expect(html).toContain("Founder");
    expect(html).toContain("0:42");
    expect(html).toContain("We discussed the next product milestone.");
    expect(html).toContain("max-h-80");
    expect(html).toContain("lg:max-h-48");
    expect(html).toContain("overflow-visible");
    expect(html).toContain("lg:left-full");
    expect(html).toContain("lg:top-0");
    expect(html).toContain("Open the meeting for the full transcript.");
  });

  it("shows an empty-state trigger only for editors", () => {
    const readOnly = renderToStaticMarkup(<RelatedMeetingsCard meetings={[]} />);
    expect(readOnly).toBe("");

    const editable = renderToStaticMarkup(
      <RelatedMeetingsCard
        canEdit
        meetingId="22222222-2222-4222-8222-222222222222"
        meetings={[]}
      />,
    );
    expect(editable).toContain("Add related meetings");
  });

  it("kicks out a misidentified related meeting", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ updated: true, relatedMeetings: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    render(
      <RelatedMeetingsCard
        canEdit
        meetingId="22222222-2222-4222-8222-222222222222"
        meetings={[sampleMeeting]}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Remove Nascent intro from related meetings",
      }),
    );

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        "/api/meetings/22222222-2222-4222-8222-222222222222/related",
        expect.objectContaining({ method: "DELETE" }),
      );
    });
    expect(await screen.findByText("Add related meetings")).toBeTruthy();
    expect(refresh).toHaveBeenCalled();
  });

  it("adds an individual meeting or connects an entire series from the picker", async () => {
    const addedMeeting = {
      id: "33333333-3333-4333-8333-333333333333",
      title: "Aurora Weekly",
      startedAt: "2026-06-21T12:00:00.000Z",
      hasMoreTranscriptSegments: false,
      transcriptPreview: [],
    };
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            series: [
              {
                id: addedMeeting.id,
                title: "Aurora Weekly",
                meetingCount: 5,
                latestStartedAt: addedMeeting.startedAt,
                representativeMeetingId: addedMeeting.id,
                alreadyRelated: false,
              },
            ],
            meetings: [
              {
                id: "44444444-4444-4444-8444-444444444444",
                title: "One-off call",
                startedAt: "2026-06-19T12:00:00.000Z",
                alreadyRelated: false,
                seriesTitle: null,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            updated: true,
            relatedMeetings: [addedMeeting],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ series: [], meetings: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    render(
      <RelatedMeetingsCard
        canEdit
        meetingId="22222222-2222-4222-8222-222222222222"
        meetings={[]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add related meetings" }));
    expect(await screen.findByText("Meeting series")).toBeTruthy();
    expect(screen.getByText("One-off call")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add series" }));

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        "/api/meetings/22222222-2222-4222-8222-222222222222/related",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            kind: "series",
            representativeMeetingId: addedMeeting.id,
          }),
        }),
      );
    });
    expect(refresh).toHaveBeenCalled();
  });
});
