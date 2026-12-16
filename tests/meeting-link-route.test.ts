import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/meeting-bot-room", () => ({
  findActiveMeetingBot: vi.fn(async () => null),
  shareActiveMeetingBot: vi.fn(),
  withMeetingBotRoomLock: vi.fn(async (_room, operation) => operation({})),
}));

import { findActiveMeetingBot, shareActiveMeetingBot, withMeetingBotRoomLock } from "@/lib/meeting-bot-room";
import { MEETING_BOT_ACCESS_DENIED_MESSAGE } from "@/lib/meeting-bot-room-errors";

// Modules reset after each test, so load error classes from the same registry
// as the route under test.
async function roomErrors() {
  return import("@/lib/meeting-bot-room-errors");
}

const getCurrentUser = vi.fn();
const workspace = { teamId: "team_123", userId: "user_123", domain: "example.com" };
const selectMeetingBotChoice = vi.fn();
vi.mock("@/lib/workspace", () => ({ getOrCreateWorkspaceForSessionUser: vi.fn(async () => workspace), assertCanCreateMeetings: vi.fn() }));
vi.mock("@/lib/meeting-bot-selection", () => ({ selectMeetingBotChoice, MeetingBotOrganizationError: class extends Error {} }));
vi.mock("@/lib/meeting-bot-record-profile", () => ({ resolveBotProfileForMeeting: (...args: unknown[]) => getTeamBotProfile(...args) }));
const getTeamBotProfile = vi.fn();
const scheduleRecallBot = vi.fn();
const retireScheduledRecallBot = vi.fn();
const createScheduledMeetingBot = vi.fn();
const findScheduledMeetingBotCalendarCandidates = vi.fn();
const joinScheduledMeetingBotNow = vi.fn();
const markMeetingBotFailed = vi.fn();
const markMeetingBotScheduled = vi.fn();
const findMeetingBotRecoveryCandidates = vi.fn();
const prepareMeetingBotRecovery = vi.fn();

vi.mock("@/lib/auth", () => ({
  getCurrentUser,
}));

vi.mock("@/lib/vendors/recall", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/vendors/recall")>()),
  scheduleRecallBot,
}));

vi.mock("@/lib/meeting-bot-retirement", () => ({
  retireScheduledRecallBot,
}));

vi.mock("@/lib/meeting-bot-profile", () => ({
  getTeamBotProfile,
  getMeetingBotMetadata: (profile: {
    botName: string;
    avatarJpegBase64: string | null;
  }) =>
    profile.botName === "IOSG Old Friend" ? {} : { botName: profile.botName },
  getMeetingBotRecallCreateInput: (profile: {
    botName: string;
    avatarJpegBase64: string | null;
  }) => ({
    botName: profile.botName,
    ...(profile.avatarJpegBase64
      ? { avatarJpegBase64: profile.avatarJpegBase64 }
      : {}),
  }),
}));

vi.mock("@/lib/meeting-bot-records", () => ({
  createScheduledMeetingBot,
  findScheduledMeetingBotCalendarCandidates,
  markMeetingBotFailed,
  markMeetingBotScheduled,
}));

vi.mock("@/lib/meeting-bot-join", () => ({
  joinScheduledMeetingBotNow,
}));

vi.mock("@/lib/meeting-bot-recovery", () => ({
  findMeetingBotRecoveryCandidates,
  prepareMeetingBotRecovery,
}));

async function postMeetingLink(body: unknown) {
  const { POST } = await import("@/app/api/meetings/link/route");

  return POST(
    new Request("https://app.example.com/api/meetings/link", {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
      },
    }),
  );
}

