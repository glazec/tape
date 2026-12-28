import { afterEach, describe, expect, it, vi } from "vitest";

const {
  autoJoinCalendarEvent,
  databaseSql,
  insert,
  listRecallCalendarEvents,
  listRecallCalendars,
  replaceDisconnectedRecallCalendarForWorkspace,
  retrieveRecallCalendar,
  select,
  update,
  updateRecallCalendar,
} = vi.hoisted(() => ({
  autoJoinCalendarEvent: vi.fn(),
    databaseSql: vi.fn(),
    insert: vi.fn(),
    listRecallCalendarEvents: vi.fn(),
    listRecallCalendars: vi.fn(),
    replaceDisconnectedRecallCalendarForWorkspace: vi.fn(),
    retrieveRecallCalendar: vi.fn(),
    select: vi.fn(),
    update: vi.fn(),
    updateRecallCalendar: vi.fn(),
  }));

vi.mock("@/db/client", () => ({
  databaseSql,
  db: {
    insert,
    select,
    update,
  },
}));

vi.mock("@/lib/calendar-auto-join", () => ({
  autoJoinCalendarEvent,
}));

vi.mock("@/lib/google-calendar-oauth", () => ({
  replaceDisconnectedRecallCalendarForWorkspace,
}));

vi.mock("@/lib/vendors/recall", () => ({
  listRecallCalendarEvents,
  listRecallCalendars,
  retrieveRecallCalendar,
  updateRecallCalendar,
}));

