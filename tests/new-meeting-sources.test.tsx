// @vitest-environment happy-dom

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { push, refresh } = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));

vi.mock("@/components/meeting-link-form", () => ({
  MeetingLinkForm: () => <label>Meeting link form<input aria-label="Meeting link" /></label>,
}));

vi.mock("@/components/upload-dropzone", () => ({
  UploadDropzone: () => (
    <div>
      Recording upload form
      <button id="meeting-audio-browse" type="button">Browse recording files</button>
    </div>
  ),
}));

import { NewMeetingSources } from "@/components/new-meeting-sources";

describe("NewMeetingSources", () => {
  beforeEach(() => {
    push.mockReset();
    refresh.mockReset();
    vi.stubGlobal("fetch", vi.fn());
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  it.each([
    [/Meeting link/, "Meeting link"],
    [/Recording file/, "Browse recording files"],
    [/Transcript/, "Transcript text"],
    [/Record on phone/, "Meeting title"],
  ] as const)("centers the input when selecting %s, including repeated clicks", (option, label) => {
    render(<NewMeetingSources />);
    expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();
    const button = screen.getByRole("button", { name: option });
    fireEvent.click(button);
    const input = label === "Browse recording files"
      ? screen.getByRole("button", { name: label })
      : screen.getByLabelText(label);
    const scroll = vi.mocked(input.scrollIntoView);
    expect(scroll).toHaveBeenLastCalledWith({ behavior: "smooth", block: "center" });
    expect(scroll.mock.instances.at(-1)).toBe(input);
    expect(document.activeElement).not.toBe(input);
    fireEvent.click(button);
    expect(scroll).toHaveBeenCalledTimes(2);
  });

  it("respects reduced motion when revealing an input", () => {
    const matchMedia = vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    render(<NewMeetingSources />);
    fireEvent.click(screen.getByRole("button", { name: /Meeting link/ }));
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledWith({ behavior: "instant", block: "center" });
    matchMedia.mockRestore();
  });

  it("shows four clear sources and reveals only the selected form", () => {
    render(<NewMeetingSources />);

    expect(screen.getByRole("button", { name: /Meeting link/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Recording file/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Transcript/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Record on phone/ })).toBeTruthy();
    expect(screen.queryByText("Meeting link form")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Meeting link/ }));
    expect(screen.getByText("Meeting link form")).toBeTruthy();
    expect(screen.queryByText("Recording upload form")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Recording file/ }));
    expect(screen.getByText("Recording upload form")).toBeTruthy();
    expect(screen.queryByText("Meeting link form")).toBeNull();
  });

  it("creates a meeting before opening the phone recorder", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ meetingId: "meeting_123" }), {
        headers: { "content-type": "application/json" },
        status: 201,
      }),
    );
    render(<NewMeetingSources teamId="selected-team" />);

    fireEvent.click(screen.getByRole("button", { name: /Record on phone/ }));
    fireEvent.change(screen.getByLabelText("Meeting title"), {
      target: { value: "Customer interview" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Open phone recorder" }),
    );

    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        "/api/meetings/manual",
        expect.objectContaining({ method: "POST", headers: expect.objectContaining({ "x-tape-organization": "selected-team" }) }),
      );
      expect(push).toHaveBeenCalledWith("/meetings/meeting_123/record");
    });
  });

  it("preserves transcript input and removes the draft when upload fails", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ meetingId: "meeting_123" }), {
          headers: { "content-type": "application/json" },
          status: 201,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Transcript could not be parsed" }), {
          headers: { "content-type": "application/json" },
          status: 400,
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    render(<NewMeetingSources />);
    fireEvent.click(screen.getByRole("button", { name: /Transcript/ }));
    const transcript = screen.getByLabelText("Transcript text");
    fireEvent.change(transcript, { target: { value: "Alice: Important notes" } });

    fireEvent.click(screen.getByRole("button", { name: "Add transcript" }));

    expect(await screen.findByText("Transcript could not be parsed")).toBeTruthy();
    expect((transcript as HTMLTextAreaElement).value).toBe(
      "Alice: Important notes",
    );
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      "/api/meetings/meeting_123",
      { method: "DELETE" },
    );
    expect(push).not.toHaveBeenCalled();
  });

  it("requires transcript content before creating a meeting", async () => {
    render(<NewMeetingSources />);
    fireEvent.click(screen.getByRole("button", { name: /Transcript/ }));

    fireEvent.click(screen.getByRole("button", { name: "Add transcript" }));

    expect(
      await screen.findByText("Paste transcript text or choose a transcript file"),
    ).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])("opens the imported meeting with a custom date set to %s", async (useMeetingDate) => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ meetingId: "meeting_123" }), {
          headers: { "content-type": "application/json" },
          status: 201,
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    render(<NewMeetingSources />);
    fireEvent.click(screen.getByRole("button", { name: /Transcript/ }));
    fireEvent.change(screen.getByLabelText("Meeting title"), {
      target: { value: "Customer interview" },
    });
    const dateButton = screen.getByLabelText("Meeting date");
    expect(dateButton.textContent).toContain("Now");
    const today = new Date();
    if (useMeetingDate) {
      fireEvent.click(dateButton);
      const popover = await screen.findByRole("dialog", { name: "Meeting date and time" });
      const todayButton = popover.querySelector<HTMLButtonElement>("[data-today] button");
      expect(todayButton).toBeTruthy();
      fireEvent.click(todayButton!);
      fireEvent.change(screen.getByLabelText("Time"), {
        target: { value: "09:30" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Done" }));
    }
    fireEvent.change(screen.getByLabelText("Transcript text"), {
      target: { value: "What do you think? This looks good." },
    });

    fireEvent.click(screen.getByRole("button", { name: "Add transcript" }));

    await vi.waitFor(() => {
      expect(push).toHaveBeenCalledWith("/meetings/meeting_123");
      expect(refresh).toHaveBeenCalledOnce();
    });
    const [, creation] = vi.mocked(fetch).mock.calls[0];
    expect(JSON.parse(String(creation?.body))).toEqual({
      title: "Customer interview",
      ...(useMeetingDate
        ? {
            startedAt: new Date(
              today.getFullYear(),
              today.getMonth(),
              today.getDate(),
              9,
              30,
            ).toISOString(),
          }
        : {}),
    });
  });

  it("lets the user adjust only the time or reset back to now", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ meetingId: "meeting_123" }), {
          headers: { "content-type": "application/json" },
          status: 201,
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    render(<NewMeetingSources />);
    fireEvent.click(screen.getByRole("button", { name: /Transcript/ }));

    const dateButton = screen.getByLabelText("Meeting date");
    fireEvent.click(dateButton);
    await screen.findByRole("dialog", { name: "Meeting date and time" });

    fireEvent.change(screen.getByLabelText("Time"), {
      target: { value: "14:15" },
    });
    expect(dateButton.textContent).not.toContain("Now");

    fireEvent.click(screen.getByRole("button", { name: "Use now" }));
    expect(dateButton.textContent).toContain("Now");

    fireEvent.change(screen.getByLabelText("Transcript text"), {
      target: { value: "Alice: Notes" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add transcript" }));

    await vi.waitFor(() => {
      expect(push).toHaveBeenCalledWith("/meetings/meeting_123");
    });
    const [, creation] = vi.mocked(fetch).mock.calls[0];
    expect(JSON.parse(String(creation?.body))).toEqual({
      title: "Transcript upload",
    });
  });
});
