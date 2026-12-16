// @vitest-environment happy-dom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { push, refresh, replace } = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh, replace }) }));
vi.mock("@/lib/auth/client", () => ({ authClient: { signOut: vi.fn() } }));

import { MeetingLinkForm } from "@/components/meeting-link-form";
import { MeetingTitleEditor } from "@/components/meeting-title-editor";
import { SignOutButton, signOutSession } from "@/components/sign-out-button";

describe("meeting form interactions", () => {
  beforeEach(() => {
    push.mockReset();
    refresh.mockReset();
    replace.mockReset();
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["joining", "scheduled"])("opens the meeting detail page after %s succeeds", async (status) => {
    const { unmount } = render(<MeetingLinkForm />);
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    expect(await screen.findByText("Enter a Google Meet or Zoom link")).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
    unmount();

    vi.mocked(fetch).mockResolvedValueOnce(json({ meetingId: "new-meeting", status }));
    render(<MeetingLinkForm />);
    fireEvent.change(screen.getByLabelText("Meeting link"), { target: { value: "https://meet.google.com/abc" } });
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/meetings/new-meeting"));
  });

  it("shows the waiting room status and lets the requester open the existing meeting", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({
      code: "existing_meeting_bot",
      activeBot: { meetingId: "existing-meeting", status: "waiting_room", canAddAnother: true, access: "shared" },
    }, 409));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));

    await screen.findByRole("dialog", { name: "This call already has a bot" });
    expect(screen.getByText("It's in the waiting room. The host needs to admit it.")).toBeTruthy();
    expect(screen.getByText("You now have access to its notes and recording.")).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open meeting" }));

    expect(push).toHaveBeenCalledWith("/meetings/existing-meeting");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("says an admitted bot is not recording yet", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({
      code: "existing_meeting_bot",
      activeBot: { meetingId: "existing-meeting", status: "in_call", canAddAnother: true, access: "owner" },
    }, 409));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));

    expect(await screen.findByText(
      "It's in the call but not recording yet. The host may need to allow recording.",
    )).toBeTruthy();
    expect(screen.getByText("Its notes and recording are already in your meetings.")).toBeTruthy();
  });

  it("exposes the separate recording consequence in the dialog description", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({
      code: "existing_meeting_bot",
      activeBot: { meetingId: "existing-meeting", status: "joining", canAddAnother: true, access: "shared" },
    }, 409));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));

    const dialog = await screen.findByRole("dialog", { name: "This call already has a bot" });
    expect(accessibleDescription(dialog)).toContain(
      "Adding another bot creates a separate recording of the same call.",
    );
    expect(accessibleDescription(dialog)).toContain("It's joining the call.");
  });

  it.each([
    ["scheduled", "scheduled", "You can add another bot after this one joins."],
    ["recording", "multiple_bots", "This call already has more than one bot, so you can't add another here."],
  ] as const)("explains why another %s bot is unavailable", async (status, reason, explanation) => {
    vi.mocked(fetch).mockResolvedValueOnce(json({
      code: "existing_meeting_bot",
      activeBot: {
        meetingId: "existing-meeting",
        status,
        canAddAnother: false,
        access: "shared",
        addAnotherUnavailable: reason,
      },
    }, 409));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));

    const dialog = await screen.findByRole("dialog", { name: "This call already has a bot" });
    expect(accessibleDescription(dialog)).toContain(explanation);
    expect(accessibleDescription(dialog)).not.toContain("separate recording");
    expect(screen.queryByRole("button", { name: "Add another bot" })).toBeNull();
  });

  it("sends another bot only on confirmation and keeps the dialog open after a failure", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(json({
        code: "existing_meeting_bot",
        activeBot: { meetingId: "existing-meeting", status: "joining", canAddAnother: true, access: "shared" },
      }, 409))
      .mockResolvedValueOnce(json({ error: "Meeting bot unavailable" }, 502))
      .mockResolvedValueOnce(json({ status: "joining", meetingId: "new-meeting" }));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    await screen.findByText("It's joining the call.");
    expect(fetch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Add another bot" }));
    expect(screen.getByRole("button", { name: "Adding bot" })).toBeTruthy();
    await screen.findByRole("alert");
    expect(screen.getByRole("dialog", { name: "This call already has a bot" })).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenNthCalledWith(2, "/api/meetings/link", expect.objectContaining({
      body: JSON.stringify({
        meetingUrl: "https://meet.google.com/abc",
        showExistingBot: true,
        confirmAdditionalBotFor: "existing-meeting",
      }),
    }));

    fireEvent.click(screen.getByRole("button", { name: "Add another bot" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/meetings/new-meeting"));
  });

  it("announces a stale confirmation and moves focus to Open meeting when Add another bot disappears", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(json({
        code: "existing_meeting_bot",
        activeBot: { meetingId: "existing-meeting", status: "joining", canAddAnother: true, access: "shared" },
      }, 409))
      .mockResolvedValueOnce(json({
        code: "existing_meeting_bot",
        activeBot: {
          meetingId: "existing-meeting",
          status: "recording",
          canAddAnother: false,
          access: "shared",
          addAnotherUnavailable: "multiple_bots",
        },
      }, 409));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    await screen.findByText("It's joining the call.");
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");

    const addAnother = screen.getByRole("button", { name: "Add another bot" });
    addAnother.focus();
    fireEvent.click(addAnother);

    await waitFor(() => expect(screen.getByRole("status").textContent)
      .toBe("Another bot joined this call. No bot was added."));
    expect(screen.getByRole("status")).toBe(status);
    expect(screen.queryByRole("button", { name: "Add another bot" })).toBeNull();
    await waitFor(() => expect(document.activeElement)
      .toBe(screen.getByRole("button", { name: "Open meeting" })));
    expect(screen.getByText("It's recording.")).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
  });

  it("announces when a different bot now handles the call", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(json({
        code: "existing_meeting_bot",
        activeBot: { meetingId: "first-meeting", status: "in_call", canAddAnother: true, access: "shared" },
      }, 409))
      .mockResolvedValueOnce(json({
        code: "existing_meeting_bot",
        activeBot: { meetingId: "second-meeting", status: "joining", canAddAnother: true, access: "shared" },
      }, 409));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    const addAnother = await screen.findByRole("button", { name: "Add another bot" });
    addAnother.focus();
    fireEvent.click(addAnother);

    await waitFor(() => expect(screen.getByRole("status").textContent)
      .toBe("Another bot is now handling this call. No bot was added."));
    // Add another bot is still offered for the new bot, but focus moves to the
    // primary action so the requester reviews the change first.
    expect(screen.getByRole("button", { name: "Add another bot" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement)
      .toBe(screen.getByRole("button", { name: "Open meeting" })));
    fireEvent.click(screen.getByRole("button", { name: "Open meeting" }));
    expect(push).toHaveBeenCalledWith("/meetings/second-meeting");
  });

  it("tells the requester to add a bot again when the other bot has left", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(json({
        code: "existing_meeting_bot",
        activeBot: { meetingId: "existing-meeting", status: "in_call", canAddAnother: true, access: "shared" },
      }, 409))
      .mockResolvedValueOnce(json({
        code: "existing_bot_ended",
        error: "The other bot has left this call. Select Add meeting bot again to send a new one. Your link is still filled in.",
      }, 409));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add another bot" }));

    expect(await screen.findByText(/Select Add meeting bot again/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("Other bot left")).toBeTruthy();
    const input = screen.getByLabelText("Meeting link") as HTMLInputElement;
    expect(input.value).toBe("https://meet.google.com/abc");
    expect(input.getAttribute("aria-invalid")).toBe("false");
  });

  it.each([
    ["meeting_bot_busy", "Another request for this call is still finishing. Try again in a few seconds.", "Try again shortly"],
    [
      "existing_meeting_bot_private",
      "This call already has a bot, but its meeting isn't shared with you. Ask the person who added the bot for access, or check that you pasted the full invite link.",
      "Meeting not shared",
    ],
  ])("shows %s as an actionable notice and keeps the link", async (code, error, title) => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ code, error }, 409));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));

    expect(await screen.findByText(error)).toBeTruthy();
    expect(screen.getByText(title)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByLabelText("Meeting link") as HTMLInputElement).value)
      .toBe("https://meet.google.com/abc");
  });

  it("closes the warning without sending a bot or clearing the meeting link", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({
      code: "existing_meeting_bot",
      activeBot: {
        meetingId: "existing-meeting",
        status: "recording",
        canAddAnother: false,
        access: "shared",
        addAnotherUnavailable: "multiple_bots",
      },
    }, 409));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    await screen.findByText("It's recording.");
    expect(screen.queryByRole("button", { name: "Add another bot" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByLabelText("Meeting link") as HTMLInputElement).value)
      .toBe("https://meet.google.com/abc");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("shows exhausted credit without replacing it with a generic error", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json(
        {
          code: "credit_exhausted",
          error:
            "Your Tape credit has been used. You can still review existing meetings.",
        },
        402,
      ),
    );

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));

    expect(
      await screen.findByText(
        "Your Tape credit has been used. You can still review existing meetings.",
      ),
    ).toBeTruthy();
  });

  it("shows the previous, current, and next meetings", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        json(
          {
            code: "potential_meetings_detected",
            potentialMeetings: [
              {
                action: "join",
                endedAt: "2026-07-22T15:00:00.000Z",
                id: "11111111-1111-4111-8111-111111111111",
                kind: "recent",
                startedAt: "2026-07-22T14:30:00.000Z",
                timing: "past",
                title: "IOSG <> Greenfield Capital",
              },
              {
                action: "join",
                endedAt: "2026-07-22T15:30:00.000Z",
                id: "22222222-2222-4222-8222-222222222222",
                kind: "calendar",
                startedAt: "2026-07-22T15:00:00.000Z",
                timing: "current",
                title: "IOSG <> Faves",
              },
              {
                action: "schedule",
                endedAt: "2026-07-22T16:00:00.000Z",
                id: "33333333-3333-4333-8333-333333333333",
                kind: "calendar",
                startedAt: "2026-07-22T15:30:00.000Z",
                timing: "future",
                title: "Partner call",
              },
            ],
          },
          409,
        ),
      )
      .mockResolvedValueOnce(json({ meetingId: "selected-meeting", status: "joining" }));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));

    expect(
      await screen.findByRole("dialog", {
        name: "Which meeting uses this link?",
      }),
    ).toBeTruthy();
    expect(screen.getByText("IOSG <> Greenfield Capital")).toBeTruthy();
    expect(screen.getByText("IOSG <> Faves")).toBeTruthy();
    expect(screen.getByText("Partner call")).toBeTruthy();
    expect(screen.getByText("Previous")).toBeTruthy();
    expect(screen.getByText("Happening now")).toBeTruthy();
    expect(screen.getByText("Next")).toBeTruthy();
    expect(screen.getAllByText("Add bot now")).toHaveLength(2);
    expect(screen.getByText("Schedule bot")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: /Add bot now for IOSG <> Greenfield Capital, Previous/,
      }),
    );

    expect(
      await screen.findByText("The bot should appear within about 30 seconds."),
    ).toBeTruthy();
    await waitFor(() => expect(push).toHaveBeenCalledWith("/meetings/selected-meeting"));
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "/api/meetings/link",
      expect.objectContaining({
        body: JSON.stringify({
          meetingUrl: "https://meet.google.com/abc",
          showExistingBot: true,
          recoveryMeetingId: "11111111-1111-4111-8111-111111111111",
        }),
      }),
    );
  });

  it("can create a new meeting without applying the calendar match", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        json(
          {
            code: "potential_meetings_detected",
            potentialMeetings: [{
              action: "schedule",
              endedAt: "2026-07-22T16:00:00.000Z",
              id: "22222222-2222-4222-8222-222222222222",
              kind: "calendar",
              startedAt: "2026-07-22T15:30:00.000Z",
              timing: "future",
              title: "IOSG <> Faves",
            }],
          },
          409,
        ),
      )
      .mockResolvedValueOnce(json({ meetingId: "selected-meeting", status: "joining" }));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    await screen.findByRole("dialog", {
      name: "Which meeting uses this link?",
    });
    fireEvent.click(screen.getByRole("button", { name: "Keep separate" }));

    await waitFor(() => expect(push).toHaveBeenCalledWith("/meetings/selected-meeting"));
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "/api/meetings/link",
      expect.objectContaining({
        body: JSON.stringify({
          meetingUrl: "https://meet.google.com/abc",
          showExistingBot: true,
          createSeparateMeeting: true,
        }),
      }),
    );
  });

  it.each([401, 402])("shows the %i error inside the meeting choice dialog", async (status) => {
    const billingError = "Tape couldn’t add the bot because the team’s recording account needs more credits. To record now, use Tape Desktop on your Mac. Ask your Tape admin to add credits.";
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        json(
          {
            code: "potential_meetings_detected",
            potentialMeetings: [{
              action: "join",
              endedAt: "2026-07-22T15:30:00.000Z",
              id: "11111111-1111-4111-8111-111111111111",
              kind: "recent",
              startedAt: "2026-07-22T15:00:00.000Z",
              timing: "current",
              title: "IOSG <> Greenfield Capital",
            }],
          },
          409,
        ),
      )
      .mockResolvedValueOnce(json(status === 402 ? { error: billingError } : {}, status));

    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    await screen.findByRole("dialog", {
      name: "Which meeting uses this link?",
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: /Add bot now for IOSG <> Greenfield Capital, Happening now/,
      }),
    );

    const dialog = screen.getByRole("dialog", { name: "Which meeting uses this link?" });
    if (status === 402) {
      expect(dialog.contains(await screen.findByText(billingError))).toBe(true);
    } else {
      expect(dialog.contains(await screen.findByRole("link", { name: "Sign in" }))).toBe(true);
    }
  });

  it("closes the recovery choice with Escape and restores focus", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json(
        {
          code: "potential_meetings_detected",
          potentialMeetings: [{
            action: "join",
            endedAt: "2026-07-22T12:30:00.000Z",
            id: "11111111-1111-4111-8111-111111111111",
            kind: "recent",
            startedAt: "2026-07-22T12:00:00.000Z",
            timing: "current",
            title: "Founder call",
          }],
        },
        409,
      ),
    );

    render(<MeetingLinkForm />);
    fillLink();
    const submitButton = screen.getByRole("button", {
      name: "Add meeting bot",
    });
    submitButton.focus();
    fireEvent.click(submitButton);
    await screen.findByRole("dialog", {
      name: "Which meeting uses this link?",
    });

    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).toBeNull(),
    );
    expect(document.activeElement).toBe(submitButton);
  });

  it("shows authorization, join, and network errors for meeting links", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({}, 401));
    const { unmount } = render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    expect(await screen.findByRole("link", { name: "Sign in" })).toBeTruthy();
    unmount();

    vi.mocked(fetch).mockReset().mockResolvedValueOnce(json({ error: "Bot failed to join call" }, 400));
    const second = render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    expect(await screen.findByText("Bot could not join. Try again.")).toBeTruthy();
    second.unmount();

    vi.mocked(fetch).mockReset().mockRejectedValueOnce(new Error("network"));
    render(<MeetingLinkForm />);
    fillLink();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting bot" }));
    expect(await screen.findByText("Meeting bot could not be scheduled")).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
  });

  it("validates, cancels, saves, and reports title rename failures", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    render(<MeetingTitleEditor meetingId="meeting/one" meetingTitle="Original" />);
    fireEvent.click(screen.getByRole("button", { name: "Rename meeting" }));
    fireEvent.change(screen.getByLabelText("Meeting title"), { target: { value: " " } });
    fireEvent.click(screen.getByRole("button", { name: "Save meeting title" }));
    expect(await screen.findByText("Meeting title cannot be empty.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Meeting title"), { target: { value: "Changed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save meeting title" }));
    expect(await screen.findByText("Could not rename this meeting.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save meeting title" }));
    expect(await screen.findByText("Changed")).toBeTruthy();
    expect(refresh).toHaveBeenCalled();
  });

  it("cancels unchanged title edits without a request", () => {
    render(<MeetingTitleEditor meetingId="meeting" meetingTitle="Original" />);
    fireEvent.click(screen.getByRole("button", { name: "Rename meeting" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel rename" }));
    expect(screen.getByText("Original")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Rename meeting" }));
    fireEvent.click(screen.getByRole("button", { name: "Save meeting title" }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("signs out, clears local cookies, and redirects", async () => {
    const authClient = { signOut: vi.fn().mockResolvedValue({ error: null }) };
    await expect(signOutSession({ authClient, clearLocalCookies: vi.fn().mockResolvedValue(new Response(null, { status: 500 })) })).resolves.toEqual({ ok: true });

    const authModule = await import("@/lib/auth/client");
    vi.mocked(authModule.authClient.signOut).mockResolvedValue({ error: null });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
    render(<SignOutButton />);
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByRole("button", { name: "Signing out" });
    expect(replace).toHaveBeenCalledWith("/auth/sign-in");
    expect(refresh).toHaveBeenCalled();
  });
});

function fillLink() {
  fireEvent.change(screen.getByLabelText("Meeting link"), { target: { value: "https://meet.google.com/abc" } });
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function accessibleDescription(element: HTMLElement) {
  return (element.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");
}
