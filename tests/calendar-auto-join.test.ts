import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncedCalendarEvent } from "@/lib/calendar-event-matching";

import { findActiveMeetingBot, shareActiveMeetingBot } from "@/lib/meeting-bot-room";

vi.mock("@/lib/meeting-bot-room", () => ({
  findActiveMeetingBot: vi.fn(async () => null),
  shareActiveMeetingBot: vi.fn(),
  withMeetingBotRoomLock: vi.fn(async (_room, operation) => operation({})),
}));
import { PgDialect } from "drizzle-orm/pg-core";

vi.mock("@/lib/provider-credit", () => ({
  assertWorkspaceHasProviderCredit: vi.fn(),
}));

const {
  applyMeetingShareRules,
  deleteRecallCalendarEventBot,
  deleteScheduledRecallBot,
  emitTelemetryLog,
  getDatabaseClaimsJson,
  getTeamBotProfile,
  cancelLocationRemindersForMeeting,
  hasUndispatchedLocationReminder,
  insert,
  randomUUID,
  retrieveRecallBot,
  scheduleLocationReminder,
  scheduleRecallCalendarEventBot,
  scheduleRecallBot,
  select,
  syncMeetingParticipantAccess,
  retireRecallCalendarEventBot,
  retireScheduledRecallBot,
  update,
  updateScheduledRecallBot,
} = vi.hoisted(() => ({
  applyMeetingShareRules: vi.fn(),
  deleteRecallCalendarEventBot: vi.fn(),
  deleteScheduledRecallBot: vi.fn(),
  emitTelemetryLog: vi.fn(),
  getDatabaseClaimsJson: vi.fn(),
  getTeamBotProfile: vi.fn(),
  cancelLocationRemindersForMeeting: vi.fn(),
  hasUndispatchedLocationReminder: vi.fn(),
  insert: vi.fn(),
  randomUUID: vi.fn(),
  retrieveRecallBot: vi.fn(),
  scheduleLocationReminder: vi.fn(),
  scheduleRecallCalendarEventBot: vi.fn(),
  scheduleRecallBot: vi.fn(),
  select: vi.fn(),
  syncMeetingParticipantAccess: vi.fn(),
  retireRecallCalendarEventBot: vi.fn(),
  retireScheduledRecallBot: vi.fn(),
  update: vi.fn(),
  updateScheduledRecallBot: vi.fn(),
}));

vi.mock("node:crypto", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:crypto")>(),
  randomUUID,
}));

vi.mock("@/db/rls-context", () => ({
  getDatabaseClaimsJson,
}));

vi.mock("@/lib/meeting-share-rules", () => ({
  applyMeetingShareRules,
}));

vi.mock("@/lib/meeting-bot-retirement", () => ({
  retireRecallCalendarEventBot,
  retireScheduledRecallBot,
}));

vi.mock("@/lib/location-reminders", () => ({
  cancelLocationRemindersForMeeting,
  hasUndispatchedLocationReminder,
  scheduleLocationReminder,
}));

vi.mock("@/lib/meeting-participant-access", () => ({
  syncMeetingParticipantAccess,
}));

vi.mock("@/lib/telemetry/server", () => ({ emitTelemetryLog }));

vi.mock("@/db/client", () => ({
  db: {
    insert,
    select,
    update,
  },
}));

vi.mock("@/lib/vendors/recall", async (importOriginal) => ({
  RecallBotRetrievalError: (
    await importOriginal<typeof import("@/lib/vendors/recall")>()
  ).RecallBotRetrievalError,
  deleteRecallCalendarEventBot,
  deleteScheduledRecallBot,
  retrieveRecallBot,
  scheduleRecallCalendarEventBot,
  scheduleRecallBot,
  updateScheduledRecallBot,
}));

vi.mock("@/lib/meeting-bot-profile", () => ({
  getCalendarMeetingBotProfile: getTeamBotProfile,
  getTeamBotProfile,
  getMeetingBotMetadata: (profile: {
    botName: string;
    avatarJpegBase64: string | null;
  }) => (profile.botName === "IOSG Old Friend" ? {} : { botName: profile.botName }),
  getMeetingBotRecallCreateInput: (profile: {
    botName: string;
    avatarJpegBase64: string | null;
  }) => ({
    botName: profile.botName,
    ...(profile.avatarJpegBase64
      ? { avatarJpegBase64: profile.avatarJpegBase64 }
      : {}),
  }),
  getMeetingBotRecallUpdateInput: (profile: {
    botName: string;
    avatarJpegBase64: string | null;
  }) => ({
    ...(profile.botName === "IOSG Old Friend"
      ? {}
      : { botName: profile.botName }),
    ...(profile.avatarJpegBase64
      ? { avatarJpegBase64: profile.avatarJpegBase64 }
      : {}),
  }),
}));

function selectRows(rows: unknown[]) {
  const chain = {
    from: vi.fn(() => chain),
    innerJoin: vi.fn(() => chain),
    limit: vi.fn().mockResolvedValue(rows),
    orderBy: vi.fn(() => chain),
    where: vi.fn(() => chain),
  };

  return chain;
}