describe("POST /api/meetings/link", () => {
  beforeEach(() => {
    selectMeetingBotChoice.mockReset().mockResolvedValue({ workspace, organizationDomain: "example.com" });
    findMeetingBotRecoveryCandidates.mockResolvedValue([]);
    findScheduledMeetingBotCalendarCandidates.mockResolvedValue([]);
    getTeamBotProfile.mockResolvedValue({
      botName: "IOSG Old Friend",
      avatarJpegBase64: null,
    });
  });

  afterEach(() => {
    getCurrentUser.mockReset();
    getTeamBotProfile.mockReset();
    scheduleRecallBot.mockReset();
    retireScheduledRecallBot.mockReset();
    createScheduledMeetingBot.mockReset();
    joinScheduledMeetingBotNow.mockReset();
    markMeetingBotFailed.mockReset();
    markMeetingBotScheduled.mockReset();
    findMeetingBotRecoveryCandidates.mockReset();
    findScheduledMeetingBotCalendarCandidates.mockReset();
    prepareMeetingBotRecovery.mockReset();
    vi.mocked(findActiveMeetingBot).mockReset().mockResolvedValue(null);
    vi.mocked(shareActiveMeetingBot).mockReset();
    vi.mocked(withMeetingBotRoomLock).mockReset()
      .mockImplementation(async (_room, operation) => operation({} as never));
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.resetModules();
  });

  it("shares the active calendar bot's meeting without sending a second bot", async () => {
    getCurrentUser.mockResolvedValue({ id: "auth", email: "user@example.com" });
    const meetingUrl = "https://zoom.us/j/123456789?pwd=correct";
    const activeBot = {
      id: "calendar-meeting",
      owner_user_id: "other-user",
      meeting_url: meetingUrl,
      recall_bot_id: "calendar-bot",
      starts_later: false,
      bot_status: "joining" as const,
      hasOtherBot: false,
    };
    vi.mocked(findActiveMeetingBot).mockResolvedValueOnce(activeBot);
    vi.mocked(shareActiveMeetingBot).mockResolvedValueOnce(true);

    const response = await postMeetingLink({ meetingUrl, createSeparateMeeting: true });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      meetingId: activeBot.id,
      botId: activeBot.recall_bot_id,
      status: "joining",
    });
    expect(shareActiveMeetingBot).toHaveBeenCalledWith({}, activeBot, {
      meetingUrl,
      teamId: workspace.teamId,
      userId: workspace.userId,
    });
    expect(createScheduledMeetingBot).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("reports a matching waiting bot and only dispatches another after fresh confirmation", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    getCurrentUser.mockResolvedValue({ id: "auth", email: "user@example.com" });
    const meetingUrl = "https://zoom.us/j/123456789?pwd=correct";
    const firstId = "11111111-1111-4111-8111-111111111111";
    const activeBot = {
      id: firstId,
      owner_user_id: "other-user",
      meeting_url: meetingUrl,
      recall_bot_id: "calendar-bot",
      starts_later: false,
      bot_status: "waiting_room" as const,
      hasOtherBot: false,
    };
    vi.mocked(findActiveMeetingBot)
      .mockResolvedValueOnce(activeBot)
      .mockResolvedValueOnce(activeBot)
      .mockResolvedValueOnce({ ...activeBot, hasOtherBot: true });
    vi.mocked(shareActiveMeetingBot)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true);
    createScheduledMeetingBot.mockResolvedValueOnce({ meetingId: "additional-meeting", teamId: workspace.teamId });
    scheduleRecallBot.mockResolvedValueOnce({ id: "additional-bot" });

    const response = await postMeetingLink({ meetingUrl, showExistingBot: true });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: "existing_meeting_bot",
      activeBot: { meetingId: firstId, status: "waiting_room", canAddAnother: true, access: "shared" },
    });
    expect(scheduleRecallBot).not.toHaveBeenCalled();

    const confirmation = { meetingUrl, showExistingBot: true, confirmAdditionalBotFor: firstId };
    const added = await postMeetingLink(confirmation);
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({ meetingId: "additional-meeting", status: "joining" });
    expect(createScheduledMeetingBot).toHaveBeenCalledWith(expect.objectContaining({ skipCalendarMatch: true }));

    const repeated = await postMeetingLink(confirmation);
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toMatchObject({
      activeBot: { canAddAnother: false, addAnotherUnavailable: "multiple_bots" },
    });
    expect(scheduleRecallBot).toHaveBeenCalledTimes(1);
  });

  it("explains that a scheduled bot cannot be joined by another yet", async () => {
    getCurrentUser.mockResolvedValue({ id: "auth", email: "user@example.com" });
    const meetingUrl = "https://meet.google.com/abc-defg-hij";
    vi.mocked(findActiveMeetingBot).mockResolvedValueOnce({
      id: "scheduled-meeting",
      owner_user_id: workspace.userId,
      meeting_url: meetingUrl,
      recall_bot_id: "scheduled-bot",
      starts_later: true,
      bot_status: "scheduled" as const,
      hasOtherBot: false,
    });
    vi.mocked(shareActiveMeetingBot).mockResolvedValueOnce(true);

    const response = await postMeetingLink({ meetingUrl, showExistingBot: true });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: "existing_meeting_bot",
      activeBot: {
        meetingId: "scheduled-meeting",
        status: "scheduled",
        canAddAnother: false,
        access: "owner",
        addAnotherUnavailable: "scheduled",
      },
    });
  });

  it("shows a bot found only by later calendar matching instead of silently reusing it", async () => {
    getCurrentUser.mockResolvedValue({ id: "auth", email: "user@example.com" });
    const meetingUrl = "https://meet.google.com/abc-defg-hij";
    const calendarBot = {
      id: "calendar-meeting",
      owner_user_id: "calendar-owner",
      meeting_url: meetingUrl,
      recall_bot_id: "calendar-bot",
      starts_later: false,
      bot_status: "in_call" as const,
      hasOtherBot: false,
    };
    const reused = {
      meetingId: calendarBot.id,
      teamId: workspace.teamId,
      recallBotId: calendarBot.recall_bot_id,
      reusedBot: calendarBot,
      reusedBotStatus: "joining" as const,
    };
    createScheduledMeetingBot.mockResolvedValueOnce(reused).mockResolvedValueOnce(reused);
    const calendarEventId = "33333333-3333-4333-8333-333333333333";

    const shown = await postMeetingLink({ meetingUrl, calendarEventId, showExistingBot: true });

    expect(shown.status).toBe(409);
    expect(await shown.json()).toEqual({
      code: "existing_meeting_bot",
      activeBot: { meetingId: calendarBot.id, status: "in_call", canAddAnother: true, access: "shared" },
    });
    expect(createScheduledMeetingBot).toHaveBeenCalledWith(expect.objectContaining({ calendarEventId }));

    // Callers that did not ask to see the bot keep sharing it directly.
    const silent = await postMeetingLink({ meetingUrl, calendarEventId });
    expect(silent.status).toBe(200);
    expect(await silent.json()).toMatchObject({ meetingId: calendarBot.id, botId: "calendar-bot", status: "joining" });
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(joinScheduledMeetingBotNow).not.toHaveBeenCalled();
  });

  it("returns the private denial when later calendar matching cannot share the bot", async () => {
    getCurrentUser.mockResolvedValue({ id: "auth", email: "user@example.com" });
    const { MeetingBotAccessDeniedError } = await roomErrors();
    createScheduledMeetingBot.mockRejectedValueOnce(new MeetingBotAccessDeniedError());
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await postMeetingLink({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      showExistingBot: true,
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: "existing_meeting_bot_private",
      error: MEETING_BOT_ACCESS_DENIED_MESSAGE,
    });
    expect(errorSpy).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("returns a retryable busy response when the room lock times out, then shares on retry", async () => {
    getCurrentUser.mockResolvedValue({ id: "auth", email: "user@example.com" });
    const meetingUrl = "https://meet.google.com/abc-defg-hij";
    const { MeetingBotRoomBusyError } = await roomErrors();
    vi.mocked(withMeetingBotRoomLock).mockRejectedValueOnce(
      new MeetingBotRoomBusyError({ cause: Object.assign(new Error("lock timeout"), { code: "55P03" }) }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const busy = await postMeetingLink({ meetingUrl, showExistingBot: true });

    expect(busy.status).toBe(409);
    expect(busy.headers.get("Retry-After")).toBe("5");
    expect(await busy.json()).toEqual({
      code: "meeting_bot_busy",
      error: "Another request for this call is still finishing. Try again in a few seconds.",
      retryable: true,
    });
    expect(errorSpy).not.toHaveBeenCalled();
    expect(createScheduledMeetingBot).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    errorSpy.mockRestore();

    // The first request has since written its bot, so the retry shares it.
    const firstBot = {
      id: "first-meeting",
      owner_user_id: "first-requester",
      meeting_url: meetingUrl,
      recall_bot_id: "first-bot",
      starts_later: false,
      bot_status: "joining" as const,
      hasOtherBot: false,
    };
    vi.mocked(findActiveMeetingBot).mockResolvedValueOnce(firstBot);
    vi.mocked(shareActiveMeetingBot).mockResolvedValueOnce(true);

    const retried = await postMeetingLink({ meetingUrl, showExistingBot: true });

    expect(retried.status).toBe(409);
    expect(await retried.json()).toMatchObject({
      code: "existing_meeting_bot",
      activeBot: { meetingId: "first-meeting", access: "shared" },
    });
    expect(shareActiveMeetingBot).toHaveBeenCalledWith({}, firstBot, {
      meetingUrl,
      teamId: workspace.teamId,
      userId: workspace.userId,
    });
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("rejects confirmation when the matching bot has left", async () => {
    getCurrentUser.mockResolvedValue({ id: "auth", email: "user@example.com" });
    const response = await postMeetingLink({
      meetingUrl: "https://zoom.us/j/123456789",
      showExistingBot: true,
      confirmAdditionalBotFor: "11111111-1111-4111-8111-111111111111",
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "existing_bot_ended" });
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("does not reveal or duplicate a bot when access cannot be shared", async () => {
    getCurrentUser.mockResolvedValue({ id: "auth", email: "user@example.com" });
    vi.mocked(findActiveMeetingBot).mockResolvedValueOnce({
      id: "private-meeting",
      owner_user_id: "other-user",
      meeting_url: "https://zoom.us/j/123456789?pwd=private",
      recall_bot_id: "private-bot",
      starts_later: false,
      bot_status: "joining" as const,
      hasOtherBot: false,
    });
    vi.mocked(shareActiveMeetingBot).mockResolvedValueOnce(false);

    const response = await postMeetingLink({ meetingUrl: "https://zoom.us/j/123456789" });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: "existing_meeting_bot_private",
      error: MEETING_BOT_ACCESS_DENIED_MESSAGE,
    });
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("asks for the bot organization before creating or scheduling anything", async () => {
    getCurrentUser.mockResolvedValue({ id: "auth", email: "user@example.com" });
    const botChoices = [{ teamId: "team_123", organizationDomain: "other.test", botName: "Other bot", teamName: "Other" }];
    selectMeetingBotChoice.mockResolvedValue({ choices: botChoices });
    const response = await postMeetingLink({ meetingUrl: "https://meet.google.com/abc-defg-hij" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "bot_organization_required", botChoices });
    expect(createScheduledMeetingBot).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("checks creation permission in the selected organization", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    const { assertCanCreateMeetings } = await import("@/lib/workspace");
    getCurrentUser.mockResolvedValue({ id: "auth", email: "user@example.com" });
    const selectedWorkspace = { ...workspace, teamId: "selected-team", canCreateMeetings: true };
    selectMeetingBotChoice.mockResolvedValue({ workspace: selectedWorkspace, organizationDomain: "other.test" });
    createScheduledMeetingBot.mockResolvedValue({ meetingId: "meeting", teamId: "selected-team" });
    scheduleRecallBot.mockResolvedValue({ id: "bot" });
    vi.mocked(assertCanCreateMeetings).mockClear();
    const response = await postMeetingLink({ meetingUrl: "https://meet.google.com/abc-defg-hij" });
    expect(response.status).toBe(200);
    expect(assertCanCreateMeetings).toHaveBeenCalledExactlyOnceWith(selectedWorkspace);
  });

  it("returns 401 when unauthenticated", async () => {
    getCurrentUser.mockResolvedValue(null);

    const response = await postMeetingLink({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Unauthorized" });
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("logs meeting creation failures without exposing the submitted URL", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    createScheduledMeetingBot.mockRejectedValue(
      new Error('column "title_source" does not exist'),
    );
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const response = await postMeetingLink({
      meetingUrl:
        "https://zoom.us/j/86586781346?pwd=sensitive-meeting-password",
    });

    expect(response.status).toBe(500);
    expect(consoleError).toHaveBeenCalledWith(
      "meeting_link_scheduling_failure",
      {
        errorMessage: 'column "title_source" does not exist',
        phase: "create_meeting",
        platform: "zoom",
        telemetry: {
          errorType: "Error",
          fingerprint:
            "meeting_link_scheduling_failure:meeting.bot.create:error",
          handled: true,
          operation: "meeting.bot.create",
          source: "server",
        },
        userId: "user_123",
      },
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
      "sensitive-meeting-password",
    );

    consoleError.mockRestore();
  });

  it("returns the credit limit when a public workspace is exhausted", async () => {
    const { ProviderCreditExhaustedError } = await import(
      "@/lib/provider-credit"
    );
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    createScheduledMeetingBot.mockRejectedValue(
      new ProviderCreditExhaustedError(),
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await postMeetingLink({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
    });

    expect(response.status).toBe(402);
    await expect(response.json()).resolves.toMatchObject({
      code: "credit_exhausted",
      creditLimitUsdMicros: 5_000_000,
    });
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("schedules a Recall bot for Google Meet links", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com\n");
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    createScheduledMeetingBot.mockResolvedValue({
      meetingId: "11111111-1111-4111-8111-111111111111",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    getTeamBotProfile.mockResolvedValue({
      botName: "Deal Scribe",
      avatarJpegBase64: "custom-avatar",
    });
    scheduleRecallBot.mockResolvedValue({ id: "bot_123" });
    markMeetingBotScheduled.mockResolvedValue(undefined);

    const response = await postMeetingLink({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      botId: "bot_123",
      meetingId: "11111111-1111-4111-8111-111111111111",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      platform: "google_meet",
      status: "joining",
    });
    expect(createScheduledMeetingBot).toHaveBeenCalledWith({
      roomClient: {},
      workspace,
      organizationDomain: "example.com",
      sessionUser: {
        id: "user_123",
        email: "user@example.com",
        name: null,
      },
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      platform: "google_meet",
    });
    expect(scheduleRecallBot).toHaveBeenCalledWith({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      botName: "Deal Scribe",
      avatarJpegBase64: "custom-avatar",
      webhookUrl: "https://app.example.com/api/recall/webhook",
      metadata: {
        botName: "Deal Scribe",
        meetingId: "11111111-1111-4111-8111-111111111111",
      },
    });
    expect(markMeetingBotScheduled).toHaveBeenCalledWith({
      botName: "Deal Scribe",
      meetingId: "11111111-1111-4111-8111-111111111111",
      recallBotId: "bot_123",
    });
  });

  it("deduplicates a failed calendar meeting before asking to merge", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T12:15:00.000Z"));
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    findScheduledMeetingBotCalendarCandidates.mockResolvedValue([
      {
        action: "join",
        calendarEventId: "22222222-2222-4222-8222-222222222222",
        endedAt: "2026-07-22T12:30:00.000Z",
        startedAt: "2026-07-22T12:30:00.000Z",
        title: "IOSG <> Greenfield Capital",
      },
    ]);
    findMeetingBotRecoveryCandidates.mockResolvedValue([
      {
        calendarEventId: "22222222-2222-4222-8222-222222222222",
        endedAt: "2026-07-22T12:30:00.000Z",
        id: "11111111-1111-4111-8111-111111111111",
        startedAt: "2026-07-22T12:00:00.000Z",
        title: "IOSG <> Greenfield Capital",
      },
    ]);

    const response = await postMeetingLink({
      meetingUrl: "https://meet.google.com/new-call",
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      code: "potential_meetings_detected",
      potentialMeetings: [
        {
          action: "join",
          endedAt: "2026-07-22T12:30:00.000Z",
          id: "11111111-1111-4111-8111-111111111111",
          kind: "recent",
          startedAt: "2026-07-22T12:00:00.000Z",
          timing: "current",
          title: "IOSG <> Greenfield Capital",
        },
      ],
    });
    expect(createScheduledMeetingBot).not.toHaveBeenCalled();
  });

  it("returns the previous, current, and next meetings", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"));
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    findScheduledMeetingBotCalendarCandidates.mockResolvedValue([
      {
        action: "schedule",
        calendarEventId: "22222222-2222-4222-8222-222222222222",
        endedAt: "2026-07-22T12:00:00.000Z",
        startedAt: "2026-07-22T11:30:00.000Z",
        title: "Previous meeting",
      },
      {
        action: "join",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        endedAt: "2026-07-22T12:30:00.000Z",
        startedAt: "2026-07-22T12:00:00.000Z",
        title: "Current meeting",
      },
      {
        action: "schedule",
        calendarEventId: "44444444-4444-4444-8444-444444444444",
        endedAt: "2026-07-22T13:00:00.000Z",
        startedAt: "2026-07-22T12:30:00.000Z",
        title: "Next meeting",
      },
    ]);

    const response = await postMeetingLink({
      meetingUrl: "https://meet.google.com/new-call",
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "potential_meetings_detected",
      potentialMeetings: [
        { timing: "past", title: "Previous meeting" },
        { timing: "current", title: "Current meeting" },
        { timing: "future", title: "Next meeting" },
      ],
    });
    expect(createScheduledMeetingBot).not.toHaveBeenCalled();
  });

  it("returns a nearby calendar meeting when there is no recent failure", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T12:15:00.000Z"));
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    findScheduledMeetingBotCalendarCandidates.mockResolvedValue([
      {
        action: "schedule",
        calendarEventId: "22222222-2222-4222-8222-222222222222",
        endedAt: "2026-07-22T13:00:00.000Z",
        startedAt: "2026-07-22T12:30:00.000Z",
        title: "IOSG <> Faves",
      },
    ]);

    const response = await postMeetingLink({
      meetingUrl: "https://meet.google.com/new-call",
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      code: "potential_meetings_detected",
      potentialMeetings: [
        {
          action: "schedule",
          endedAt: "2026-07-22T13:00:00.000Z",
          id: "22222222-2222-4222-8222-222222222222",
          kind: "calendar",
          startedAt: "2026-07-22T12:30:00.000Z",
          timing: "future",
          title: "IOSG <> Faves",
        },
      ],
    });
  });

  it("applies a confirmed calendar match", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    createScheduledMeetingBot.mockResolvedValue({
      meetingId: "11111111-1111-4111-8111-111111111111",
      recallBotId: "existing_bot",
      startAt: "2026-07-22T12:30:00.000Z",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    joinScheduledMeetingBotNow.mockResolvedValue({
      botId: "existing_bot",
      meetingId: "11111111-1111-4111-8111-111111111111",
    });

    const response = await postMeetingLink({
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingUrl: "https://meet.google.com/new-call",
    });

    expect(response.status).toBe(200);
    expect(createScheduledMeetingBot).toHaveBeenCalledWith({
      roomClient: {},
      workspace,
      organizationDomain: "example.com",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingUrl: "https://meet.google.com/new-call",
      platform: "google_meet",
      sessionUser: {
        id: "user_123",
        email: "user@example.com",
        name: null,
      },
    });
    expect(findScheduledMeetingBotCalendarCandidates).not.toHaveBeenCalled();
  });

  it("creates a separate meeting without calendar matching", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    createScheduledMeetingBot.mockResolvedValue({
      meetingId: "11111111-1111-4111-8111-111111111111",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    scheduleRecallBot.mockResolvedValue({ id: "new_bot" });

    const response = await postMeetingLink({
      createSeparateMeeting: true,
      meetingUrl: "https://meet.google.com/new-call",
    });

    expect(response.status).toBe(200);
    expect(createScheduledMeetingBot).toHaveBeenCalledWith({
      roomClient: {},
      workspace,
      organizationDomain: "example.com",
      meetingUrl: "https://meet.google.com/new-call",
      platform: "google_meet",
      sessionUser: {
        id: "user_123",
        email: "user@example.com",
        name: null,
      },
      skipCalendarMatch: true,
    });
  });

  it("records a confirmed replacement link under the current meeting", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    prepareMeetingBotRecovery.mockResolvedValue({
      meetingId: "11111111-1111-4111-8111-111111111111",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    scheduleRecallBot.mockResolvedValue({ id: "replacement_bot" });

    const response = await postMeetingLink({
      meetingUrl: "https://meet.google.com/new-call",
      recoveryMeetingId: "11111111-1111-4111-8111-111111111111",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      meetingId: "11111111-1111-4111-8111-111111111111",
      status: "joining",
    });
    expect(prepareMeetingBotRecovery).toHaveBeenCalledWith({
      workspace,
      meetingId: "11111111-1111-4111-8111-111111111111",
      meetingUrl: "https://meet.google.com/new-call",
      platform: "google_meet",
      sessionUser: {
        id: "user_123",
        email: "user@example.com",
        name: null,
      },
    });
    expect(createScheduledMeetingBot).not.toHaveBeenCalled();
  });

  it("marks a resumed meeting bot so later recordings append", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    prepareMeetingBotRecovery.mockResolvedValue({
      meetingId: "11111111-1111-4111-8111-111111111111",
      resumeRecording: true,
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    scheduleRecallBot.mockResolvedValue({ id: "resumed_bot" });

    const response = await postMeetingLink({
      meetingUrl: "https://zoom.us/j/8436420171",
      recoveryMeetingId: "11111111-1111-4111-8111-111111111111",
    });

    expect(response.status).toBe(200);
    expect(scheduleRecallBot).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          meetingId: "11111111-1111-4111-8111-111111111111",
          resumeRecording: "true",
        }),
      }),
    );
  });

  it("schedules a Recall bot for Zoom links", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com/");
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    createScheduledMeetingBot.mockResolvedValue({
      meetingId: "22222222-2222-4222-8222-222222222222",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    scheduleRecallBot.mockResolvedValue({ id: "bot_456" });
    markMeetingBotScheduled.mockResolvedValue(undefined);

    const response = await postMeetingLink({
      meetingUrl: "https://zoom.us/j/123456789",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      botId: "bot_456",
      meetingId: "22222222-2222-4222-8222-222222222222",
      platform: "zoom",
      status: "joining",
    });
  });

  it("schedules a Recall bot for Zoom personal room links", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com/");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: {
            location:
              "https://iosg-vc.zoom.us/j/1234567890?pwd=ZmFrZS1wYXNzd29yZA&_x_zm_rtaid=tracking",
          },
        }),
      ),
    );
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    createScheduledMeetingBot.mockResolvedValue({
      meetingId: "22222222-2222-4222-8222-222222222222",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    scheduleRecallBot.mockResolvedValue({ id: "bot_456" });
    markMeetingBotScheduled.mockResolvedValue(undefined);

    const meetingUrl = "https://iosg-vc.zoom.us/my/test?pwd=ZmFrZS1wYXNzd29yZA";
    const canonicalMeetingUrl =
      "https://zoom.us/j/1234567890?pwd=ZmFrZS1wYXNzd29yZA";
    const response = await postMeetingLink({ meetingUrl });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      botId: "bot_456",
      meetingId: "22222222-2222-4222-8222-222222222222",
      meetingUrl: canonicalMeetingUrl,
      platform: "zoom",
      status: "joining",
    });
    expect(createScheduledMeetingBot).toHaveBeenCalledWith({
      roomClient: {},
      workspace,
      organizationDomain: "example.com",
      sessionUser: {
        id: "user_123",
        email: "user@example.com",
        name: null,
      },
      meetingUrl: canonicalMeetingUrl,
      platform: "zoom",
    });
  });

  it("passes a matched calendar start time to Recall scheduling", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com/");
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    createScheduledMeetingBot.mockResolvedValue({
      meetingId: "22222222-2222-4222-8222-222222222222",
      teamId: "22222222-2222-4222-8222-222222222222",
      startAt: "2026-07-02T02:00:00.000Z",
    });
    scheduleRecallBot.mockResolvedValue({ id: "bot_456" });
    markMeetingBotScheduled.mockResolvedValue(undefined);

    const meetingUrl = "https://zoom.us/j/8851797582";
    const response = await postMeetingLink({
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingUrl,
    });

    expect(response.status).toBe(200);
    expect(scheduleRecallBot).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingUrl,
        startAt: "2026-07-02T02:00:00.000Z",
      }),
    );
  });

  it("asks an existing scheduled calendar bot to join now", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    createScheduledMeetingBot.mockResolvedValue({
      meetingId: "22222222-2222-4222-8222-222222222222",
      teamId: "22222222-2222-4222-8222-222222222222",
      startAt: "2026-07-02T02:00:00.000Z",
      recallBotId: "existing_bot",
    });
    joinScheduledMeetingBotNow.mockResolvedValue({
      botId: "adhoc_bot",
      meetingId: "22222222-2222-4222-8222-222222222222",
    });

    const meetingUrl = "https://zoom.us/j/8851797582";
    const response = await postMeetingLink({
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingUrl,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      botId: "adhoc_bot",
      meetingId: "22222222-2222-4222-8222-222222222222",
      meetingUrl,
      platform: "zoom",
      status: "joining",
    });
    expect(joinScheduledMeetingBotNow).toHaveBeenCalledWith({
      meetingId: "22222222-2222-4222-8222-222222222222",
      sessionUser: {
        id: "user_123",
        email: "user@example.com",
        name: null,
      },
    });
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(markMeetingBotScheduled).not.toHaveBeenCalled();
  });

  it("rejects unsupported meeting links", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });

    const response = await postMeetingLink({
      meetingUrl: "https://example.com/meeting",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Unsupported meeting link",
    });
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(createScheduledMeetingBot).not.toHaveBeenCalled();
  });

  it("does not send a bot when a Microsoft Teams link is pasted", async () => {
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });

    const response = await postMeetingLink({
      meetingUrl:
        "https://teams.microsoft.com/l/meetup-join/19%3ameeting_example%40thread.v2/0",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Unsupported meeting link",
    });
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(createScheduledMeetingBot).not.toHaveBeenCalled();
  });

  it("explains provider billing when adding a Meet bot from the choice dialog", async () => {
    const { RecallBotSchedulingError } = await import("@/lib/vendors/recall");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    getCurrentUser.mockResolvedValue({ id: "user_123", email: "user@example.com" });
    createScheduledMeetingBot.mockResolvedValue({ meetingId: "meeting", teamId: "team" });
    scheduleRecallBot.mockRejectedValue(new RecallBotSchedulingError(402, "Payment Required"));

    const response = await postMeetingLink({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      createSeparateMeeting: true,
      showExistingBot: true,
    });

    expect(response.status).toBe(402);
    await expect(response.json()).resolves.toMatchObject({
      code: "bot_provider_payment_required",
      error: "Tape couldn’t add the bot because the team’s recording account needs more credits. To record now, use Tape Desktop on your Mac. Ask your Tape admin to add credits.",
    });
    expect(markMeetingBotFailed).toHaveBeenCalledWith({ meetingId: "meeting" });
  });

  it("returns 502 when Recall scheduling fails", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    createScheduledMeetingBot.mockResolvedValue({
      meetingId: "11111111-1111-4111-8111-111111111111",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    scheduleRecallBot.mockRejectedValue(new Error("Recall unavailable"));
    markMeetingBotFailed.mockResolvedValue(undefined);

    const response = await postMeetingLink({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
    });

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: "Meeting bot unavailable",
    });
    expect(markMeetingBotFailed).toHaveBeenCalledWith({
      meetingId: "11111111-1111-4111-8111-111111111111",
    });
  });

  it("deletes a Recall bot when storing its id fails", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    getCurrentUser.mockResolvedValue({
      id: "user_123",
      email: "user@example.com",
      name: null,
    });
    createScheduledMeetingBot.mockResolvedValue({
      meetingId: "11111111-1111-4111-8111-111111111111",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    scheduleRecallBot.mockResolvedValue({ id: "orphan_candidate" });
    markMeetingBotScheduled.mockRejectedValue(new Error("database unavailable"));
    retireScheduledRecallBot.mockResolvedValue(undefined);
    markMeetingBotFailed.mockResolvedValue(undefined);

    const response = await postMeetingLink({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
    });

    expect(response.status).toBe(502);
    expect(retireScheduledRecallBot).toHaveBeenCalledWith("orphan_candidate");
    expect(markMeetingBotFailed).toHaveBeenCalledWith({
      meetingId: "11111111-1111-4111-8111-111111111111",
    });
  });
});