describe("processRecallCalendarWebhook", () => {
  afterEach(() => {
    autoJoinCalendarEvent.mockReset();
    databaseSql.mockReset();
    insert.mockReset();
    listRecallCalendarEvents.mockReset();
    listRecallCalendars.mockReset();
    replaceDisconnectedRecallCalendarForWorkspace.mockReset();
    retrieveRecallCalendar.mockReset();
    select.mockReset();
    update.mockReset();
    updateRecallCalendar.mockReset();
    vi.resetModules();
  });

  it("preserves the all day distinction for invitations without a venue", async () => {
    const { normalizeRecallCalendarEvent } = await import("@/lib/recall-calendar");
    const allDay = normalizeRecallCalendarEvent({
      id: "all-day-event", start_time: "2099-06-30T00:00:00Z",
      raw: { summary: "Shared holiday", start: { date: "2099-06-30" }, attendees: [{ email: "a@example.com" }, { email: "b@example.com" }] },
    });
    expect(allDay).toMatchObject({ isAllDay: true, attendeeEmails: ["a@example.com", "b@example.com"] });
    const timed = normalizeRecallCalendarEvent({
      id: "timed-event", start_time: "2099-06-30T12:00:00Z",
      raw: { summary: "Lunch", start: { dateTime: "2099-06-30T12:00:00Z" } },
    });
    expect(timed?.isAllDay).not.toBe(true);
  });

  it("normalizes update and incremental sync webhooks", async () => {
    const { normalizeRecallCalendarWebhook } = await import("@/lib/recall-calendar");

    expect(normalizeRecallCalendarWebhook({
      event: "calendar.update",
      data: { calendar_id: "calendar_1" },
    })).toEqual({
      eventType: "calendar.update",
      calendarId: "calendar_1",
      lastUpdatedTs: null,
    });
    expect(normalizeRecallCalendarWebhook({
      event: "calendar.sync_events",
      data: {
        calendar_id: "calendar_1",
        last_updated_ts: "2026-07-20T12:00:00.000Z",
      },
    })).toEqual({
      eventType: "calendar.sync_events",
      calendarId: "calendar_1",
      lastUpdatedTs: "2026-07-20T12:00:00.000Z",
    });
  });

  it("accepts Recall sync timestamps with a timezone offset", async () => {
    const { normalizeRecallCalendarWebhook } = await import("@/lib/recall-calendar");
    const lastUpdatedTs = "2026-10-29T04:24:04.227809+00:00";

    expect(normalizeRecallCalendarWebhook({
      event: "calendar.sync_events",
      data: { calendar_id: "calendar_1", last_updated_ts: lastUpdatedTs },
    })).toEqual({
      eventType: "calendar.sync_events",
      calendarId: "calendar_1",
      lastUpdatedTs,
    });
  });

  it("syncs changed Recall calendar events into the existing auto join worker", async () => {
    select.mockReturnValue({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: "33333333-3333-4333-8333-333333333333",
                teamId: "22222222-2222-4222-8222-222222222222",
                userId: "11111111-1111-4111-8111-111111111111",
                userEmail: "test@iosg.vc",
                autoJoinEnabled: true,
              },
            ]),
          }),
        }),
      }),
    });
    update.mockReturnValue({
      set: () => ({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    listRecallCalendarEvents.mockResolvedValue([
      {
        id: "55555555-5555-4555-8555-555555555555",
        calendar_id: "44444444-4444-4444-8444-444444444444",
        platform_id: "google_event_123",
        ical_uid: "shared_event_123@example.com",
        start_time: "2026-06-30T12:00:00.000Z",
        end_time: "2026-06-30T12:30:00.000Z",
        meeting_url: "https://meet.google.com/abc-defg-hij",
        is_deleted: false,
        raw: {
          summary: "Partner sync",
          originalStartTime: {
            dateTime: "2026-06-30T12:00:00.000Z",
          },
          attendees: [
            {
              email: "alice@example.com",
              responseStatus: "declined",
            },
          ],
        },
      },
    ]);
    autoJoinCalendarEvent.mockResolvedValue({
      action: "scheduled",
      recallBotId: "bot_123",
    });

    const { processRecallCalendarWebhook } = await import("@/lib/recall-calendar");

    await expect(
      processRecallCalendarWebhook({
        eventType: "calendar.sync_events",
        calendarId: "44444444-4444-4444-8444-444444444444",
        lastUpdatedTs: "2026-06-30T11:00:00.000Z",
      }),
    ).resolves.toEqual({ action: "synced", count: 1 });

    expect(listRecallCalendarEvents).toHaveBeenCalledWith({
      calendarId: "44444444-4444-4444-8444-444444444444",
      updatedAtGte: "2026-06-30T11:00:00.000Z",
    });
    expect(autoJoinCalendarEvent).toHaveBeenCalledWith({
      repairMode: true,
      connection: {
        accountEmail: "test@iosg.vc",
        id: "33333333-3333-4333-8333-333333333333",
        teamId: "22222222-2222-4222-8222-222222222222",
        userId: "11111111-1111-4111-8111-111111111111",
        autoJoinEnabled: true,
        workspaceDomain: "iosg.vc",
      },
      event: expect.objectContaining({
        externalEventId: "google_event_123",
        recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
        recallCalendarEventDeduplicationKey:
          "shared_event_123@example.com:2026-06-30T12:00:00.000Z",
        title: "Partner sync",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        attendeeEmails: ["alice@example.com"],
        attendees: [
          {
            email: "alice@example.com",
            responseStatus: "declined",
          },
        ],
      }),
    });
  });

  const webhook = {
    eventType: "calendar.sync_events" as const,
    calendarId: "calendar",
    lastUpdatedTs: "2026-06-30T11:00:00.000Z",
  };

  function mockBatch(hours: number[]) {
    select.mockReturnValue({
      from: () => ({ innerJoin: () => ({ where: () => ({
        limit: async () => [{ id: "connection", userEmail: "test@example.com", autoJoinEnabled: true }],
      }) }) }),
    });
    update.mockReturnValue({ set: () => ({ where: async () => undefined }) });
    const events = hours.map((hour, index) => ({
      id: String(index),
      start_time: new Date(Date.UTC(2099, 0, 1, hour)).toISOString(),
    }));
    listRecallCalendarEvents.mockResolvedValue(events);
    databaseSql.mockResolvedValue(events.map(event => ({
      external_event_id: event.id, starts_at: event.start_time,
    })));
    return events;
  }

  it("limits independent changes to three while preserving occurrence and reschedule order", async () => {
    const events = mockBatch([1, 2, 3, 4, 4, 5, 6, 7, 8, 9]);
    events[6].start_time = events[8].start_time;
    Object.assign(events[8], { is_deleted: true });
    const batches: string[][] = [];
    let pending = 0;
    autoJoinCalendarEvent.mockImplementation(async ({ event }) => {
      if (!pending++) batches.push([]);
      batches.at(-1)!.push(event.externalEventId);
      await Promise.resolve();
      pending--;
    });
    const { processRecallCalendarWebhook } = await import("@/lib/recall-calendar");
    await expect(processRecallCalendarWebhook(webhook)).resolves.toEqual({ action: "synced", count: 10 });
    expect(batches).toEqual([["0", "1", "2"], ["3"], ["4", "5"], ["6"], ["7"], ["8"], ["9"]]);
    expect(update).toHaveBeenCalledOnce();
  });

  it("serializes live, new and repeated events and conflicting bot or occurrence identities", async () => {
    const events = mockBatch([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const event of events.slice(0, 2)) Object.assign(event, { ical_uid: "shared" });
    for (const event of events.slice(1, 3)) Object.assign(event, { bots: [{ bot_id: "shared" }] });
    events[3].start_time = new Date(Date.now() - 60_000).toISOString();
    events[4].id = "new";
    events[6].id = events[5].id;
    databaseSql.mockResolvedValue(events.filter((_, index) => index !== 4 && index !== 6)
      .map(event => ({ external_event_id: event.id, starts_at: event.start_time })));
    let pending = false;
    autoJoinCalendarEvent.mockImplementation(async () => {
      expect(pending).toBe(false);
      pending = true;
      await Promise.resolve();
      pending = false;
    });
    const { processRecallCalendarWebhook } = await import("@/lib/recall-calendar");
    await expect(processRecallCalendarWebhook(webhook)).resolves.toEqual({ action: "synced", count: 8 });
  });

  it("drains concurrent changes before failing without starting another batch or moving the cursor", async () => {
    mockBatch([1, 2, 3, 4]);
    let drained = false;
    autoJoinCalendarEvent.mockRejectedValueOnce(new Error("sync failed")).mockImplementationOnce(
      () => new Promise<void>(resolve => setTimeout(() => { drained = true; resolve(); }, 5)),
    );
    const { processRecallCalendarWebhook } = await import("@/lib/recall-calendar");
    await expect(processRecallCalendarWebhook(webhook)).rejects.toThrow("sync failed");
    expect(drained).toBe(true);
    expect(autoJoinCalendarEvent).toHaveBeenCalledTimes(3);
    expect(update).not.toHaveBeenCalled();
  });

  it("does not move the sync cursor backward for an out-of-order webhook", async () => {
    select.mockReturnValue({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: "33333333-3333-4333-8333-333333333333",
                teamId: "22222222-2222-4222-8222-222222222222",
                userId: "11111111-1111-4111-8111-111111111111",
                userEmail: "test@iosg.vc",
                autoJoinEnabled: true,
                recallCalendarId: "44444444-4444-4444-8444-444444444444",
                recallCalendarLastSyncedAt: new Date(
                  "2026-06-30T12:00:00.000Z",
                ),
              },
            ]),
          }),
        }),
      }),
    });
    listRecallCalendarEvents.mockResolvedValue([]);

    const { processRecallCalendarWebhook } = await import("@/lib/recall-calendar");

    await processRecallCalendarWebhook({
      eventType: "calendar.sync_events",
      calendarId: "44444444-4444-4444-8444-444444444444",
      lastUpdatedTs: "2026-06-30T11:00:00.000Z",
    });

    expect(listRecallCalendarEvents).toHaveBeenCalledWith({
      calendarId: "44444444-4444-4444-8444-444444444444",
      updatedAtGte: "2026-06-30T11:00:00.000Z",
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("pulls upcoming Recall calendar events for a connected workspace", async () => {
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: "33333333-3333-4333-8333-333333333333",
              teamId: "22222222-2222-4222-8222-222222222222",
              userId: "11111111-1111-4111-8111-111111111111",
              autoJoinEnabled: true,
              recallCalendarId: "44444444-4444-4444-8444-444444444444",
            },
          ]),
        }),
      }),
    });
    update.mockReturnValue({
      set: () => ({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    listRecallCalendarEvents.mockResolvedValue([
      {
        id: "55555555-5555-4555-8555-555555555555",
        platform_id: "google_event_123",
        ical_uid: "shared_event_123@example.com",
        start_time: "2026-06-30T12:00:00.000Z",
        end_time: "2026-06-30T12:30:00.000Z",
        meeting_url: "https://meet.google.com/abc-defg-hij",
        is_deleted: false,
        raw: {
          summary: "Partner sync",
          originalStartTime: {
            dateTime: "2026-06-30T12:00:00.000Z",
          },
        },
      },
    ]);
    autoJoinCalendarEvent.mockResolvedValue({
      action: "scheduled",
      recallBotId: "bot_123",
    });

    const { syncRecallCalendarEventsForWorkspace } = await import(
      "@/lib/recall-calendar"
    );

    await expect(
      syncRecallCalendarEventsForWorkspace({
        workspace: {
          userId: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          domain: "example.com",
        },
        autoJoinEnabled: true,
        now: new Date("2026-06-27T04:00:00.000Z"),
        ...({ forceBotConfigRefresh: true } as Record<string, unknown>),
      }),
    ).resolves.toEqual({
      connectionId: "33333333-3333-4333-8333-333333333333",
      failedEventCount: 0,
      syncedEventCount: 1,
    });

    expect(listRecallCalendarEvents).toHaveBeenCalledWith({
      calendarId: "44444444-4444-4444-8444-444444444444",
      startTimeGte: "2026-06-26T04:00:00.000Z",
    });
    expect(autoJoinCalendarEvent).toHaveBeenCalledWith({
      connection: {
        id: "33333333-3333-4333-8333-333333333333",
        teamId: "22222222-2222-4222-8222-222222222222",
        userId: "11111111-1111-4111-8111-111111111111",
        autoJoinEnabled: true,
        workspaceDomain: "example.com",
      },
      event: expect.objectContaining({
        externalEventId: "google_event_123",
        recallCalendarEventId: "55555555-5555-4555-8555-555555555555",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
      }),
      forceBotConfigRefresh: true,
      repairMode: true,
    });
  });

  it("replaces a disconnected Recall calendar before syncing meetings", async () => {
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: "33333333-3333-4333-8333-333333333333",
              teamId: "22222222-2222-4222-8222-222222222222",
              userId: "11111111-1111-4111-8111-111111111111",
              autoJoinEnabled: true,
              recallCalendarId: "disconnected_calendar",
              recallCalendarStatus: "connected",
            },
          ]),
        }),
      }),
    });
    retrieveRecallCalendar.mockResolvedValue({
      id: "disconnected_calendar",
      status: "disconnected",
    });
    replaceDisconnectedRecallCalendarForWorkspace.mockResolvedValue({
      id: "replacement_calendar",
      status: "connected",
    });
    update.mockReturnValue({
      set: () => ({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    listRecallCalendarEvents.mockResolvedValue([]);

    const { syncRecallCalendarEventsForWorkspace } = await import(
      "@/lib/recall-calendar"
    );
    const workspace = {
      userId: "11111111-1111-4111-8111-111111111111",
      teamId: "22222222-2222-4222-8222-222222222222",
      domain: "example.com",
    };

    await expect(
      syncRecallCalendarEventsForWorkspace({
        workspace,
        autoJoinEnabled: true,
        now: new Date("2026-06-27T04:00:00.000Z"),
      }),
    ).resolves.toEqual({
      connectionId: "33333333-3333-4333-8333-333333333333",
      failedEventCount: 0,
      syncedEventCount: 0,
    });

    expect(replaceDisconnectedRecallCalendarForWorkspace).toHaveBeenCalledWith({
      workspace,
      connectionId: "33333333-3333-4333-8333-333333333333",
      disconnectedCalendarId: "disconnected_calendar",
    });
    expect(listRecallCalendarEvents).toHaveBeenCalledWith({
      calendarId: "replacement_calendar",
      startTimeGte: "2026-06-26T04:00:00.000Z",
    });
  });

  it("uses the change cursor for an already synchronized calendar", async () => {
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: "33333333-3333-4333-8333-333333333333",
              teamId: "22222222-2222-4222-8222-222222222222",
              userId: "11111111-1111-4111-8111-111111111111",
              autoJoinEnabled: true,
              recallCalendarId: "44444444-4444-4444-8444-444444444444",
              recallCalendarLastSyncedAt: new Date("2026-06-27T03:00:00.000Z"),
            },
          ]),
        }),
      }),
    });
    update.mockReturnValue({
      set: () => ({ where: vi.fn().mockResolvedValue(undefined) }),
    });
    databaseSql.mockResolvedValue([]);
    listRecallCalendarEvents.mockResolvedValue([]);

    const { syncRecallCalendarEventsForWorkspace } = await import(
      "@/lib/recall-calendar"
    );

    await syncRecallCalendarEventsForWorkspace({
      workspace: {
        userId: "11111111-1111-4111-8111-111111111111",
        teamId: "22222222-2222-4222-8222-222222222222",
        domain: "example.com",
      },
      autoJoinEnabled: true,
      now: new Date("2026-06-27T04:00:00.000Z"),
    });

    expect(listRecallCalendarEvents).toHaveBeenCalledTimes(1);
    expect(listRecallCalendarEvents).toHaveBeenCalledWith({
      calendarId: "44444444-4444-4444-8444-444444444444",
      updatedAtGte: "2026-06-27T02:55:00.000Z",
    });
    const repairSql = databaseSql.mock.calls[0]?.[0].join(" ") ?? "";

    expect(repairSql).toContain("meeting.id is null");
    expect(repairSql).toContain(
      "teams[.]microsoft[.]com/(l/meetup-join|meet)/",
    );
    expect(repairSql).toContain("teams[.]live[.]com/meet/");
    expect(repairSql).toContain("meeting.status = 'scheduled'");
    expect(repairSql).toContain("event.starts_at + interval '1 hour'");
    expect(repairSql).toContain("<= ");
    expect(repairSql).toContain(
      "meeting.meeting_url is distinct from event.meeting_url",
    );
    expect(repairSql).toContain(
      "meeting.started_at is distinct from event.starts_at",
    );
    expect(repairSql).toContain("meeting.recall_recording_id is not null");
    expect(repairSql).toContain("event.ends_at");
    expect(repairSql).toContain("event.starts_at + interval '1 hour'");
    expect(autoJoinCalendarEvent).not.toHaveBeenCalled();
  });

  it("loads a full repair window only for local meetings needing repair", async () => {
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: "33333333-3333-4333-8333-333333333333",
              teamId: "22222222-2222-4222-8222-222222222222",
              userId: "11111111-1111-4111-8111-111111111111",
              autoJoinEnabled: true,
              recallCalendarId: "44444444-4444-4444-8444-444444444444",
              recallCalendarLastSyncedAt: new Date("2026-06-27T03:00:00.000Z"),
            },
          ]),
        }),
      }),
    });
    update.mockReturnValue({
      set: () => ({ where: vi.fn().mockResolvedValue(undefined) }),
    });
    databaseSql.mockResolvedValue([{ external_event_id: "repair_event" }]);
    listRecallCalendarEvents
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "55555555-5555-4555-8555-555555555555",
          platform_id: "repair_event",
          start_time: "2026-06-30T12:00:00.000Z",
          meeting_url: "https://meet.google.com/abc-defg-hij",
          is_deleted: false,
          raw: { summary: "Repair me" },
        },
        {
          id: "66666666-6666-4666-8666-666666666666",
          platform_id: "healthy_event",
          start_time: "2026-06-30T13:00:00.000Z",
          meeting_url: "https://meet.google.com/xyz-abcd-efg",
          is_deleted: false,
          raw: { summary: "Healthy" },
        },
      ]);
    autoJoinCalendarEvent.mockResolvedValue({ action: "scheduled" });

    const { syncRecallCalendarEventsForWorkspace } = await import(
      "@/lib/recall-calendar"
    );

    await syncRecallCalendarEventsForWorkspace({
      workspace: {
        userId: "11111111-1111-4111-8111-111111111111",
        teamId: "22222222-2222-4222-8222-222222222222",
        domain: "example.com",
      },
      autoJoinEnabled: true,
      now: new Date("2026-06-27T04:00:00.000Z"),
    });

    expect(listRecallCalendarEvents).toHaveBeenNthCalledWith(1, {
      calendarId: "44444444-4444-4444-8444-444444444444",
      updatedAtGte: "2026-06-27T02:55:00.000Z",
    });
    expect(listRecallCalendarEvents).toHaveBeenNthCalledWith(2, {
      calendarId: "44444444-4444-4444-8444-444444444444",
      startTimeGte: "2026-06-26T04:00:00.000Z",
    });
    expect(autoJoinCalendarEvent).toHaveBeenCalledTimes(1);
    expect(autoJoinCalendarEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ externalEventId: "repair_event" }),
        repairMode: true,
      }),
    );
  });

  it("reports a recoverable event failure without advancing the sync cursor", async () => {
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: "33333333-3333-4333-8333-333333333333",
              teamId: "22222222-2222-4222-8222-222222222222",
              userId: "11111111-1111-4111-8111-111111111111",
              autoJoinEnabled: true,
              recallCalendarId: "44444444-4444-4444-8444-444444444444",
            },
          ]),
        }),
      }),
    });
    update.mockReturnValue({
      set: () => ({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    listRecallCalendarEvents.mockResolvedValue([
      {
        id: "55555555-5555-4555-8555-555555555555",
        platform_id: "google_event_123",
        start_time: "2026-06-30T12:00:00.000Z",
        meeting_url: "https://meet.google.com/abc-defg-hij",
        is_deleted: false,
        raw: { summary: "Partner sync" },
      },
      {
        id: "66666666-6666-4666-8666-666666666666",
        platform_id: "google_event_456",
        start_time: "2026-06-30T13:00:00.000Z",
        meeting_url: "https://meet.google.com/xyz-abcd-efg",
        is_deleted: false,
        raw: { summary: "Founder sync" },
      },
    ]);
    autoJoinCalendarEvent
      .mockRejectedValueOnce(
        new Error("Recall calendar bot scheduling failed with 409 Conflict"),
      )
      .mockResolvedValueOnce({
        action: "scheduled",
        recallBotId: "bot_456",
      });

    const { syncRecallCalendarEventsForWorkspace } = await import(
      "@/lib/recall-calendar"
    );

    await expect(
      syncRecallCalendarEventsForWorkspace({
        workspace: {
          userId: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          domain: "example.com",
        },
        autoJoinEnabled: true,
        now: new Date("2026-06-29T04:00:00.000Z"),
      }),
    ).resolves.toEqual({
      connectionId: "33333333-3333-4333-8333-333333333333",
      failedEventCount: 1,
      syncedEventCount: 1,
    });
    expect(autoJoinCalendarEvent).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
  });

  it("reconciles recently started Recall calendar events that have not ended", async () => {
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: "33333333-3333-4333-8333-333333333333",
              teamId: "22222222-2222-4222-8222-222222222222",
              userId: "11111111-1111-4111-8111-111111111111",
              autoJoinEnabled: true,
              recallCalendarId: "44444444-4444-4444-8444-444444444444",
            },
          ]),
        }),
      }),
    });
    update.mockReturnValue({
      set: () => ({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    listRecallCalendarEvents.mockResolvedValue([
      {
        id: "55555555-5555-4555-8555-555555555555",
        platform_id: "google_event_123",
        start_time: "2026-06-27T03:30:00.000Z",
        end_time: "2026-06-27T04:15:00.000Z",
        meeting_url: "https://zoom.us/j/2345678901",
        is_deleted: false,
        raw: {
          summary: "Investment strategy moved",
        },
      },
    ]);
    autoJoinCalendarEvent.mockResolvedValue({
      action: "updated",
      recallBotId: "bot_123",
    });

    const { syncRecallCalendarEventsForWorkspace } = await import(
      "@/lib/recall-calendar"
    );

    await expect(
      syncRecallCalendarEventsForWorkspace({
        workspace: {
          userId: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          domain: "example.com",
        },
        autoJoinEnabled: true,
        now: new Date("2026-06-27T04:00:00.000Z"),
      }),
    ).resolves.toEqual({
      connectionId: "33333333-3333-4333-8333-333333333333",
      failedEventCount: 0,
      syncedEventCount: 1,
    });

    expect(listRecallCalendarEvents).toHaveBeenCalledWith({
      calendarId: "44444444-4444-4444-8444-444444444444",
      startTimeGte: "2026-06-26T04:00:00.000Z",
    });
    expect(autoJoinCalendarEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({
          externalEventId: "google_event_123",
          startsAt: "2026-06-27T03:30:00.000Z",
          endsAt: "2026-06-27T04:15:00.000Z",
        }),
        repairMode: true,
      }),
    );
  });

  it("passes deleted future Recall calendar events through repair sync", async () => {
    select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: "33333333-3333-4333-8333-333333333333",
              teamId: "22222222-2222-4222-8222-222222222222",
              userId: "11111111-1111-4111-8111-111111111111",
              autoJoinEnabled: true,
              recallCalendarId: "44444444-4444-4444-8444-444444444444",
            },
          ]),
        }),
      }),
    });
    update.mockReturnValue({
      set: () => ({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    listRecallCalendarEvents.mockResolvedValue([
      {
        id: "55555555-5555-4555-8555-555555555555",
        platform_id: "google_event_123",
        start_time: "2026-06-30T12:00:00.000Z",
        end_time: "2026-06-30T12:30:00.000Z",
        meeting_url: "https://zoom.us/j/2345678901",
        is_deleted: true,
        raw: {
          summary: "Cancelled partner sync",
        },
      },
    ]);
    autoJoinCalendarEvent.mockResolvedValue({
      action: "skipped",
      reason: "missing_meeting_link",
    });

    const { syncRecallCalendarEventsForWorkspace } = await import(
      "@/lib/recall-calendar"
    );

    await expect(
      syncRecallCalendarEventsForWorkspace({
        workspace: {
          userId: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          domain: "example.com",
        },
        autoJoinEnabled: true,
        now: new Date("2026-06-29T04:00:00.000Z"),
      }),
    ).resolves.toEqual({
      connectionId: "33333333-3333-4333-8333-333333333333",
      failedEventCount: 0,
      syncedEventCount: 1,
    });

    expect(listRecallCalendarEvents).toHaveBeenCalledWith({
      calendarId: "44444444-4444-4444-8444-444444444444",
      startTimeGte: "2026-06-28T04:00:00.000Z",
    });
    expect(autoJoinCalendarEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({
          externalEventId: "google_event_123",
          isDeleted: true,
          meetingUrl: null,
        }),
        repairMode: true,
      }),
    );
  });

  it("upgrades an existing local calendar row to a Recall managed calendar", async () => {
    const updateSet = vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    });
    const workspaceLimit = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: "33333333-3333-4333-8333-333333333333",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "11111111-1111-4111-8111-111111111111",
          autoJoinEnabled: false,
          recallCalendarId: null,
          recallCalendarStatus: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "33333333-3333-4333-8333-333333333333",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "11111111-1111-4111-8111-111111111111",
          autoJoinEnabled: false,
          recallCalendarId: null,
          recallCalendarStatus: null,
        },
      ]);

    select.mockReturnValue({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
        where: () => ({
          limit: workspaceLimit,
        }),
      }),
    });
    update.mockReturnValue({
      set: updateSet,
    });
    listRecallCalendars.mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        platform: "google_calendar",
        platform_email: "test@iosg.vc",
        status: "connected",
        metadata: {
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "11111111-1111-4111-8111-111111111111",
        },
      },
    ]);
    listRecallCalendarEvents.mockResolvedValue([]);

    const { syncRecallCalendarEventsForWorkspace } = await import(
      "@/lib/recall-calendar"
    );

    await expect(
      syncRecallCalendarEventsForWorkspace({
        workspace: {
          userId: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          domain: "iosg.vc",
        },
        autoJoinEnabled: true,
        now: new Date("2026-06-27T04:00:00.000Z"),
      }),
    ).resolves.toEqual({
      connectionId: "33333333-3333-4333-8333-333333333333",
      failedEventCount: 0,
      syncedEventCount: 0,
    });

    expect(insert).not.toHaveBeenCalled();
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        externalCalendarId: "primary",
        recallCalendarId: "44444444-4444-4444-8444-444444444444",
        recallCalendarStatus: "connected",
      }),
    );
  });

  it("adopts a Recall managed calendar when the workspace has no local connection", async () => {
    const values = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([
        {
          id: "33333333-3333-4333-8333-333333333333",
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "11111111-1111-4111-8111-111111111111",
          autoJoinEnabled: true,
          recallCalendarId: "44444444-4444-4444-8444-444444444444",
          recallCalendarStatus: "connected",
        },
      ]),
    });

    select.mockReturnValue({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
        where: () => ({
          limit: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    insert.mockReturnValue({
      values,
    });
    update.mockReturnValue({
      set: () => ({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    listRecallCalendars.mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        platform: "google_calendar",
        platform_email: "test@iosg.vc",
        status: "connected",
        metadata: {
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "11111111-1111-4111-8111-111111111111",
        },
      },
    ]);
    listRecallCalendarEvents.mockResolvedValue([]);

    const { syncRecallCalendarEventsForWorkspace } = await import(
      "@/lib/recall-calendar"
    );

    await expect(
      syncRecallCalendarEventsForWorkspace({
        workspace: {
          userId: "11111111-1111-4111-8111-111111111111",
          teamId: "22222222-2222-4222-8222-222222222222",
          domain: "iosg.vc",
        },
        autoJoinEnabled: true,
        now: new Date("2026-06-27T04:00:00.000Z"),
      }),
    ).resolves.toEqual({
      connectionId: "33333333-3333-4333-8333-333333333333",
      failedEventCount: 0,
      syncedEventCount: 0,
    });

    expect(listRecallCalendars).toHaveBeenCalled();
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        externalCalendarId: "primary",
        recallCalendarId: "44444444-4444-4444-8444-444444444444",
        recallCalendarStatus: "connected",
      }),
    );
    expect(listRecallCalendarEvents).toHaveBeenCalledWith({
      calendarId: "44444444-4444-4444-8444-444444444444",
      startTimeGte: "2026-06-26T04:00:00.000Z",
    });
    expect(updateRecallCalendar).not.toHaveBeenCalled();
  });

  it("does not adopt a Recall managed calendar tagged to another workspace", async () => {
    const updateSet = vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    });

    select.mockReturnValue({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: "33333333-3333-4333-8333-333333333333",
                teamId: "22222222-2222-4222-8222-222222222222",
                userId: "11111111-1111-4111-8111-111111111111",
                userEmail: "test@iosg.vc",
                autoJoinEnabled: true,
                recallCalendarId: "44444444-4444-4444-8444-444444444444",
                recallCalendarStatus: "connected",
              },
            ]),
          }),
        }),
        where: () => ({
          limit: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    update.mockReturnValue({
      set: updateSet,
    });
    listRecallCalendars.mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        platform: "google_calendar",
        platform_email: "test@iosg.vc",
        status: "connected",
        metadata: {
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "11111111-1111-4111-8111-111111111111",
        },
      },
    ]);
    listRecallCalendarEvents.mockResolvedValue([]);
    updateRecallCalendar.mockResolvedValue({});

    const {
      RecallCalendarConnectionError,
      syncRecallCalendarEventsForWorkspace,
    } = await import("@/lib/recall-calendar");

    await expect(
      syncRecallCalendarEventsForWorkspace({
        workspace: {
          userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          teamId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          domain: "cybertinolab.com",
        },
        autoJoinEnabled: true,
        now: new Date("2026-06-27T04:00:00.000Z"),
      }),
    ).rejects.toBeInstanceOf(RecallCalendarConnectionError);

    expect(updateSet).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(updateRecallCalendar).not.toHaveBeenCalled();
    expect(listRecallCalendarEvents).not.toHaveBeenCalled();
    expect(autoJoinCalendarEvent).not.toHaveBeenCalled();
  });

  it("does not adopt a Recall managed calendar tagged to another user on the same team", async () => {
    const updateSet = vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    });

    select.mockReturnValue({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: "33333333-3333-4333-8333-333333333333",
                teamId: "22222222-2222-4222-8222-222222222222",
                userId: "11111111-1111-4111-8111-111111111111",
                userEmail: "test@iosg.vc",
                autoJoinEnabled: true,
                recallCalendarId: "44444444-4444-4444-8444-444444444444",
                recallCalendarStatus: "connected",
              },
            ]),
          }),
        }),
        where: () => ({
          limit: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
    update.mockReturnValue({
      set: updateSet,
    });
    listRecallCalendars.mockResolvedValue([
      {
        id: "44444444-4444-4444-8444-444444444444",
        platform: "google_calendar",
        platform_email: "test@iosg.vc",
        status: "connected",
        metadata: {
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "11111111-1111-4111-8111-111111111111",
        },
      },
    ]);
    listRecallCalendarEvents.mockResolvedValue([]);
    updateRecallCalendar.mockResolvedValue({});

    const {
      RecallCalendarConnectionError,
      syncRecallCalendarEventsForWorkspace,
    } = await import("@/lib/recall-calendar");

    await expect(
      syncRecallCalendarEventsForWorkspace({
        workspace: {
          userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          teamId: "22222222-2222-4222-8222-222222222222",
          domain: "iosg.vc",
        },
        autoJoinEnabled: true,
        now: new Date("2026-06-27T04:00:00.000Z"),
      }),
    ).rejects.toBeInstanceOf(RecallCalendarConnectionError);

    expect(updateSet).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(updateRecallCalendar).not.toHaveBeenCalled();
    expect(listRecallCalendarEvents).not.toHaveBeenCalled();
    expect(autoJoinCalendarEvent).not.toHaveBeenCalled();
  });
});