describe("calendar auto join", () => {
  beforeEach(() => {
    getDatabaseClaimsJson.mockReturnValue('{"app_context_trusted":true}');
    randomUUID.mockReturnValue(
      "44444444-4444-4444-8444-444444444444",
    );
    deleteRecallCalendarEventBot.mockResolvedValue({});
    deleteScheduledRecallBot.mockResolvedValue({});
    cancelLocationRemindersForMeeting.mockResolvedValue(undefined);
    hasUndispatchedLocationReminder.mockResolvedValue(false);
    scheduleLocationReminder.mockResolvedValue({
      id: "66666666-6666-4666-8666-666666666666",
    });
    applyMeetingShareRules.mockResolvedValue({ sharedCount: 0 });
    syncMeetingParticipantAccess.mockResolvedValue({
      attendeeCount: 0,
      internalParticipantCount: 0,
    });
    retireRecallCalendarEventBot.mockResolvedValue(undefined);
    retireScheduledRecallBot.mockResolvedValue(undefined);
    getTeamBotProfile.mockResolvedValue({
      botName: "IOSG Old Friend",
      avatarJpegBase64: null,
    });
  });

  afterEach(() => {
    applyMeetingShareRules.mockReset();
    deleteRecallCalendarEventBot.mockReset();
    deleteScheduledRecallBot.mockReset();
    emitTelemetryLog.mockReset();
    getDatabaseClaimsJson.mockReset();
    getTeamBotProfile.mockReset();
    cancelLocationRemindersForMeeting.mockReset();
    hasUndispatchedLocationReminder.mockReset();
    insert.mockReset();
    randomUUID.mockReset();
    retrieveRecallBot.mockReset();
    scheduleLocationReminder.mockReset();
    scheduleRecallCalendarEventBot.mockReset();
    scheduleRecallBot.mockReset();
    select.mockReset();
    syncMeetingParticipantAccess.mockReset();
    retireRecallCalendarEventBot.mockReset();
    retireScheduledRecallBot.mockReset();
    update.mockReset();
    updateScheduledRecallBot.mockReset();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetModules();
  });

  it("extracts a conferencing meeting link when the calendar event has no location", async () => {
    const { findCalendarMeetingUrl } = await import("@/lib/calendar-auto-join");

    expect(
      findCalendarMeetingUrl({
        externalEventId: "google_event_123",
        title: "Partner sync",
        startsAt: "2026-06-30T12:00:00.000Z",
        location: null,
        conferenceData: {
          entryPoints: [
            {
              entryPointType: "video",
              uri: "https://meet.google.com/abc-defg-hij",
            },
          ],
        },
      }),
    ).toBe("https://meet.google.com/abc-defg-hij");
  });

  it.each([
    ["IOSG 12F", true],
    ["123 Main St, New York", true],
    ["Room 2 https://meet.google.com/abc-defg-hij", true],
    ["https://maps.google.com/?q=HQ", true],
    ["https://maps.app.goo.gl/example", true],
    ["Online", false],
    ["Virtual", false],
    ["Google Meet https://meet.google.com/abc-defg-hij", false],
    ["https://zoom.us/j/1234567890", false],
    ["Zoom.us/j/1234567890", false],
    ["Microsoft Teams", false],
    ["Microsoft Teams Meeting", false],
    ["Zoom Meeting", false],
    ["meet.google.com/abc-defg-hij", false],
    ["", false],
    [null, false],
  ])("classifies physical location %s as %s", async (location, expected) => {
    const { hasPhysicalCalendarLocation, findCalendarMeetingUrl } = await import("@/lib/calendar-auto-join");
    expect(hasPhysicalCalendarLocation(location)).toBe(expected);
    expect(findCalendarMeetingUrl({
      externalEventId: "event",
      startsAt: "2099-06-30T12:00:00.000Z",
      title: "Lunch",
      location,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
    })).toBe(expected ? null : "https://meet.google.com/abc-defg-hij");
  });

  it("normalizes bare Zoom links from calendar text", async () => {
    const { findCalendarMeetingUrl } = await import("@/lib/calendar-auto-join");

    expect(
      findCalendarMeetingUrl({
        externalEventId: "google_event_123",
        title: "Partner sync",
        startsAt: "2026-06-30T12:00:00.000Z",
        description: "Join Zoom.us/j/1234567890",
      }),
    ).toBe("https://zoom.us/j/1234567890");
  });

  it("ignores physical map URLs in the calendar location", async () => {
    const { findCalendarMeetingUrl } = await import("@/lib/calendar-auto-join");

    expect(
      findCalendarMeetingUrl({
        externalEventId: "google_event_123",
        title: "Office sync",
        startsAt: "2026-06-30T12:00:00.000Z",
        location: "HQ 12F https://maps.google.com/?q=HQ",
      }),
    ).toBeNull();
  });

  it("identifies Luma and Partiful imports without using the event title", async () => {
    const { getIgnoredCalendarEventSource } = await import(
      "@/lib/calendar-auto-join"
    );
    const event = {
      externalEventId: "google_event_123",
      title: "Build Your First App with Replit Workshop",
      startsAt: "2026-08-01T16:00:00.000Z",
    };

    expect(
      getIgnoredCalendarEventSource({
        ...event,
        description:
          "For the latest information, visit: https://luma.com/event/evt-example",
      }),
    ).toBe("luma");
    expect(
      getIgnoredCalendarEventSource({
        ...event,
        location: "https://lu.ma/example",
      }),
    ).toBe("luma");
    expect(
      getIgnoredCalendarEventSource({
        ...event,
        description: "https://partiful.com/e/601HMiX2MyXcqNSetMPK",
      }),
    ).toBe("partiful");
    expect(getIgnoredCalendarEventSource(event)).toBeNull();
    expect(
      getIgnoredCalendarEventSource({
        ...event,
        description:
          "Partner meeting agenda\nDiscuss https://luma.com/event/evt-example",
      }),
    ).toBeNull();
  });

  it.each([false, true])("does not recreate a removed occurrence on sync or repair (%s)", async historicalRepair => {
    insert.mockReturnValueOnce({ values: () => ({ onConflictDoUpdate: () => ({
      returning: async () => [{ id: "event", removed: true }],
    }) }) });
    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");
    const result = await autoJoinCalendarEvent({
      connection: { id: "c", teamId: "t", userId: "u", autoJoinEnabled: true },
      event: {
        externalEventId: "e", startsAt: historicalRepair ? "2020-01-01" : "2099-01-01",
        title: "Sync", meetingUrl: "https://meet.google.com/abc-defg-hij",
      },
      historicalRepair,
    });
    expect(result.action).toBe("skipped");
    expect(insert).toHaveBeenCalledTimes(1);
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
  });

  it("preserves a successful auto-join outcome when telemetry fails", async () => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([
        {
          id: "33333333-3333-4333-8333-333333333333",
          teamMeetingKey: null,
        },
      ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });
    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey: "old_location_key",
        title: "Build Your First App with Replit Workshop",
        titleSource: "calendar",
        platform: "google_meet",
        recallBotId: "active_bot",
        recallRecordingId: null,
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        startedAt: new Date("2026-08-01T16:00:00.000Z"),
        endedAt: new Date("2026-08-01T17:00:00.000Z"),
        status: "recording",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    emitTelemetryLog.mockImplementationOnce(() => {
      throw new Error("telemetry unavailable");
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: false,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "66666666-6666-4666-8666-666666666666",
          title: "Build Your First App with Replit Workshop",
          startsAt: "2026-08-01T16:00:00.000Z",
          endsAt: "2026-08-01T17:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
          location: "Online",
          description:
            "For the latest information, visit: https://luma.com/event/evt-example",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      reason: "ignored_event",
    });

    expect(calendarEventValues).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingUrl: null,
        teamMeetingKey: null,
      }),
    );
    const conflictUpdate =
      calendarEventOnConflictDoUpdate.mock.calls[0]?.[0] as {
        set: { teamMeetingKey: unknown };
        setWhere: Parameters<PgDialect["sqlToQuery"]>[0];
      };
    expect(conflictUpdate.set.teamMeetingKey).toBeNull();
    expect(new PgDialect().sqlToQuery(conflictUpdate.setWhere).sql).toContain(
      "is distinct from excluded.team_meeting_key",
    );
    expect(cancelLocationRemindersForMeeting).toHaveBeenCalledWith(
      "44444444-4444-4444-8444-444444444444",
    );
    expect(retireRecallCalendarEventBot).toHaveBeenCalledWith({
      botId: "active_bot",
      calendarEventId: "66666666-6666-4666-8666-666666666666",
    });
    expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(deleteScheduledRecallBot).not.toHaveBeenCalled();
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "cancelled",
        teamMeetingKey: null,
      }),
    );
    expect(scheduleLocationReminder).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(syncMeetingParticipantAccess).not.toHaveBeenCalled();
    expect(applyMeetingShareRules).not.toHaveBeenCalled();
  });

  it.each([
    ["Build Your First App with Replit Workshop", "ready", "https://partiful.com/e/601HMiX2MyXcqNSetMPK"],
    ["Flight to Newark (UA 274)", "recording", null],
    ["Reservation at Blue Blossom", "recording", null],
    ["Reservation at Blue Blossom", "ready", null],
  ])("preserves %s when its recording is %s", async (title, status, description) => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([
        {
          id: "33333333-3333-4333-8333-333333333333",
          teamMeetingKey: null,
        },
      ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });
    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        recallBotId: "recorded_bot",
        recallRecordingId: "recording_123",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        status,
      },
    ]);

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          title,
          startsAt: "2026-07-01T16:00:00.000Z",
          endsAt: "2026-07-01T17:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
          description,
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      reason: "ignored_event",
    });

    expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(deleteScheduledRecallBot).not.toHaveBeenCalled();
    expect(cancelLocationRemindersForMeeting).toHaveBeenCalledWith(
      "44444444-4444-4444-8444-444444444444",
    );
    expect(syncMeetingParticipantAccess).not.toHaveBeenCalled();
    expect(applyMeetingShareRules).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("schedules Recall for an auto join event with a meeting link and no location", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");

    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const meetingReturning = vi
      .fn()
      .mockResolvedValue([
        {
          id: "44444444-4444-4444-8444-444444444444",
          ownerUserId: "55555555-5555-4555-8555-555555555555",
        },
      ]);
    const meetingValues = vi.fn().mockReturnValue({ returning: meetingReturning });

    const existingLimit = vi.fn().mockResolvedValue([]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    const selectChain = {
      from: vi.fn(() => selectChain),
      innerJoin: vi.fn(() => selectChain),
      limit: existingLimit,
      orderBy: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
    };
    select.mockReturnValue(selectChain);
    update.mockReturnValue({ set: updateSet });
    getTeamBotProfile.mockResolvedValue({
      botName: "Deal Scribe",
      avatarJpegBase64: "custom-avatar",
    });
    scheduleRecallBot.mockResolvedValue({ id: "bot_123" });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
          workspaceDomain: "iosg.vc",
          workspaceName: "IOSG Ventures",
        },
        event: {
          externalEventId: "google_event_123",
          title: "Google Meet",
          startsAt: "2026-06-30T12:00:00.000Z",
          endsAt: null,
          attendeeEmails: [
            "founder@nascent.xyz",
            "alice@iosg.vc",
          ],
          location: null,
          conferenceData: {
            entryPoints: [
              {
                entryPointType: "video",
                uri: "https://meet.google.com/abc-defg-hij",
              },
            ],
          },
        },
      }),
    ).resolves.toEqual({
      action: "scheduled",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      platform: "google_meet",
      recallBotId: "bot_123",
    });

    expect(calendarEventValues).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "11111111-1111-4111-8111-111111111111",
        externalEventId: "google_event_123",
        location: null,
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        teamId: "22222222-2222-4222-8222-222222222222",
      }),
    );
    expect(meetingValues).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        platform: "google_meet",
        status: "scheduled",
        teamId: "22222222-2222-4222-8222-222222222222",
        title: "IOSG Ventures <> Nascent",
      }),
    );
    expect(syncMeetingParticipantAccess).toHaveBeenCalledWith({
      attendeeEmails: ["founder@nascent.xyz", "alice@iosg.vc"],
      meetingId: "44444444-4444-4444-8444-444444444444",
      ownerUserId: "55555555-5555-4555-8555-555555555555",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    expect(applyMeetingShareRules).toHaveBeenCalledWith({
      connectionId: expect.any(String),
      externalEventId: expect.any(String),
      attendeeEmails: ["founder@nascent.xyz", "alice@iosg.vc"],
      meetingId: "44444444-4444-4444-8444-444444444444",
      ownerUserId: "55555555-5555-4555-8555-555555555555",
      teamId: "22222222-2222-4222-8222-222222222222",
      title: "IOSG Ventures <> Nascent",
      workspaceDomain: "iosg.vc",
    });
    expect(scheduleRecallBot).toHaveBeenCalledWith({
      botName: "Deal Scribe",
      avatarJpegBase64: "custom-avatar",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      metadata: {
        botName: "Deal Scribe",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        meetingId: "44444444-4444-4444-8444-444444444444",
      },
      startAt: "2026-06-30T12:00:00.000Z",
      webhookUrl: "https://app.example.com/api/recall/webhook",
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: "bot_123",
      }),
    );
  });

  it("shares an active manual recording when calendar auto join runs for the same room", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-30T12:00:15.000Z"));
    insert.mockReturnValueOnce({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: "calendar-event" }]),
        }),
      }),
    });
    select.mockReturnValueOnce(selectRows([]));
    const meetingUrl = "https://meet.google.com/abc-defg-hij";
    const activeBot = {
      id: "manual-meeting",
      owner_user_id: "manual-user",
      meeting_url: meetingUrl,
      recall_bot_id: "manual-bot",
      starts_later: false,
      bot_status: "joining" as const,
      hasOtherBot: false,
    };
    vi.mocked(findActiveMeetingBot).mockResolvedValueOnce(activeBot);
    vi.mocked(shareActiveMeetingBot).mockResolvedValueOnce(true);

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");
    const outcome = await autoJoinCalendarEvent({
      connection: {
        autoJoinEnabled: true,
        id: "calendar",
        teamId: "team",
        userId: "calendar-user",
      },
      event: {
        externalEventId: "event",
        title: "Same room",
        startsAt: "2026-06-30T12:00:00.000Z",
        endsAt: "2026-06-30T12:30:00.000Z",
        meetingUrl,
      },
    });

    expect(outcome).toMatchObject({ action: "skipped", meetingId: activeBot.id });
    expect(shareActiveMeetingBot).toHaveBeenCalledWith({}, activeBot, {
      meetingUrl,
      teamId: "team",
      userId: "calendar-user",
    });
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
  });

  it("schedules distinct bots for simultaneous meetings and deduplicates a repeated event", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");

    const firstTeamMeetingKey =
      "team:22222222-2222-4222-8222-222222222222:start:2099-08-20T15:00:00.000Z:url:https://meet.google.com/aaa-bbbb-ccc";
    const secondTeamMeetingKey =
      "team:22222222-2222-4222-8222-222222222222:start:2099-08-20T15:00:00.000Z:url:https://zoom.us/j/2345678901";
    const firstCalendarEventValues = vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([
          {
            id: "33333333-3333-4333-8333-333333333333",
            teamMeetingKey: firstTeamMeetingKey,
          },
        ]),
      }),
    });
    const secondCalendarEventValues = vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([
          {
            id: "66666666-6666-4666-8666-666666666666",
            teamMeetingKey: secondTeamMeetingKey,
          },
        ]),
      }),
    });
    const repeatedCalendarEventValues = vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([]),
      }),
    });
    const firstMeetingValues = vi.fn().mockResolvedValue(undefined);
    const secondMeetingValues = vi.fn().mockResolvedValue(undefined);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert
      .mockReturnValueOnce({ values: firstCalendarEventValues })
      .mockReturnValueOnce({ values: firstMeetingValues })
      .mockReturnValueOnce({ values: secondCalendarEventValues })
      .mockReturnValueOnce({ values: secondMeetingValues })
      .mockReturnValueOnce({ values: repeatedCalendarEventValues });
    select
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(
        selectRows([
          {
            id: "33333333-3333-4333-8333-333333333333",
            teamMeetingKey: firstTeamMeetingKey,
          },
        ]),
      )
      .mockReturnValueOnce(
        selectRows([
          {
            id: "44444444-4444-4444-8444-444444444444",
            ownerUserId: "55555555-5555-4555-8555-555555555555",
            calendarEventId: "33333333-3333-4333-8333-333333333333",
            teamMeetingKey: firstTeamMeetingKey,
            title: "Overlap A",
            titleSource: "calendar",
            platform: "google_meet",
            recallBotId: "bot_one",
            recallRecordingId: null,
            meetingUrl: "https://meet.google.com/aaa-bbbb-ccc",
            startedAt: new Date("2099-08-20T15:00:00.000Z"),
            endedAt: new Date("2099-08-20T15:30:00.000Z"),
            status: "scheduled",
          },
        ]),
      );
    update.mockReturnValue({ set: updateSet });
    randomUUID
      .mockReturnValueOnce("44444444-4444-4444-8444-444444444444")
      .mockReturnValueOnce("77777777-7777-4777-8777-777777777777");
    scheduleRecallBot
      .mockResolvedValueOnce({ id: "bot_one" })
      .mockResolvedValueOnce({ id: "bot_two" });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");
    const connection = {
      id: "11111111-1111-4111-8111-111111111111",
      teamId: "22222222-2222-4222-8222-222222222222",
      userId: "55555555-5555-4555-8555-555555555555",
      autoJoinEnabled: true,
    };
    const firstEvent = {
      externalEventId: "overlap_event_one",
      title: "Overlap A",
      startsAt: "2099-08-20T15:00:00.000Z",
      endsAt: "2099-08-20T15:30:00.000Z",
      meetingUrl: "https://meet.google.com/aaa-bbbb-ccc",
    };

    await expect(
      autoJoinCalendarEvent({ connection, event: firstEvent }),
    ).resolves.toMatchObject({
      action: "scheduled",
      meetingId: "44444444-4444-4444-8444-444444444444",
      recallBotId: "bot_one",
    });
    await expect(
      autoJoinCalendarEvent({
        connection,
        event: {
          externalEventId: "overlap_event_two",
          title: "Overlap B",
          startsAt: "2099-08-20T15:00:00.000Z",
          endsAt: "2099-08-20T15:45:00.000Z",
          meetingUrl: "https://zoom.us/j/2345678901",
        },
      }),
    ).resolves.toMatchObject({
      action: "scheduled",
      meetingId: "77777777-7777-4777-8777-777777777777",
      recallBotId: "bot_two",
    });
    await expect(
      autoJoinCalendarEvent({ connection, event: firstEvent }),
    ).resolves.toMatchObject({
      action: "skipped",
      meetingId: "44444444-4444-4444-8444-444444444444",
      reason: "already_scheduled",
    });

    const firstMeeting = firstMeetingValues.mock.calls[0]?.[0] as {
      teamMeetingKey: string;
    };
    const secondMeeting = secondMeetingValues.mock.calls[0]?.[0] as {
      teamMeetingKey: string;
    };
    expect(firstMeeting.teamMeetingKey).toBe(firstTeamMeetingKey);
    expect(secondMeeting.teamMeetingKey).toBe(secondTeamMeetingKey);
    expect(firstMeeting.teamMeetingKey).not.toBe(secondMeeting.teamMeetingKey);
    expect(scheduleRecallBot).toHaveBeenCalledTimes(2);
    expect(scheduleRecallBot).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        meetingUrl: "https://meet.google.com/aaa-bbbb-ccc",
        startAt: "2099-08-20T15:00:00.000Z",
      }),
    );
    expect(scheduleRecallBot).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        meetingUrl: "https://zoom.us/j/2345678901",
        startAt: "2099-08-20T15:00:00.000Z",
      }),
    );
    expect(emitTelemetryLog).toHaveBeenNthCalledWith(1, {
      attributes: {
        action: "scheduled",
        duration_ms: expect.any(Number),
        platform: "google_meet",
        reason: "completed",
      },
      eventName: "calendar.auto_join.outcome",
    });
    expect(emitTelemetryLog).toHaveBeenNthCalledWith(2, {
      attributes: {
        action: "scheduled",
        duration_ms: expect.any(Number),
        platform: "zoom",
        reason: "completed",
      },
      eventName: "calendar.auto_join.outcome",
    });
    expect(emitTelemetryLog).toHaveBeenNthCalledWith(3, {
      attributes: {
        action: "skipped",
        duration_ms: expect.any(Number),
        platform: "google_meet",
        reason: "already_scheduled",
      },
      eventName: "calendar.auto_join.outcome",
    });
    expect(JSON.stringify(emitTelemetryLog.mock.calls)).not.toContain(
      "https://",
    );
  });

  it("creates a local recorder meeting for a past Microsoft Teams repair event", async () => {
    const teamsUrl =
      "https://teams.microsoft.com/l/meetup-join/19%3ameeting_example%40thread.v2/0";
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });
    const meetingReturning = vi.fn().mockResolvedValue([
      {
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        endedAt: new Date("2026-06-30T12:30:00.000Z"),
        id: "44444444-4444-4444-8444-444444444444",
        meetingUrl: teamsUrl,
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        platform: "microsoft_teams",
        recallBotId: null,
        recallRecordingId: null,
        startedAt: new Date("2026-06-30T12:00:00.000Z"),
        status: "missed",
        teamMeetingKey: null,
        title: "Microsoft Teams sync",
        titleSource: "calendar",
      },
    ]);
    const meetingValues = vi.fn().mockReturnValue({ returning: meetingReturning });
    const existingLimit = vi.fn().mockResolvedValue([]);

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    const teamsSelectChain = {
      from: vi.fn(() => teamsSelectChain),
      innerJoin: vi.fn(() => teamsSelectChain),
      limit: existingLimit,
      orderBy: vi.fn(() => teamsSelectChain),
      where: vi.fn(() => teamsSelectChain),
    };
    select.mockReturnValue(teamsSelectChain);

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        repairMode: true,
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_teams",
          title: "Microsoft Teams sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          endsAt: "2026-06-30T12:30:00.000Z",
          meetingUrl: teamsUrl,
        },
      }),
    ).resolves.toEqual({
      action: "scheduled",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: teamsUrl,
      platform: "microsoft_teams",
    });

    expect(meetingValues).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        meetingUrl: teamsUrl,
        platform: "microsoft_teams",
        status: "missed",
        title: "Microsoft Teams sync",
      }),
    );
    expect(syncMeetingParticipantAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingId: "44444444-4444-4444-8444-444444444444",
      }),
    );
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
  });

  it("reconciles one overlapping SDK fallback recording into a past Microsoft Teams event", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-01T13:00:00.000Z"));
    const teamsUrl =
      "https://teams.microsoft.com/l/meetup-join/19%3ameeting_example%40thread.v2/0";
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventValues = vi.fn(() => ({
      onConflictDoUpdate: vi.fn(() => ({
        returning: calendarEventReturning,
      })),
    }));
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn(() => ({ where: updateWhere }));
    const manualMeeting = {
      calendarEventId: null,
      endedAt: null,
      id: "44444444-4444-4444-8444-444444444444",
      meetingUrl: null,
      ownerUserId: "55555555-5555-4555-8555-555555555555",
      platform: "in_person",
      recallBotId: null,
      recallRecordingId: null,
      startedAt: new Date("2026-07-01T12:05:00.000Z"),
      status: "recording",
      teamMeetingKey: null,
      title: "Manual recording",
      titleSource: "calendar",
    };

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([manualMeeting]));
    update.mockReturnValue({ set: updateSet });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        repairMode: true,
        connection: {
          autoJoinEnabled: true,
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
        },
        event: {
          endsAt: "2026-07-01T12:30:00.000Z",
          externalEventId: "google_event_teams",
          meetingUrl: teamsUrl,
          startsAt: "2026-07-01T12:00:00.000Z",
          title: "Microsoft Teams sync",
        },
      }),
    ).resolves.toMatchObject({
      action: "scheduled",
      meetingId: manualMeeting.id,
      platform: "microsoft_teams",
    });

    expect(insert).toHaveBeenCalledOnce();
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        platform: "microsoft_teams",
        status: "recording",
      }),
    );
  });

  it("recovers a missed Microsoft Teams meeting when the event is rescheduled", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-01T11:00:00.000Z"));
    const teamsUrl =
      "https://teams.microsoft.com/l/meetup-join/19%3ameeting_example%40thread.v2/0";
    const calendarEventValues = vi.fn(() => ({
      onConflictDoUpdate: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([
          { id: "33333333-3333-4333-8333-333333333333" },
        ]),
      })),
    }));
    const updateSet = vi.fn(() => ({
      where: vi.fn().mockResolvedValue(undefined),
    }));

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValueOnce(
      selectRows([
        {
          calendarEventId: "33333333-3333-4333-8333-333333333333",
          endedAt: new Date("2026-07-01T10:30:00.000Z"),
          id: "44444444-4444-4444-8444-444444444444",
          meetingUrl: teamsUrl,
          ownerUserId: "55555555-5555-4555-8555-555555555555",
          platform: "microsoft_teams",
          recallBotId: null,
          recallRecordingId: null,
          startedAt: new Date("2026-07-01T10:00:00.000Z"),
          status: "missed",
          teamMeetingKey: "old_key",
          title: "Microsoft Teams sync",
          titleSource: "calendar",
        },
      ]),
    );
    update.mockReturnValue({ set: updateSet });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await autoJoinCalendarEvent({
      connection: {
        autoJoinEnabled: true,
        id: "11111111-1111-4111-8111-111111111111",
        teamId: "22222222-2222-4222-8222-222222222222",
        userId: "55555555-5555-4555-8555-555555555555",
      },
      event: {
        endsAt: "2026-07-01T12:30:00.000Z",
        externalEventId: "google_event_teams",
        meetingUrl: teamsUrl,
        startsAt: "2026-07-01T12:00:00.000Z",
        title: "Microsoft Teams sync",
      },
    });

    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: "microsoft_teams",
        status: "scheduled",
      }),
    );
  });

  it("reloads a Microsoft Teams meeting after a concurrent insert wins", async () => {
    const teamsUrl =
      "https://teams.microsoft.com/l/meetup-join/19%3ameeting_example%40thread.v2/0";
    const calendarEventValues = vi.fn(() => ({
      onConflictDoUpdate: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([
          { id: "33333333-3333-4333-8333-333333333333" },
        ]),
      })),
    }));
    const meetingValues = vi.fn().mockRejectedValue({
      code: "23505",
      constraint: "meetings_team_meeting_key_unique",
    });
    const concurrentMeeting = {
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      endedAt: new Date("2999-01-01T12:30:00.000Z"),
      id: "44444444-4444-4444-8444-444444444444",
      meetingUrl: teamsUrl,
      ownerUserId: "55555555-5555-4555-8555-555555555555",
      platform: "microsoft_teams",
      recallBotId: null,
      recallRecordingId: null,
      startedAt: new Date("2999-01-01T12:00:00.000Z"),
      status: "scheduled",
      teamMeetingKey: "concurrent_key",
      title: "Microsoft Teams sync",
      titleSource: "calendar",
    };

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([concurrentMeeting]));

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          autoJoinEnabled: true,
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
        },
        event: {
          endsAt: "2999-01-01T12:30:00.000Z",
          externalEventId: "google_event_teams",
          meetingUrl: teamsUrl,
          startsAt: "2999-01-01T12:00:00.000Z",
          title: "Microsoft Teams sync",
        },
      }),
    ).resolves.toMatchObject({
      action: "scheduled",
      meetingId: concurrentMeeting.id,
      platform: "microsoft_teams",
    });
  });

  it("accepts an unread canonical Microsoft Teams meeting conflict", async () => {
    const teamsUrl =
      "https://teams.microsoft.com/l/meetup-join/19%3ameeting_example%40thread.v2/0";
    const calendarEventValues = vi.fn(() => ({
      onConflictDoUpdate: vi.fn(() => ({
        returning: vi
          .fn()
          .mockResolvedValue([
            { id: "33333333-3333-4333-8333-333333333333" },
          ]),
      })),
    }));
    const meetingValues = vi.fn().mockRejectedValue(
      Object.assign(
        new Error(
          'duplicate key value violates unique constraint "meetings_team_meeting_key_unique"',
        ),
        { code: "23505" },
      ),
    );

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select.mockReturnValue(selectRows([]));

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          autoJoinEnabled: true,
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
        },
        event: {
          endsAt: "2999-01-01T12:30:00.000Z",
          externalEventId: "google_event_teams",
          meetingUrl: teamsUrl,
          startsAt: "2999-01-01T12:00:00.000Z",
          title: "Microsoft Teams sync",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingUrl: teamsUrl,
      reason: "already_scheduled",
    });
    expect(syncMeetingParticipantAccess).not.toHaveBeenCalled();
    expect(applyMeetingShareRules).not.toHaveBeenCalled();
  });

  it("does not rewrite a healthy meeting when the Recall event is unchanged", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-27T04:00:00.000Z"));

    const calendarEventReturning = vi.fn().mockResolvedValue([]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    insert.mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: calendarEventOnConflictDoUpdate,
      }),
    });
    select
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: "33333333-3333-4333-8333-333333333333",
                teamMeetingKey:
                  "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
              },
            ]),
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: "44444444-4444-4444-8444-444444444444",
                ownerUserId: "55555555-5555-4555-8555-555555555555",
                calendarEventId: "33333333-3333-4333-8333-333333333333",
                teamMeetingKey:
                  "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
                title: "Partner sync",
                titleSource: "calendar",
                platform: "google_meet",
                recallBotId: "bot_123",
                recallRecordingId: null,
                meetingUrl: "https://meet.google.com/abc-defg-hij",
                startedAt: new Date("2026-06-30T12:00:00.000Z"),
                endedAt: new Date("2026-06-30T12:30:00.000Z"),
                status: "scheduled",
              },
            ]),
          }),
        }),
      });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
          workspaceDomain: "example.com",
        },
        event: {
          attendeeEmails: ["kemi@mpch.com", "yiping@iosg.vc"],
          externalEventId: "google_event_123",
          recallCalendarEventId: "66666666-6666-4666-8666-666666666666",
          recallCalendarEventBots: [
            {
              botId: "bot_123",
              deduplicationKey:
                "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
            },
            {
              botId: "historical_bot",
              deduplicationKey: "historical-occurrence",
            },
          ],
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          endsAt: "2026-06-30T12:30:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
        repairMode: true,
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      reason: "already_scheduled",
    });

    expect(calendarEventOnConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ setWhere: expect.anything() }),
    );
    expect(syncMeetingParticipantAccess).toHaveBeenCalledWith({
      attendeeEmails: ["kemi@mpch.com", "yiping@iosg.vc"],
      meetingId: "44444444-4444-4444-8444-444444444444",
      ownerUserId: "55555555-5555-4555-8555-555555555555",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    expect(applyMeetingShareRules).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ["Flight to Newark (UA 274)", "San Francisco SFO"],
    ["Reservation at Blue Blossom", "Blue Blossom, New York"],
  ])("does not turn %s into a meeting", async (title, location) => {
    const returning = vi.fn().mockResolvedValue([{ id: "calendar_flight" }]);
    const values = vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue({ returning }),
    });
    insert.mockReturnValueOnce({ values });
    select.mockReturnValue({ from: () => ({ where: () => ({
      limit: vi.fn().mockResolvedValue([]),
    }) }) });
    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");
    await expect(autoJoinCalendarEvent({
      connection: { id: "connection", teamId: "team", userId: "user", autoJoinEnabled: true },
      event: {
        externalEventId: "excluded_event", title,
        startsAt: "2099-06-30T12:00:00.000Z", location,
        attendeeEmails: ["owner@iosg.vc", "guest@example.com"],
      },
    })).resolves.toMatchObject({ action: "skipped", reason: "ignored_event" });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(scheduleLocationReminder).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
  });

  it("matches venue-free invitations across an owner's calendar aliases by title, time and exact guests", async () => {
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate: () => ({
      returning: async () => [{ id: "calendar_event" }],
    }) });
    insert.mockReturnValue({ values });
    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");
    async function key(accountEmail: string, guest: string, title: string, startsAt: string) {
      await autoJoinCalendarEvent({
        connection: { id: accountEmail, accountEmail, teamId: "team", userId: "owner", autoJoinEnabled: false },
        event: { externalEventId: accountEmail, title, startsAt, attendeeEmails: [guest, accountEmail] },
      });
      return values.mock.lastCall?.[0].teamMeetingKey;
    }
    const start = "2099-06-30T12:00:00Z";
    const first = await key("owner@primary.com", "qian@example.com", "Qian <> YP", start);
    expect(first).toContain(":guests:");
    expect(await key("owner@alias.com", "QIAN@example.com", " qian  <> YP ", start)).toBe(first);
    expect(await key("owner@alias.com", "another@example.com", "Qian <> YP", start)).not.toBe(first);
    expect(await key("owner@alias.com", "qian@example.com", "Different title", start)).not.toBe(first);
    expect(await key("owner@alias.com", "qian@example.com", "Qian <> YP", "2099-07-01T12:00:00Z")).not.toBe(first);
  });

  it.each([
    { attendeeEmails: [] },
    { attendeeEmails: ["owner@iosg.vc"] },
    { attendeeEmails: ["owner@iosg.vc", " OWNER@iosg.vc "] },
    { attendeeEmails: ["owner@iosg.vc", "guest@example.com"], isDeleted: true },
    { attendeeEmails: ["owner@iosg.vc", "guest@example.com"], isAllDay: true },
    { attendeeEmails: ["owner@iosg.vc", "guest@example.com"],
      attendees: [{ email: "guest@example.com", responseStatus: "declined" }] },
  ])("skips invitations without another participant or with cancellation: %j", async (details) => {
    insert.mockReturnValue({ values: () => ({ onConflictDoUpdate: () => ({
      returning: async () => [{ id: "calendar_event" }],
    }) }) });
    select.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [] }) }) });
    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");
    await expect(autoJoinCalendarEvent({
      connection: { id: "connection", teamId: "team", userId: "user", autoJoinEnabled: true, workspaceDomain: "iosg.vc" },
      event: { externalEventId: "event", title: "Hold", startsAt: "2099-06-30T12:00:00Z", ...details },
    })).resolves.toMatchObject({ action: "skipped" });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(scheduleLocationReminder).not.toHaveBeenCalled();
  });

  it.each([
    { meetingUrl: null, location: "IOSG 12F", attendeeEmails: ["founder@nascent.xyz"] },
    { meetingUrl: "https://meet.google.com/abc-defg-hij", location: "IOSG 12F", attendeeEmails: ["founder@nascent.xyz"] },
    { meetingUrl: "https://zoom.us/j/1234567890", location: "IOSG 12F", attendeeEmails: ["founder@nascent.xyz"] },
    { meetingUrl: "https://teams.microsoft.com/l/meetup-join/example", location: "IOSG 12F", attendeeEmails: ["founder@nascent.xyz"] },
    { meetingUrl: null, location: null, attendeeEmails: ["yiping@iosg.vc", "yihaoy@sourcem3d.com"] },
  ])("creates a local recording meeting for $location with link $meetingUrl", async ({ meetingUrl, location, attendeeEmails }) => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const meetingReturning = vi
      .fn()
      .mockResolvedValue([{ id: "44444444-4444-4444-8444-444444444444" }]);
    const meetingValues = vi.fn().mockReturnValue({ returning: meetingReturning });

    const existingLimit = vi.fn().mockResolvedValue([]);

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          title: "Office visit",
          meetingUrl,
          startsAt: "2026-06-30T12:00:00.000Z",
          endsAt: null,
          attendeeEmails,
          location,
        },
      }),
    ).resolves.toEqual({
      action: "scheduled",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      platform: "in_person",
      reminderScheduledFor: "2026-06-30T11:58:00.000Z",
    });

    expect(meetingValues).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: "in_person",
        status: "scheduled",
        title: "Office visit",
      }),
    );
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(scheduleLocationReminder).toHaveBeenCalledWith({
      meetingId: "44444444-4444-4444-8444-444444444444",
      scheduledFor: new Date("2026-06-30T11:58:00.000Z"),
      userId: "55555555-5555-4555-8555-555555555555",
    });
  });

  it.each([
    ["scheduled", null],
    ["scheduled", "recall_event"],
    ["missed", null],
    ["cancelled", null],
    ["recording", null],
    ["ready", null],
  ])("reclassifies an existing %s hybrid event with calendar bot %s", async (status, recallCalendarEventId) => {
    const calendarEventId = "33333333-3333-4333-8333-333333333333";
    const meetingId = "44444444-4444-4444-8444-444444444444";
    insert.mockReturnValue({ values: vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: calendarEventId }]),
      }),
    }) });
    select.mockReturnValue({ from: () => ({ where: () => ({
      limit: vi.fn().mockResolvedValue([{
        id: meetingId,
        calendarEventId,
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        title: "Lunch",
        platform: "google_meet",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        recallBotId: "bot_123",
        startedAt: new Date("2099-06-30T12:00:00.000Z"),
        endedAt: null,
        status,
      }]),
    }) }) });
    const updateSet = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    update.mockReturnValue({ set: updateSet });
    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await autoJoinCalendarEvent({
      connection: {
        id: "11111111-1111-4111-8111-111111111111",
        teamId: "22222222-2222-4222-8222-222222222222",
        userId: "55555555-5555-4555-8555-555555555555",
        autoJoinEnabled: true,
      },
      event: {
        externalEventId: "google_event_123",
        recallCalendarEventId,
        title: "Lunch",
        startsAt: "2099-06-30T12:00:00.000Z",
        location: "123 Main Street",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
      },
    });

    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    if (["scheduled", "missed", "cancelled"].includes(status)) {
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({
        platform: "in_person", status: "scheduled", recallBotId: null,
      }));
      expect(scheduleLocationReminder).toHaveBeenCalled();
      if (recallCalendarEventId) {
        expect(retireRecallCalendarEventBot).toHaveBeenCalledWith({
          botId: "bot_123", calendarEventId: recallCalendarEventId,
        });
      } else {
        expect(retireScheduledRecallBot).toHaveBeenCalledWith("bot_123");
      }
    } else {
      expect(updateSet).toHaveBeenCalledWith({ platform: "in_person", updatedAt: expect.any(Date) });
      expect(retireScheduledRecallBot).not.toHaveBeenCalled();
      expect(retireRecallCalendarEventBot).not.toHaveBeenCalled();
      expect(scheduleLocationReminder).not.toHaveBeenCalled();
    }
  });

  it("accepts an unread canonical location meeting conflict", async () => {
    const calendarEventValues = vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue({
        returning: vi
          .fn()
          .mockResolvedValue([
            { id: "33333333-3333-4333-8333-333333333333" },
          ]),
      }),
    });
    const meetingValues = vi.fn().mockRejectedValue(
      Object.assign(
        new Error(
          'duplicate key value violates unique constraint "meetings_team_meeting_key_unique"',
        ),
        { code: "23505" },
      ),
    );

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select.mockReturnValue(selectRows([]));

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_location",
          title: "Office visit",
          startsAt: "2999-06-30T12:00:00.000Z",
          attendeeEmails: ["founder@nascent.xyz"],
          location: "IOSG 12F",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      reason: "already_scheduled",
    });
    expect(syncMeetingParticipantAccess).not.toHaveBeenCalled();
    expect(applyMeetingShareRules).not.toHaveBeenCalled();
    expect(scheduleLocationReminder).not.toHaveBeenCalled();
  });

  it("stores the nested Recall Calendar V2 bot id instead of the calendar event id", async () => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const meetingReturning = vi
      .fn()
      .mockResolvedValue([{ id: "44444444-4444-4444-8444-444444444444" }]);
    const meetingValues = vi.fn().mockReturnValue({ returning: meetingReturning });

    const existingLimit = vi.fn().mockResolvedValue([]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    scheduleRecallCalendarEventBot.mockResolvedValue({
      id: "55555555-5555-4555-8555-555555555555",
      bots: [
        {
          bot_id: "bot_123",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
        },
      ],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          recallCalendarEventDeduplicationKey: "shared_event_123@example.com",
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        action: "scheduled",
        recallBotId: "bot_123",
      }),
    );

    expect(scheduleRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
      deduplicationKey:
        "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
      botName: "IOSG Old Friend",
      metadata: {
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        meetingId: "44444444-4444-4444-8444-444444444444",
      },
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: "bot_123",
      }),
    );
  });

  it("replaces a stale Recall Calendar V2 bot from another team before scheduling", async () => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const meetingReturning = vi
      .fn()
      .mockResolvedValue([{ id: "44444444-4444-4444-8444-444444444444" }]);
    const meetingValues = vi.fn().mockReturnValue({ returning: meetingReturning });

    const existingLimit = vi.fn().mockResolvedValue([]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    deleteRecallCalendarEventBot.mockResolvedValue({});
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "iosg_bot",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2026-07-06T01:30:00.000Z:url:https://zoom.us/j/3456789012",
        },
      ],
    });
    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "66666666-6666-4666-8666-666666666666",
          recallCalendarEventBots: [
            {
              botId: "surf_bot",
              deduplicationKey:
                "team:99999999-9999-4999-8999-999999999999:start:2026-07-06T01:30:00.000Z:url:https://zoom.us/j/3456789012",
            },
          ],
          title: "IOSG Weekly Team Meeting",
          startsAt: "2026-07-06T01:30:00.000Z",
          meetingUrl: "https://zoom.us/j/3456789012",
        },
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        action: "scheduled",
        recallBotId: "iosg_bot",
      }),
    );

    expect(deleteRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "66666666-6666-4666-8666-666666666666",
    });
    expect(scheduleRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "66666666-6666-4666-8666-666666666666",
      deduplicationKey:
        "team:22222222-2222-4222-8222-222222222222:start:2026-07-06T01:30:00.000Z:url:https://zoom.us/j/3456789012",
      botName: "IOSG Old Friend",
      metadata: {
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        meetingId: "44444444-4444-4444-8444-444444444444",
      },
    });
  });

  it("matches Recall Calendar V2 bot responses by the team dedupe key", async () => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const meetingReturning = vi
      .fn()
      .mockResolvedValue([{ id: "44444444-4444-4444-8444-444444444444" }]);
    const meetingValues = vi.fn().mockReturnValue({ returning: meetingReturning });

    const existingLimit = vi.fn().mockResolvedValue([]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "wrong_bot",
          deduplication_key: "shared_event_123@example.com",
        },
        {
          bot_id: "team_bot",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
        },
      ],
    });
    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          recallCalendarEventDeduplicationKey: "shared_event_123@example.com",
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        action: "scheduled",
        recallBotId: "team_bot",
      }),
    );
  });

  it("preserves the original auto-join error when telemetry fails", async () => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const meetingReturning = vi
      .fn()
      .mockResolvedValue([{ id: "44444444-4444-4444-8444-444444444444" }]);
    const meetingValues = vi.fn().mockReturnValue({ returning: meetingReturning });

    const existingLimit = vi.fn().mockResolvedValue([]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "wrong_bot",
          deduplication_key: "shared_event_123@example.com",
        },
      ],
    });
    emitTelemetryLog.mockImplementationOnce(() => {
      throw new Error("telemetry unavailable");
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          recallCalendarEventDeduplicationKey: "shared_event_123@example.com",
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).rejects.toThrow("Recall bot response missing id");

    expect(emitTelemetryLog).toHaveBeenCalledWith({
      attributes: {
        action: "failed",
        duration_ms: expect.any(Number),
        platform: "google_meet",
        reason: "unhandled_error",
      },
      eventName: "calendar.auto_join.outcome",
      severity: "ERROR",
    });
    expect(JSON.stringify(emitTelemetryLog.mock.calls)).not.toContain(
      "Partner sync",
    );

    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "failed",
        updatedAt: expect.any(Date),
      }),
    );
  });

  it("links shared Recall calendar events to one team meeting and bot", async () => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        recallBotId: "bot_123",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        startedAt: new Date("2026-06-30T12:00:00.000Z"),
        status: "scheduled",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "bot_123",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
        },
      ],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_456",
          recallCalendarEventId: "66666666-6666-4666-8666-666666666666",
          recallCalendarEventDeduplicationKey: "vendor-event-copy-key",
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).resolves.toEqual({
      action: "scheduled",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      platform: "google_meet",
      recallBotId: "bot_123",
    });

    expect(calendarEventValues).toHaveBeenCalledWith(
      expect.objectContaining({
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
      }),
    );
    expect(scheduleRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "66666666-6666-4666-8666-666666666666",
      deduplicationKey:
        "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
      botName: "IOSG Old Friend",
      metadata: {
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        meetingId: "44444444-4444-4444-8444-444444444444",
      },
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: "bot_123",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
      }),
    );
  });

  it("rejects a Recall Calendar V2 bot response without a nested bot id", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const meetingReturning = vi
      .fn()
      .mockResolvedValue([{ id: "44444444-4444-4444-8444-444444444444" }]);
    const meetingValues = vi.fn().mockReturnValue({ returning: meetingReturning });
    const auditValues = vi.fn().mockResolvedValue(undefined);

    const existingLimit = vi.fn().mockResolvedValue([]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues })
      .mockReturnValueOnce({ values: auditValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    scheduleRecallCalendarEventBot.mockResolvedValue({
      id: "55555555-5555-4555-8555-555555555555",
      bots: [],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          recallCalendarEventDeduplicationKey: "shared_event_123@example.com",
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).rejects.toThrow("Recall bot response missing id");

    expect(consoleError).toHaveBeenCalledWith(
      "calendar_auto_join_failure",
      expect.objectContaining({
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        errorMessage: "Recall bot response missing id",
        meetingId: "44444444-4444-4444-8444-444444444444",
        recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
        reason: "schedule_bot_failed",
      }),
    );
    expect(auditValues).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "calendar_auto_join_failure",
        actorUserId: "55555555-5555-4555-8555-555555555555",
        metadata: expect.objectContaining({
          calendarEventId: "33333333-3333-4333-8333-333333333333",
          errorMessage: "Recall bot response missing id",
          meetingId: "44444444-4444-4444-8444-444444444444",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          reason: "schedule_bot_failed",
        }),
        targetId: "44444444-4444-4444-8444-444444444444",
        targetType: "meeting",
        teamId: "22222222-2222-4222-8222-222222222222",
      }),
    );
    consoleError.mockRestore();
  });

  it.each(["candidate", "other", null])("respects a concurrent first bot assignment to %s", async (winner) => {
    const meetingUrl = "https://zoom.us/j/2345678901";
    const startsAt = "2099-06-30T12:00:00.000Z";
    insert.mockReturnValueOnce({ values: () => ({ onConflictDoUpdate: () => ({
      returning: async () => [{ id: "event" }],
    }) }) });
    select.mockReturnValueOnce(selectRows([{
      id: "meeting", ownerUserId: "owner", calendarEventId: "event",
      startedAt: new Date(startsAt), meetingUrl, status: "scheduled", recallBotId: null,
    }])).mockReturnValueOnce(selectRows([{ recallBotId: winner }]));
    update.mockReturnValue({ set: () => ({ where: async () => ({ rowCount: 0 }) }) });
    scheduleRecallCalendarEventBot.mockResolvedValue({ bots: [{
      bot_id: "candidate", deduplication_key: `team:team:start:${startsAt}:url:${meetingUrl}`,
    }] });
    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");
    await expect(autoJoinCalendarEvent({
      connection: { id: "connection", teamId: "team", userId: "owner", autoJoinEnabled: true },
      event: { externalEventId: "event", title: "Call", startsAt, meetingUrl, recallCalendarEventId: "event" },
    })).resolves.toMatchObject({ action: "skipped", meetingId: "meeting" });
    expect(update).toHaveBeenCalledOnce();
    expect(retireRecallCalendarEventBot).not.toHaveBeenCalled();
    if (winner === "candidate") {
      expect(retireScheduledRecallBot).not.toHaveBeenCalled();
    } else {
      expect(retireScheduledRecallBot).toHaveBeenCalledExactlyOnceWith("candidate");
    }
  });

  it("deletes a newly scheduled bot when the meeting update fails", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventValues = vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue({
        returning: calendarEventReturning,
      }),
    });
    const meetingValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([
        {
          id: "44444444-4444-4444-8444-444444444444",
          ownerUserId: "55555555-5555-4555-8555-555555555555",
        },
      ]),
    });
    const auditValues = vi.fn().mockResolvedValue(undefined);
    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues })
      .mockReturnValueOnce({ values: auditValues });
    select.mockReturnValue(selectRows([]));
    update
      .mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue({ rowCount: 0 }),
        }),
      })
      .mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      });
    scheduleRecallBot.mockResolvedValue({ id: "orphan_candidate" });
    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).rejects.toThrow("Calendar meeting update failed");
    expect(retireScheduledRecallBot).toHaveBeenCalledWith("orphan_candidate");
  });

  it("retries Recall scheduling for an existing calendar meeting without a bot", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");

    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        recallBotId: null,
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    scheduleRecallBot.mockResolvedValue({ id: "bot_123" });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          location: null,
          conferenceData: {
            entryPoints: [
              {
                entryPointType: "video",
                uri: "https://meet.google.com/abc-defg-hij",
              },
            ],
          },
        },
      }),
    ).resolves.toEqual({
      action: "scheduled",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      platform: "google_meet",
      recallBotId: "bot_123",
    });

    expect(scheduleRecallBot).toHaveBeenCalledWith({
      botName: "IOSG Old Friend",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      metadata: {
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        meetingId: "44444444-4444-4444-8444-444444444444",
      },
      startAt: "2026-06-30T12:00:00.000Z",
      webhookUrl: "https://app.example.com/api/recall/webhook",
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: "bot_123",
        status: "scheduled",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        startedAt: new Date("2026-06-30T12:00:00.000Z"),
      }),
    );
  });

  it("recovers when a concurrent shared event creates the team meeting first", async () => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const duplicateError = Object.assign(
      new Error(
        'duplicate key value violates unique constraint "meetings_team_meeting_key_unique"',
      ),
      { code: "23505" },
    );
    const meetingValues = vi.fn().mockRejectedValue(duplicateError);

    const initialExistingLimit = vi.fn().mockResolvedValue([]);
    const retryExistingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        calendarEventId: "99999999-9999-4999-8999-999999999999",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
        recallBotId: "bot_123",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        startedAt: new Date("2026-06-30T12:00:00.000Z"),
        status: "scheduled",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: initialExistingLimit,
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: retryExistingLimit,
          }),
        }),
      });
    update.mockReturnValue({ set: updateSet });
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "bot_123",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
        },
      ],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_456",
          recallCalendarEventId: "66666666-6666-4666-8666-666666666666",
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).resolves.toEqual({
      action: "scheduled",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      platform: "google_meet",
      recallBotId: "bot_123",
    });
    expect(scheduleRecallCalendarEventBot).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarEventId: "66666666-6666-4666-8666-666666666666",
      }),
    );
  });

  it("accepts a canonical meeting conflict that is not readable by the invitee", async () => {
    const calendarEventValues = vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue({
        returning: vi
          .fn()
          .mockResolvedValue([
            { id: "33333333-3333-4333-8333-333333333333" },
          ]),
      }),
    });
    const duplicateError = Object.assign(
      new Error(
        'duplicate key value violates unique constraint "meetings_team_meeting_key_unique"',
      ),
      { code: "23505" },
    );
    const meetingValues = vi.fn().mockRejectedValue(duplicateError);

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select.mockReturnValue(selectRows([]));

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_456",
          title: "Partner sync",
          startsAt: "2099-06-30T12:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      reason: "already_scheduled",
    });
    expect(syncMeetingParticipantAccess).not.toHaveBeenCalled();
    expect(applyMeetingShareRules).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("updates an existing scheduled Recall bot when the calendar link and time change", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");

    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        recallBotId: "bot_123",
        botOrganizationDomain: "second.test",
        meetingUrl: "https://meet.google.com/old-link",
        startedAt: new Date("2026-06-30T12:00:00.000Z"),
        status: "scheduled",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    updateScheduledRecallBot.mockResolvedValue({ id: "bot_123" });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          title: "Partner sync moved",
          startsAt: "2026-06-30T13:00:00.000Z",
          endsAt: null,
          location: "Google Meet https://meet.google.com/new-link",
        },
      }),
    ).resolves.toEqual({
      action: "updated",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://meet.google.com/new-link",
      platform: "google_meet",
      recallBotId: "bot_123",
    });

    expect(getTeamBotProfile).toHaveBeenCalledWith("22222222-2222-4222-8222-222222222222", "second.test");
    expect(updateScheduledRecallBot).toHaveBeenCalledWith({
      botId: "bot_123",
      meetingUrl: "https://meet.google.com/new-link",
      startAt: "2026-06-30T13:00:00.000Z",
      metadata: {
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        meetingId: "44444444-4444-4444-8444-444444444444",
      },
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingUrl: "https://meet.google.com/new-link",
        recallRecordingId: null,
        startedAt: new Date("2026-06-30T13:00:00.000Z"),
        title: "Partner sync moved",
        updatedAt: expect.any(Date),
      }),
    );
  });

  function mockManualLinkMeeting(row: Record<string, unknown>) {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });
    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        recallBotId: "manual_bot",
        meetingUrl: "https://zoom.us/j/123456789",
        meetingUrlSource: "manual",
        platform: "zoom",
        title: "Partner sync",
        titleSource: "calendar",
        startedAt: new Date("2026-06-30T12:00:00.000Z"),
        endedAt: null,
        status: "scheduled",
        ...row,
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    vi.doMock("@/lib/meeting-bot-record-profile", () => ({
      resolveBotProfileForMeeting: vi.fn().mockResolvedValue({
        avatarJpegBase64: null,
        botName: "IOSG Old Friend",
      }),
    }));

    return updateSet;
  }

  const manualLinkConnection = {
    id: "11111111-1111-4111-8111-111111111111",
    teamId: "22222222-2222-4222-8222-222222222222",
    userId: "55555555-5555-4555-8555-555555555555",
    autoJoinEnabled: true,
  };

  it("keeps a manually replaced meeting link when the calendar link changes", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-30T09:00:00.000Z"));
    const updateSet = mockManualLinkMeeting({});

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: manualLinkConnection,
        event: {
          externalEventId: "google_event_123",
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          endsAt: null,
          location: "Google Meet https://meet.google.com/old-link",
        },
      }),
    ).resolves.toMatchObject({
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://zoom.us/j/123456789",
    });

    expect(updateScheduledRecallBot).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(updateSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ meetingUrl: expect.anything() }),
    );
  });

  it("moves a manually linked bot to the new calendar time without changing its link", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-30T09:00:00.000Z"));
    const updateSet = mockManualLinkMeeting({});
    updateScheduledRecallBot.mockResolvedValue({ id: "manual_bot" });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: manualLinkConnection,
        event: {
          externalEventId: "google_event_123",
          title: "Partner sync moved",
          startsAt: "2026-06-30T14:00:00.000Z",
          endsAt: "2026-06-30T15:00:00.000Z",
          location: "Google Meet https://meet.google.com/old-link",
        },
      }),
    ).resolves.toMatchObject({
      action: "updated",
      meetingUrl: "https://zoom.us/j/123456789",
      platform: "zoom",
      recallBotId: "manual_bot",
    });

    expect(updateScheduledRecallBot).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: "manual_bot",
        meetingUrl: "https://zoom.us/j/123456789",
        startAt: "2026-06-30T14:00:00.000Z",
      }),
    );
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        endedAt: new Date("2026-06-30T15:00:00.000Z"),
        startedAt: new Date("2026-06-30T14:00:00.000Z"),
        title: "Partner sync moved",
      }),
    );
    expect(updateSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ meetingUrl: expect.anything() }),
    );
  });

  it("retires a manually linked bot when the calendar event is deleted", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-30T09:00:00.000Z"));
    mockManualLinkMeeting({});

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await autoJoinCalendarEvent({
      connection: manualLinkConnection,
      event: {
        externalEventId: "google_event_123",
        title: "Partner sync",
        startsAt: "2026-06-30T12:00:00.000Z",
        endsAt: null,
        isDeleted: true,
        location: null,
      },
    });

    expect(retireScheduledRecallBot).toHaveBeenCalledWith("manual_bot");
  });

  it("leaves a manually linked meeting alone once recording has started", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-30T12:30:00.000Z"));
    const updateSet = mockManualLinkMeeting({ status: "recording" });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: manualLinkConnection,
        event: {
          externalEventId: "google_event_123",
          title: "Partner sync renamed",
          startsAt: "2026-06-30T12:00:00.000Z",
          endsAt: "2026-06-30T13:30:00.000Z",
          location: "Google Meet https://meet.google.com/old-link",
        },
      }),
    ).resolves.toMatchObject({ action: "skipped" });

    expect(updateSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ endedAt: expect.anything() }),
    );
  });

  it("refreshes an unchanged scheduled bot when its vendor config is stale", async () => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        recallBotId: "bot_123",
        meetingUrl: "https://zoom.us/j/6898482622",
        startedAt: new Date("2099-07-17T06:00:00.000Z"),
        status: "scheduled",
        title: "IOSG Ventures - IC Meeting",
        titleSource: "calendar",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "bot_123",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2099-07-17T06:00:00.000Z:url:https://zoom.us/j/6898482622",
        },
      ],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "66666666-6666-4666-8666-666666666666",
          recallCalendarEventBots: [
            {
              botId: "bot_123",
              deduplicationKey:
                "team:22222222-2222-4222-8222-222222222222:start:2099-07-17T06:00:00.000Z:url:https://zoom.us/j/6898482622",
            },
          ],
          title: "IOSG Ventures - IC Meeting",
          startsAt: "2099-07-17T06:00:00.000Z",
          meetingUrl: "https://zoom.us/j/6898482622",
        },
        ...({ forceBotConfigRefresh: true } as Record<string, unknown>),
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        action: "scheduled",
        recallBotId: "bot_123",
      }),
    );

    expect(scheduleRecallCalendarEventBot).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarEventId: "66666666-6666-4666-8666-666666666666",
      }),
    );
  });

  it("reschedules a failed future meeting when the stored direct bot was deleted", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");

    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        recallBotId: "deleted_bot",
        meetingUrl: "https://zoom.us/j/1234567890",
        startedAt: new Date("2099-07-08T17:00:00.000Z"),
        status: "failed",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    updateScheduledRecallBot.mockRejectedValue(
      new Error("Recall bot update failed with 404 Not Found"),
    );
    scheduleRecallBot.mockResolvedValue({ id: "replacement_bot" });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          title: "Anchorage <> IOSG",
          startsAt: "2099-07-08T17:00:00.000Z",
          endsAt: "2099-07-08T17:30:00.000Z",
          meetingUrl: "https://zoom.us/j/1234567890",
        },
      }),
    ).resolves.toEqual({
      action: "scheduled",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://zoom.us/j/1234567890",
      platform: "zoom",
      recallBotId: "replacement_bot",
    });

    expect(scheduleRecallBot).toHaveBeenCalledWith({
      botName: "IOSG Old Friend",
      meetingUrl: "https://zoom.us/j/1234567890",
      metadata: {
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        meetingId: "44444444-4444-4444-8444-444444444444",
      },
      startAt: "2099-07-08T17:00:00.000Z",
      webhookUrl: "https://app.example.com/api/recall/webhook",
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: "replacement_bot",
        recallRecordingId: null,
        status: "scheduled",
      }),
    );
  });

  it("resets a failed future meeting when replacement bot scheduling fails", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");

    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        title: "Anchorage <> IOSG",
        titleSource: "calendar",
        recallBotId: "deleted_bot",
        meetingUrl: "https://zoom.us/j/1234567890",
        startedAt: new Date("2099-07-08T17:00:00.000Z"),
        status: "failed",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    updateScheduledRecallBot.mockRejectedValue(
      new Error("Recall bot update failed with 404 Not Found"),
    );
    scheduleRecallBot.mockRejectedValue(
      new Error("Recall bot scheduling failed with 402 Payment Required"),
    );

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          title: "Anchorage <> IOSG",
          startsAt: "2099-07-08T17:00:00.000Z",
          endsAt: "2099-07-08T17:30:00.000Z",
          meetingUrl: "https://zoom.us/j/1234567890",
        },
      }),
    ).rejects.toThrow("Recall bot scheduling failed with 402 Payment Required");

    expect(updateSet).toHaveBeenLastCalledWith(
      expect.objectContaining({
        recallBotId: null,
        recallRecordingId: null,
        status: "scheduled",
      }),
    );
  });

  it("keeps a manually renamed meeting title when the calendar event changes", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");

    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        title: "Custom diligence call",
        titleSource: "manual",
        recallBotId: "bot_123",
        meetingUrl: "https://meet.google.com/old-link",
        startedAt: new Date("2026-06-30T12:00:00.000Z"),
        status: "scheduled",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    updateScheduledRecallBot.mockResolvedValue({ id: "bot_123" });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          title: "Calendar renamed title",
          startsAt: "2026-06-30T13:00:00.000Z",
          endsAt: null,
          location: "Google Meet https://meet.google.com/new-link",
        },
      }),
    ).resolves.toEqual({
      action: "updated",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://meet.google.com/new-link",
      platform: "google_meet",
      recallBotId: "bot_123",
    });

    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingUrl: "https://meet.google.com/new-link",
        startedAt: new Date("2026-06-30T13:00:00.000Z"),
        title: "Custom diligence call",
      }),
    );
  });

  describe("updating a dispatched calendar bot", () => {
    const meetingUrl = "https://zoom.us/j/123456789";
    const startsAt = "2099-05-20T10:30:00.000Z";
    const reschedule = async (changes: Partial<SyncedCalendarEvent> = {}) => {
      const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");
      return autoJoinCalendarEvent({
        connection: { id: "connection", teamId: "team", userId: "owner", autoJoinEnabled: true },
        event: {
          externalEventId: "event", title: "Sync", meetingUrl, startsAt,
          recallCalendarEventId: "provider-event",
          recallCalendarEventBots: [{ botId: "old", deduplicationKey: "prior" }],
          ...changes,
        },
      });
    };
    const meeting = {
      id: "meeting", calendarEventId: "event", ownerUserId: "owner", meetingUrl,
      startedAt: new Date("2099-05-20T10:00:00Z"), status: "scheduled",
      botState: "waiting_room" as string | null, recallBotId: "old", recallRecordingId: null,
    };
    const write = vi.fn();
    const set = vi.fn(() => ({ where: write }));

    beforeEach(() => {
      insert.mockReturnValueOnce({
        values: () => ({ onConflictDoUpdate: () => ({ returning: async () => [{ id: "event" }] }) }),
      });
      meeting.botState = "waiting_room";
      select.mockReturnValueOnce(selectRows([meeting]));
      retrieveRecallBot.mockResolvedValue({
        recordings: [], status_changes: [{ code: "in_waiting_room" }],
      });
      scheduleRecallCalendarEventBot.mockResolvedValue({
        bots: [
          { bot_id: "old", deduplication_key: "prior" },
          { bot_id: "new", deduplication_key: `team:team:start:${startsAt}:url:${meetingUrl}` },
        ],
      });
      write.mockReset().mockResolvedValue({ rowCount: 1 });
      set.mockClear();
      update.mockReturnValue({ set });
    });

    it.each(["waiting_room", "joining", null])("binds before retirement with presence %s", async (state) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2099-05-20T10:01:06Z"));
      meeting.botState = state;
      await expect(reschedule()).resolves.toMatchObject({ recallBotId: "new" });
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ recallBotId: "new", botState: null }));
      expect(retireScheduledRecallBot).toHaveBeenCalledExactlyOnceWith("old");
      expect(write).toHaveBeenCalledBefore(retireScheduledRecallBot);
      const guard = new PgDialect().sqlToQuery(write.mock.calls[0][0]);
      expect(guard.sql).toContain('"meetings"."recall_recording_id" is null');
      expect(guard.sql).toContain('"meetings"."bot_state" is distinct from');
      expect(guard.params).toContain("old");
    });

    it.each(["waiting_room", "joining", null])("retires a cancelled bot with presence %s", async (state) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2099-05-20T10:01:06Z"));
      meeting.botState = state;
      select.mockReturnValueOnce(selectRows([]));
      await reschedule({ isDeleted: true });
      expect(retireScheduledRecallBot).toHaveBeenCalledExactlyOnceWith("old");
      expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
      expect(set).toHaveBeenCalledWith(expect.objectContaining({
        botState: null, recallBotId: null, status: "cancelled",
      }));
      const guard = new PgDialect().sqlToQuery(write.mock.calls[0][0]);
      expect(guard.params).toEqual(expect.arrayContaining(["old", "scheduled"]));
      expect(guard.sql).toContain('"meetings"."recall_recording_id" is null');
    });

    it("keeps a dispatched bot missing from the calendar snapshot if scheduling fails", async () => {
      scheduleRecallCalendarEventBot.mockRejectedValue(new Error("schedule failed"));
      await expect(reschedule({ recallCalendarEventBots: [] })).rejects.toThrow("schedule failed");
      expect(deleteScheduledRecallBot).not.toHaveBeenCalled();
      expect(retireScheduledRecallBot).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    });

    it("only detaches the calendar schedule when no bot has been dispatched", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2099-05-20T09:00:00Z"));
      meeting.botState = null;
      select.mockReturnValueOnce(selectRows([]));
      await reschedule({ isDeleted: true });
      expect(retireScheduledRecallBot).not.toHaveBeenCalled();
      expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled" }));
    });

    it.each([null, "https://teams.microsoft.com/l/meetup-join/19%3a123abc%40thread.v2/0"])(
      "retires a waiting bot when capture switches to %s", async (link) => {
        select.mockReturnValueOnce(selectRows([]));
        await reschedule({ meetingUrl: link });
        expect(retireScheduledRecallBot).toHaveBeenCalledExactlyOnceWith("old");
        expect(deleteRecallCalendarEventBot).toHaveBeenCalledTimes(1);
        expect(set).toHaveBeenCalledWith(expect.objectContaining({ botState: null, recallBotId: null }));
      },
    );

    it("allows a replacement after confirmed deletion of the previous bot", async () => {
      const { RecallBotRetrievalError } = await import("@/lib/vendors/recall");
      retrieveRecallBot.mockRejectedValue(new RecallBotRetrievalError(404, "Not Found"));
      await expect(reschedule()).resolves.toMatchObject({ recallBotId: "new" });
    });

    it("leaves both the schedule and bot intact when the provider cannot confirm status", async () => {
      retrieveRecallBot.mockRejectedValue(new Error("provider unavailable"));
      await expect(reschedule()).resolves.toMatchObject({ action: "skipped" });
      expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    });

    it("keeps a recording that started before its webhook arrived", async () => {
      retrieveRecallBot.mockResolvedValue({ recordings: [{ id: "recording" }] });
      await expect(reschedule()).resolves.toMatchObject({ action: "skipped" });
      expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
      expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
      expect(retireScheduledRecallBot).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    });

    it.each(["old", "new"])("preserves the concurrent winner %s", async (recallBotId) => {
      write.mockResolvedValueOnce({ rowCount: 0 });
      select.mockReturnValueOnce(selectRows([{ recallBotId }]));
      await expect(reschedule()).resolves.toMatchObject({ action: "skipped" });
      expect(write).toHaveBeenCalledTimes(1);
      expect(retireRecallCalendarEventBot).not.toHaveBeenCalled();
      if (recallBotId === "old") {
        expect(retireScheduledRecallBot).toHaveBeenCalledExactlyOnceWith("new");
      } else {
        expect(retireScheduledRecallBot).not.toHaveBeenCalled();
      }
    });
  });

  it("replaces an existing Recall Calendar V2 bot when the event time changes", async () => {
    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T13:00:00.000Z:url:https://zoom.us/j/2345678901",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T13:30:00.000Z:url:https://zoom.us/j/2345678901",
        recallBotId: "old_bot",
        meetingUrl: "https://zoom.us/j/2345678901",
        startedAt: new Date("2026-06-30T13:30:00.000Z"),
        status: "scheduled",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    deleteRecallCalendarEventBot.mockResolvedValue({});
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "new_bot",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T13:00:00.000Z:url:https://zoom.us/j/2345678901",
        },
      ],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          title: "Investment strategy moved",
          startsAt: "2026-06-30T13:00:00.000Z",
          endsAt: null,
          meetingUrl: "https://zoom.us/j/2345678901",
        },
      }),
    ).resolves.toEqual({
      action: "updated",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://zoom.us/j/2345678901",
      platform: "zoom",
      recallBotId: "new_bot",
    });

    expect(deleteRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
    });
    expect(scheduleRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
      deduplicationKey:
        "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T13:00:00.000Z:url:https://zoom.us/j/2345678901",
      botName: "IOSG Old Friend",
      metadata: {
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        meetingId: "44444444-4444-4444-8444-444444444444",
      },
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: "new_bot",
        startedAt: new Date("2026-06-30T13:00:00.000Z"),
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T13:00:00.000Z:url:https://zoom.us/j/2345678901",
      }),
    );
  });

  it("deletes a direct scheduled bot before replacing it with a Recall Calendar V2 bot", async () => {
    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T13:00:00.000Z:url:https://zoom.us/j/2345678901",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T13:00:00.000Z:url:https://zoom.us/j/2345678901",
        recallBotId: "direct_bot",
        meetingUrl: "https://zoom.us/j/2345678901",
        startedAt: new Date("2026-06-30T13:00:00.000Z"),
        status: "scheduled",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    deleteScheduledRecallBot.mockResolvedValue({});
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "calendar_bot",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T13:00:00.000Z:url:https://zoom.us/j/2345678901",
        },
      ],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await autoJoinCalendarEvent({
      connection: {
        id: "11111111-1111-4111-8111-111111111111",
        teamId: "22222222-2222-4222-8222-222222222222",
        userId: "55555555-5555-4555-8555-555555555555",
        autoJoinEnabled: true,
      },
      event: {
        externalEventId: "google_event_123",
        recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
        recallCalendarEventBots: [],
        title: "Investment strategy",
        startsAt: "2026-06-30T13:00:00.000Z",
        endsAt: null,
        meetingUrl: "https://zoom.us/j/2345678901",
      },
    });

    expect(deleteScheduledRecallBot).toHaveBeenCalledWith({
      botId: "direct_bot",
    });
    expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
  });

  it.each(["missed", "recording"] as const)(
    "reschedules a %s Recall Calendar V2 meeting when the event moves to the future",
    async (status) => {
    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2099-07-02T01:15:00.000Z:url:https://meet.google.com/abc-defg-hij",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2099-06-30T01:15:00.000Z:url:https://meet.google.com/abc-defg-hij",
        recallBotId: "old_bot",
        recallRecordingId: null,
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        startedAt: new Date("2099-06-30T01:15:00.000Z"),
        status,
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    deleteRecallCalendarEventBot.mockResolvedValue({});
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "new_bot",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2099-07-02T01:15:00.000Z:url:https://meet.google.com/abc-defg-hij",
        },
      ],
    });
    retrieveRecallBot.mockResolvedValue({
      recordings: [],
      status_changes: [{ code: "in_waiting_room" }],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          title: "IOSG <> Eggs",
          startsAt: "2099-07-02T01:15:00.000Z",
          endsAt: "2099-07-02T02:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).resolves.toEqual({
      action: "updated",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      platform: "google_meet",
      recallBotId: "new_bot",
    });

    expect(deleteRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
    });
    expect(scheduleRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
      deduplicationKey:
        "team:22222222-2222-4222-8222-222222222222:start:2099-07-02T01:15:00.000Z:url:https://meet.google.com/abc-defg-hij",
      botName: "IOSG Old Friend",
      metadata: {
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        meetingId: "44444444-4444-4444-8444-444444444444",
      },
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: "new_bot",
        startedAt: new Date("2099-07-02T01:15:00.000Z"),
        status: "scheduled",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2099-07-02T01:15:00.000Z:url:https://meet.google.com/abc-defg-hij",
      }),
    );
    if (status === "recording") {
      expect(retrieveRecallBot).toHaveBeenCalledWith("old_bot");
      expect(retireScheduledRecallBot).toHaveBeenCalledWith("old_bot");
    } else {
      expect(retrieveRecallBot).not.toHaveBeenCalled();
      expect(retireScheduledRecallBot).not.toHaveBeenCalled();
    }
    },
  );

  it("does not replace a bot that has entered an active recording", async () => {
    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2099-07-02T01:15:00.000Z:url:https://meet.google.com/abc-defg-hij",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });
    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2099-06-30T01:15:00.000Z:url:https://meet.google.com/abc-defg-hij",
        title: "Partner sync",
        titleSource: "calendar",
        platform: "google_meet",
        recallBotId: "recording_bot",
        recallRecordingId: null,
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        startedAt: new Date("2099-06-30T01:15:00.000Z"),
        endedAt: new Date("2099-06-30T02:00:00.000Z"),
        status: "recording",
      },
    ]);

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    retrieveRecallBot.mockResolvedValue({
      recordings: [],
      status_changes: [
        { code: "joining_call" },
        { code: "in_call_recording" },
      ],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          title: "Partner sync",
          startsAt: "2099-07-02T01:15:00.000Z",
          endsAt: "2099-07-02T02:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      reason: "already_scheduled",
    });

    expect(retrieveRecallBot).toHaveBeenCalledWith("recording_bot");
    expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(retireScheduledRecallBot).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps a recorded meeting and creates a new occurrence when its calendar event moves", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T17:05:00.000Z"));
    randomUUID.mockReturnValue(
      "77777777-7777-4777-8777-777777777777",
    );

    const calendarEventReturning = vi.fn().mockResolvedValue([]);
    const calendarEventLimit = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-07-22T17:00:00.000Z:url:https://zoom.us/j/2345678901",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });
    const meetingReturning = vi.fn().mockResolvedValue([
      {
        id: "77777777-7777-4777-8777-777777777777",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
      },
    ]);
    const meetingValues = vi.fn().mockReturnValue({ returning: meetingReturning });
    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-07-15T19:15:00.000Z:url:https://zoom.us/j/2345678901",
        title: "Partner sync Pending",
        titleSource: "calendar",
        platform: "zoom",
        recallBotId: "old_bot",
        recallRecordingId: "old_recording",
        meetingUrl: "https://zoom.us/j/2345678901",
        startedAt: new Date("2026-07-15T19:15:00.000Z"),
        endedAt: new Date("2026-07-15T20:00:00.000Z"),
        status: "ready",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: calendarEventLimit,
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: existingLimit,
          }),
        }),
      });
    update.mockReturnValue({ set: updateSet });
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "new_bot",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2026-07-22T17:00:00.000Z:url:https://zoom.us/j/2345678901",
        },
      ],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
          workspaceDomain: "iosg.vc",
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "66666666-6666-4666-8666-666666666666",
          recallCalendarEventBots: [],
          title: "Partner sync",
          startsAt: "2026-07-22T17:00:00.000Z",
          endsAt: "2026-07-22T17:45:00.000Z",
          meetingUrl: "https://zoom.us/j/2345678901",
          attendeeEmails: ["guest@example.com", "owner@iosg.vc"],
        },
      }),
    ).resolves.toEqual({
      action: "scheduled",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "77777777-7777-4777-8777-777777777777",
      meetingUrl: "https://zoom.us/j/2345678901",
      platform: "zoom",
      recallBotId: "new_bot",
    });

    expect(meetingValues).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        startedAt: new Date("2026-07-22T17:00:00.000Z"),
        status: "scheduled",
        title: "Partner sync",
      }),
    );
    expect(updateSet).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        recallBotId: "new_bot",
        startedAt: new Date("2026-07-22T17:00:00.000Z"),
        status: "scheduled",
      }),
    );
    expect(updateSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ calendarEventId: null }),
    );
    expect(scheduleRecallCalendarEventBot).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarEventId: "66666666-6666-4666-8666-666666666666",
        metadata: {
          calendarEventId: "33333333-3333-4333-8333-333333333333",
          meetingId: "77777777-7777-4777-8777-777777777777",
        },
      }),
    );
    expect(syncMeetingParticipantAccess).toHaveBeenCalledWith({
      attendeeEmails: ["guest@example.com", "owner@iosg.vc"],
      meetingId: "77777777-7777-4777-8777-777777777777",
      ownerUserId: "55555555-5555-4555-8555-555555555555",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
    expect(applyMeetingShareRules).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingId: "77777777-7777-4777-8777-777777777777",
        title: "Partner sync",
      }),
    );
    expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(deleteScheduledRecallBot).not.toHaveBeenCalled();
  });

  it("leaves the recorded meeting linked when replacement creation fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T17:05:00.000Z"));

    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-07-22T17:00:00.000Z:url:https://zoom.us/j/2345678901",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });
    const meetingValues = vi.fn().mockRejectedValue(
      new Error("database unavailable"),
    );
    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-07-15T19:15:00.000Z:url:https://zoom.us/j/2345678901",
        title: "Partner sync Pending",
        titleSource: "calendar",
        platform: "zoom",
        recallBotId: "old_bot",
        recallRecordingId: "old_recording",
        meetingUrl: "https://zoom.us/j/2345678901",
        startedAt: new Date("2026-07-15T19:15:00.000Z"),
        endedAt: new Date("2026-07-15T20:00:00.000Z"),
        status: "ready",
      },
    ]);

    insert
      .mockReturnValueOnce({ values: calendarEventValues })
      .mockReturnValueOnce({ values: meetingValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({ limit: existingLimit }),
      }),
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          title: "Partner sync",
          startsAt: "2026-07-22T17:00:00.000Z",
          endsAt: "2026-07-22T17:45:00.000Z",
          meetingUrl: "https://zoom.us/j/2345678901",
        },
      }),
    ).rejects.toThrow("database unavailable");

    expect(update).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
  });

  it("selects the current occurrence when one calendar event has meeting history", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T16:00:00.000Z"));

    const currentTeamMeetingKey =
      "team:22222222-2222-4222-8222-222222222222:start:2026-07-22T17:00:00.000Z:url:https://zoom.us/j/2345678901";
    const calendarEventReturning = vi.fn().mockResolvedValue([]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });
    const calendarEventLimit = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey: currentTeamMeetingKey,
      },
    ]);
    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-07-15T19:15:00.000Z:url:https://zoom.us/j/2345678901",
        title: "Partner sync Pending",
        titleSource: "calendar",
        platform: "zoom",
        recallBotId: "old_bot",
        recallRecordingId: "old_recording",
        meetingUrl: "https://zoom.us/j/2345678901",
        startedAt: new Date("2026-07-15T19:15:00.000Z"),
        endedAt: new Date("2026-07-15T20:00:00.000Z"),
        status: "ready",
      },
      {
        id: "77777777-7777-4777-8777-777777777777",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey: currentTeamMeetingKey,
        title: "Partner sync",
        titleSource: "calendar",
        platform: "zoom",
        recallBotId: "new_bot",
        recallRecordingId: null,
        meetingUrl: "https://zoom.us/j/2345678901",
        startedAt: new Date("2026-07-22T17:00:00.000Z"),
        endedAt: new Date("2026-07-22T17:45:00.000Z"),
        status: "scheduled",
      },
    ]);

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({ limit: calendarEventLimit }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({ limit: existingLimit }),
        }),
      });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          title: "Partner sync",
          startsAt: "2026-07-22T17:00:00.000Z",
          endsAt: "2026-07-22T17:45:00.000Z",
          meetingUrl: "https://zoom.us/j/2345678901",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "77777777-7777-4777-8777-777777777777",
      meetingUrl: "https://zoom.us/j/2345678901",
      reason: "already_scheduled",
    });

    expect(insert).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("updates one meeting when another invitee calendar syncs the same rescheduled event", async () => {
    const currentTeamMeetingKey =
      "team:22222222-2222-4222-8222-222222222222:start:2099-07-30T15:30:00.000Z:url:https://zoom.us/j/2345678901";
    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey: currentTeamMeetingKey,
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });
    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        calendarEventId: "77777777-7777-4777-8777-777777777777",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2099-07-29T17:00:00.000Z:url:https://zoom.us/j/2345678901",
        title: "Partner sync",
        titleSource: "calendar",
        platform: "zoom",
        recallBotId: "old_bot",
        recallRecordingId: null,
        meetingUrl: "https://zoom.us/j/2345678901",
        startedAt: new Date("2099-07-29T17:00:00.000Z"),
        endedAt: new Date("2099-07-29T17:30:00.000Z"),
        status: "scheduled",
      },
    ]);
    const existingWhere = vi.fn().mockReturnValue({
      limit: existingLimit,
    });
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: existingWhere,
      }),
    });
    update.mockReturnValue({ set: updateSet });
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "new_bot",
          deduplication_key: currentTeamMeetingKey,
        },
      ],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "66666666-6666-4666-8666-666666666666",
          recallCalendarEventBots: [],
          title: "Partner sync",
          startsAt: "2099-07-30T15:30:00.000Z",
          endsAt: "2099-07-30T16:00:00.000Z",
          meetingUrl: "https://zoom.us/j/2345678901",
        },
      }),
    ).resolves.toEqual({
      action: "updated",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://zoom.us/j/2345678901",
      platform: "zoom",
      recallBotId: "new_bot",
    });

    const whereQuery = new PgDialect().sqlToQuery(
      existingWhere.mock.calls[0]?.[0],
    );
    expect(whereQuery.sql).toContain(
      "sibling_calendar_event.external_event_id",
    );
    expect(whereQuery.params).toContain("google_event_123");
    expect(insert).toHaveBeenCalledTimes(1);
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        recallBotId: "new_bot",
        startedAt: new Date("2099-07-30T15:30:00.000Z"),
        teamMeetingKey: currentTeamMeetingKey,
      }),
    );
  });

  it("keeps one bot owner when another invitee calendar syncs the current event", async () => {
    const currentTeamMeetingKey =
      "team:22222222-2222-4222-8222-222222222222:start:2099-07-30T15:30:00.000Z:url:https://zoom.us/j/2345678901";
    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey: currentTeamMeetingKey,
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });
    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        calendarEventId: "77777777-7777-4777-8777-777777777777",
        linkedCalendarEventMeetingUrl: "https://zoom.us/j/2345678901",
        linkedCalendarEventTeamMeetingKey: currentTeamMeetingKey,
        teamMeetingKey: currentTeamMeetingKey,
        title: "Partner sync",
        titleSource: "calendar",
        platform: "zoom",
        recallBotId: "canonical_bot",
        recallRecordingId: null,
        meetingUrl: "https://zoom.us/j/2345678901",
        startedAt: new Date("2099-07-30T15:30:00.000Z"),
        endedAt: new Date("2099-07-30T16:00:00.000Z"),
        status: "scheduled",
      },
    ]);

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "66666666-6666-4666-8666-666666666666",
          recallCalendarEventBots: [],
          title: "Partner sync",
          startsAt: "2099-07-30T15:30:00.000Z",
          endsAt: "2099-07-30T16:00:00.000Z",
          meetingUrl: "https://zoom.us/j/2345678901",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://zoom.us/j/2345678901",
      reason: "already_scheduled",
    });

    expect(deleteScheduledRecallBot).not.toHaveBeenCalled();
    expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(syncMeetingParticipantAccess).not.toHaveBeenCalled();
    expect(applyMeetingShareRules).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();

    getDatabaseClaimsJson.mockReturnValue(null);
    insert.mockReturnValueOnce({ values: calendarEventValues });

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "66666666-6666-4666-8666-666666666666",
          recallCalendarEventBots: [],
          title: "Partner sync",
          startsAt: "2099-07-30T15:30:00.000Z",
          endsAt: "2099-07-30T16:00:00.000Z",
          meetingUrl: "https://zoom.us/j/2345678901",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://zoom.us/j/2345678901",
      reason: "already_scheduled",
    });
    expect(syncMeetingParticipantAccess).toHaveBeenCalledWith({
      attendeeEmails: [],
      meetingId: "44444444-4444-4444-8444-444444444444",
      ownerUserId: "55555555-5555-4555-8555-555555555555",
      teamId: "22222222-2222-4222-8222-222222222222",
    });
  });

  it("retries a failed active Recall Calendar V2 meeting on repair sync", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2099-07-02T01:30:00.000Z"));

    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2099-07-02T01:15:00.000Z:url:https://meet.google.com/abc-defg-hij",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2099-07-02T01:15:00.000Z:url:https://meet.google.com/abc-defg-hij",
        recallBotId: "old_deleted_bot",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        startedAt: new Date("2099-07-02T01:15:00.000Z"),
        status: "failed",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    deleteScheduledRecallBot.mockResolvedValue({});
    deleteRecallCalendarEventBot.mockResolvedValue({});
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "new_bot",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2099-07-02T01:15:00.000Z:url:https://meet.google.com/abc-defg-hij",
        },
      ],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          recallCalendarEventBots: [
            {
              botId: "other_workspace_bot",
              deduplicationKey: "other-workspace-key",
            },
          ],
          title: "IOSG <> Eggs",
          startsAt: "2099-07-02T01:15:00.000Z",
          endsAt: "2099-07-02T02:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).resolves.toEqual({
      action: "scheduled",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      platform: "google_meet",
      recallBotId: "new_bot",
    });

    expect(deleteScheduledRecallBot).toHaveBeenCalledWith({
      botId: "old_deleted_bot",
    });
    expect(deleteRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: "new_bot",
        recallRecordingId: null,
        status: "scheduled",
      }),
    );
  });

  it.each([
    { status: "recording", recallBotId: "active", declined: true },
    { status: "processing", recallBotId: "active", declined: true },
    { status: "ready", recallBotId: null, declined: true },
    { status: "failed", recallBotId: "active", recallRecordingId: "saved", declined: true },
    { status: "recording", recallBotId: null, declined: false },
    { status: "processing", recallBotId: null, declined: false },
    { status: "ready", recallBotId: null, declined: false },
    { status: "failed", recallBotId: "active", recallRecordingId: "saved", declined: false },
  ])("preserves capture on an invitation update: %j", async ({ declined, ...capture }) => {
    const startsAt = "2026-07-01T20:00:00Z";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-01T20:10:00Z"));
    insert.mockReturnValueOnce({ values: () => ({ onConflictDoUpdate: () => ({
      returning: async () => [{ id: "event" }],
    }) }) });
    select.mockReturnValueOnce(selectRows([{
      id: "meeting", ownerUserId: "owner", calendarEventId: "event",
      startedAt: new Date(startsAt), meetingUrl: "https://zoom.us/j/2345678901",
      ...capture,
    }]));
    update.mockReturnValue({ set: () => ({ where: async () => ({ rowCount: 1 }) }) });
    scheduleRecallBot.mockResolvedValue({ id: "extra" });
    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");
    await expect(autoJoinCalendarEvent({
      connection: {
        id: "connection", teamId: "team", userId: "owner",
        autoJoinEnabled: true, workspaceDomain: "team.test",
      },
      event: {
        externalEventId: "event", title: "Renamed call", startsAt,
        meetingUrl: "https://zoom.us/j/2345678901",
        attendees: [{ email: "guest@external.test", responseStatus: declined ? "declined" : "accepted" }],
      },
    })).resolves.toMatchObject({ action: "skipped", meetingId: "meeting" });
    expect(syncMeetingParticipantAccess).toHaveBeenCalledOnce();
    expect(applyMeetingShareRules).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
    expect(deleteScheduledRecallBot).not.toHaveBeenCalled();
    expect(retireScheduledRecallBot).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(updateScheduledRecallBot).not.toHaveBeenCalled();
  });

  it("marks an external-declined calendar meeting as cancelled", async () => {
    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey: null,
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey: null,
        recallBotId: "stale_bot",
        meetingUrl: "https://zoom.us/j/2345678901",
        startedAt: new Date("2026-07-01T20:00:00.000Z"),
        status: "failed",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    deleteRecallCalendarEventBot.mockResolvedValue({});

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
          workspaceDomain: "iosg.vc",
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          title: "Salt <> IOSG",
          startsAt: "2026-07-01T20:00:00.000Z",
          endsAt: "2026-07-01T20:30:00.000Z",
          meetingUrl: "https://zoom.us/j/2345678901",
          attendees: [
            {
              email: "partner.test@thesaltfund.com",
              responseStatus: "declined",
            },
            {
              email: "test@iosg.vc",
              responseStatus: "accepted",
            },
          ],
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      reason: "missing_meeting_link",
    });

    expect(deleteRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingUrl: null,
        recallBotId: null,
        status: "cancelled",
        teamMeetingKey: null,
        title: "Salt <> IOSG",
      }),
    );
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("marks a past failed calendar meeting as missed during repair", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-02T01:00:00.000Z"));

    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-07-01T20:30:00.000Z:url:https://meet.google.com/abc-defg-hij",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        ownerUserId: "55555555-5555-4555-8555-555555555555",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-07-01T20:30:00.000Z:url:https://meet.google.com/abc-defg-hij",
        recallBotId: "stale_bot",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        startedAt: new Date("2026-07-01T20:30:00.000Z"),
        status: "failed",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        repairMode: true,
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
          workspaceDomain: "iosg.vc",
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          title: "Test User and External Guest",
          startsAt: "2026-07-01T20:30:00.000Z",
          endsAt: "2026-07-01T21:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
          attendees: [
            {
              email: "guest.test@gmail.com",
              responseStatus: "accepted",
            },
            {
              email: "test@iosg.vc",
              responseStatus: "accepted",
            },
          ],
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      reason: "already_scheduled",
    });

    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: "stale_bot",
        status: "missed",
        title: "Test User and External Guest",
      }),
    );
    expect(applyMeetingShareRules).toHaveBeenCalledWith({
      connectionId: expect.any(String),
      externalEventId: expect.any(String),
      attendeeEmails: ["guest.test@gmail.com", "test@iosg.vc"],
      meetingId: "44444444-4444-4444-8444-444444444444",
      ownerUserId: "55555555-5555-4555-8555-555555555555",
      teamId: "22222222-2222-4222-8222-222222222222",
      title: "Test User and External Guest",
      workspaceDomain: "iosg.vc",
    });
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("does not reschedule or fail an existing past meeting that already has transcript work", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T21:12:00.000Z"));

    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-07-06T17:00:00.000Z:url:https://zoom.us/j/85921730294",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-07-06T17:00:00.000Z:url:https://zoom.us/j/85921730294",
        recallBotId: null,
        meetingUrl: "https://zoom.us/j/85921730294",
        startedAt: new Date("2026-07-06T17:00:00.000Z"),
        status: "ready",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    scheduleRecallBot.mockRejectedValue(
      new Error("Recall bot scheduling failed with 400 Bad Request"),
    );

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        repairMode: true,
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
          workspaceDomain: "iosg.vc",
        },
        event: {
          externalEventId: "google_event_123",
          title: "IOSG <> Ninemind",
          startsAt: "2026-07-06T17:00:00.000Z",
          endsAt: "2026-07-06T17:30:00.000Z",
          meetingUrl: "https://zoom.us/j/85921730294",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://zoom.us/j/85921730294",
      reason: "already_scheduled",
    });

    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(updateSet).not.toHaveBeenCalledWith(
      expect.objectContaining({
        status: "failed",
      }),
    );
  });

  it.each([
    { title: "yihao", location: null, meetingUrl: null, platform: "in_person",
      attendeeEmails: ["yiping@iosg.vc", "yihaoy@sourcem3d.com"] },
    { location: "Mountain View, CA, USA", platform: "in_person" },
    { title: "tesla", location: "Mountain View, CA, USA", platform: "in_person",
      startsAt: "2026-09-19T21:00:00Z", endsAt: "2026-09-19T22:00:00Z",
      attendeeEmails: [], attendees: [] },
    { meetingUrl: "https://meet.google.com/abc-defg-hij", platform: "google_meet" },
  ])("restores a missing historical $platform meeting without capture and safely retries", async ({ platform, ...details }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T21:00:00Z"));
    const calendarEvent = { id: "33333333-3333-4333-8333-333333333333", teamMeetingKey: "historical-key" };
    const storedMeeting = { id: "44444444-4444-4444-8444-444444444444", ownerUserId: "55555555-5555-4555-8555-555555555555", status: "missed", title: "Rui <> YP", titleSource: "calendar", platform };
    let created = false;
    const meetingValues = vi.fn(() => ({ onConflictDoNothing: async () => { created = true; } }));
    insert.mockImplementation((table) => table === meetingsTable
      ? { values: meetingValues }
      : { values: () => ({ onConflictDoUpdate: () => ({ returning: async () => [calendarEvent] }) }) });
    select.mockImplementation(() => ({ from: () => ({ where: () => ({ limit: async () => created ? [storedMeeting] : [] }) }) }));
    const { meetings: meetingsTable } = await import("@/db/schema");
    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");
    const input = {
      historicalRepair: true, repairMode: true,
      connection: { id: "11111111-1111-4111-8111-111111111111", teamId: "22222222-2222-4222-8222-222222222222", userId: storedMeeting.ownerUserId, autoJoinEnabled: false, workspaceDomain: "iosg.vc" },
      event: { externalEventId: "google-event", title: "Rui <> YP", startsAt: "2026-09-11T21:00:00Z", endsAt: "2026-09-11T22:00:00Z", ...details },
    };
    // Retry after an access write fails must reuse the inserted record.
    syncMeetingParticipantAccess.mockRejectedValueOnce(new Error("temporary access failure"));
    await expect(autoJoinCalendarEvent(input)).rejects.toThrow("temporary access failure");
    await expect(autoJoinCalendarEvent(input)).resolves.toMatchObject({ action: "repaired", meetingId: storedMeeting.id });
    expect(meetingValues).toHaveBeenCalledTimes(1);
    expect(meetingValues).toHaveBeenCalledWith(expect.objectContaining({
      status: "missed", platform, title: input.event.title,
      startedAt: new Date(input.event.startsAt),
    }));
    expect(applyMeetingShareRules).toHaveBeenCalled();
    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(scheduleLocationReminder).not.toHaveBeenCalled();
  });

  it("does not create a new meeting for a past repair event", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-02T01:00:00.000Z"));

    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-07-01T20:30:00.000Z:url:https://meet.google.com/abc-defg-hij",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });
    const existingLimit = vi.fn().mockResolvedValue([]);

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        repairMode: true,
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
          workspaceDomain: "iosg.vc",
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          title: "Past partner call",
          startsAt: "2026-07-01T20:30:00.000Z",
          endsAt: "2026-07-01T21:00:00.000Z",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      reason: "already_scheduled",
    });

    expect(scheduleRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(scheduleRecallBot).not.toHaveBeenCalled();
  });

  it("rejects a Recall Calendar V2 replacement response without the new bot id", async () => {
    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T13:00:00.000Z:url:https://zoom.us/j/2345678901",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T13:30:00.000Z:url:https://zoom.us/j/2345678901",
        recallBotId: "old_bot",
        meetingUrl: "https://zoom.us/j/2345678901",
        startedAt: new Date("2026-06-30T13:30:00.000Z"),
        status: "scheduled",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    deleteRecallCalendarEventBot.mockResolvedValue({});
    scheduleRecallCalendarEventBot.mockResolvedValue({
      bots: [
        {
          bot_id: "old_bot",
          deduplication_key:
            "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T13:30:00.000Z:url:https://zoom.us/j/2345678901",
        },
      ],
    });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          title: "Investment strategy moved",
          startsAt: "2026-06-30T13:00:00.000Z",
          endsAt: null,
          meetingUrl: "https://zoom.us/j/2345678901",
        },
      }),
    ).rejects.toThrow("Recall bot response missing id");

    expect(deleteRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "failed",
        updatedAt: expect.any(Date),
      }),
    );
  });

  it("cancels an existing scheduled Recall bot when the calendar event loses its meeting link", async () => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        recallBotId: "bot_123",
        meetingUrl: "https://meet.google.com/old-link",
        startedAt: new Date("2026-06-30T12:00:00.000Z"),
        status: "scheduled",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });
    deleteScheduledRecallBot.mockResolvedValue({});

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          title: "Partner sync",
          startsAt: "2026-06-30T13:00:00.000Z",
          endsAt: null,
          location: null,
          description: null,
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      reason: "missing_meeting_link",
    });

    expect(deleteScheduledRecallBot).toHaveBeenCalledWith({ botId: "bot_123" });
    expect(scheduleRecallBot).not.toHaveBeenCalled();
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: null,
        meetingUrl: null,
        startedAt: new Date("2026-06-30T13:00:00.000Z"),
        status: "failed",
        title: "Partner sync",
        updatedAt: expect.any(Date),
      }),
    );
  });

  it("marks a deleted scheduled calendar meeting as cancelled", async () => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        recallBotId: null,
        meetingUrl: "https://meet.google.com/old-link",
        startedAt: new Date("2026-06-30T12:00:00.000Z"),
        status: "scheduled",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          title: "Partner sync",
          startsAt: "2026-06-30T13:00:00.000Z",
          endsAt: null,
          isDeleted: true,
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      reason: "missing_meeting_link",
    });

    expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(deleteScheduledRecallBot).not.toHaveBeenCalled();
    expect(calendarEventValues).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingUrl: null,
        teamMeetingKey: null,
      }),
    );
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: null,
        meetingUrl: null,
        teamMeetingKey: null,
        status: "cancelled",
        title: "Partner sync",
        updatedAt: expect.any(Date),
      }),
    );
  });

  it("cancels a deleted scheduled calendar meeting even when the deleted event still has a location", async () => {
    const calendarEventReturning = vi
      .fn()
      .mockResolvedValue([{ id: "33333333-3333-4333-8333-333333333333" }]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: "44444444-4444-4444-8444-444444444444",
          recallBotId: "bot_123",
          meetingUrl: "https://zoom.us/j/2345678901",
          startedAt: new Date("2026-06-30T12:00:00.000Z"),
          status: "scheduled",
        },
      ])
      .mockResolvedValueOnce([]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: existingLimit,
        }),
      }),
    });
    update.mockReturnValue({ set: updateSet });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          title: "Test",
          startsAt: "2026-06-30T13:00:00.000Z",
          endsAt: null,
          isDeleted: true,
          location: "https://zoom.us/j/2345678901",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      reason: "missing_meeting_link",
    });

    expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(deleteScheduledRecallBot).not.toHaveBeenCalled();
    expect(calendarEventValues).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingUrl: null,
        teamMeetingKey: null,
      }),
    );
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: null,
        meetingUrl: null,
        teamMeetingKey: null,
        status: "cancelled",
        title: "Test",
        updatedAt: expect.any(Date),
      }),
    );
  });

  it("keeps a shared team meeting scheduled when one Recall calendar event is deleted", async () => {
    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
        recallBotId: "bot_123",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        startedAt: new Date("2026-06-30T12:00:00.000Z"),
        status: "scheduled",
      },
    ]);
    const activeSiblingLimit = vi.fn().mockResolvedValue([
      {
        id: "77777777-7777-4777-8777-777777777777",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
      },
    ]);

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: existingLimit,
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: activeSiblingLimit,
          }),
        }),
      });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          isDeleted: true,
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      reason: "shared_meeting_still_scheduled",
    });

    expect(deleteRecallCalendarEventBot).not.toHaveBeenCalled();
    expect(deleteScheduledRecallBot).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("cancels a shared team meeting when remaining sibling events are unsupported", async () => {
    const calendarEventReturning = vi.fn().mockResolvedValue([
      {
        id: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
      },
    ]);
    const calendarEventOnConflictDoUpdate = vi
      .fn()
      .mockReturnValue({ returning: calendarEventReturning });
    const calendarEventValues = vi
      .fn()
      .mockReturnValue({ onConflictDoUpdate: calendarEventOnConflictDoUpdate });

    const existingLimit = vi.fn().mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        calendarEventId: "33333333-3333-4333-8333-333333333333",
        teamMeetingKey:
          "team:22222222-2222-4222-8222-222222222222:start:2026-06-30T12:00:00.000Z:url:https://meet.google.com/abc-defg-hij",
        recallBotId: "bot_123",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        startedAt: new Date("2026-06-30T12:00:00.000Z"),
        status: "scheduled",
      },
    ]);
    const unsupportedSiblingLimit = vi.fn().mockResolvedValue([
      {
        id: "77777777-7777-4777-8777-777777777777",
        meetingUrl: "https://example.com/not-a-supported-meeting",
      },
    ]);
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });

    insert.mockReturnValueOnce({ values: calendarEventValues });
    select
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: existingLimit,
          }),
        }),
      })
      .mockReturnValueOnce({
        from: () => ({
          where: () => ({
            limit: unsupportedSiblingLimit,
          }),
        }),
      });
    update.mockReturnValue({ set: updateSet });

    const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");

    await expect(
      autoJoinCalendarEvent({
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "55555555-5555-4555-8555-555555555555",
          autoJoinEnabled: true,
        },
        event: {
          externalEventId: "google_event_123",
          recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
          title: "Partner sync",
          startsAt: "2026-06-30T12:00:00.000Z",
          meetingUrl: "https://example.com/not-a-supported-meeting",
        },
      }),
    ).resolves.toEqual({
      action: "skipped",
      calendarEventId: "33333333-3333-4333-8333-333333333333",
      meetingId: "44444444-4444-4444-8444-444444444444",
      meetingUrl: "https://example.com/not-a-supported-meeting",
      reason: "unsupported_meeting_link",
    });

    expect(deleteRecallCalendarEventBot).toHaveBeenCalledWith({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
    });
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        recallBotId: null,
        teamMeetingKey: null,
        status: "failed",
      }),
    );
  });
});
