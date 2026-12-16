import { afterEach, describe, expect, it, vi } from "vitest";

describe("Recall Calendar V2 adapter", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("creates a Calendar V2 connection from Google OAuth credentials", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "44444444-4444-4444-8444-444444444444",
          platform: "google_calendar",
          platform_email: "test@iosg.vc",
          status: "connecting",
        }),
        {
          status: 201,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { createRecallCalendar } = await import("@/lib/vendors/recall");

    await expect(
      createRecallCalendar({
        oauthClientId: "google-client-id",
        oauthClientSecret: "google-client-secret",
        oauthRefreshToken: "google-refresh-token",
        platform: "google_calendar",
        metadata: {
          teamId: "22222222-2222-4222-8222-222222222222",
          userId: "11111111-1111-4111-8111-111111111111",
        },
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        id: "44444444-4444-4444-8444-444444444444",
        status: "connecting",
      }),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://us-east-1.recall.ai/api/v2/calendars/",
      {
        method: "POST",
        headers: {
          Authorization: "Token recall-key",
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          oauth_client_id: "google-client-id",
          oauth_client_secret: "google-client-secret",
          oauth_refresh_token: "google-refresh-token",
          platform: "google_calendar",
          metadata: {
            teamId: "22222222-2222-4222-8222-222222222222",
            userId: "11111111-1111-4111-8111-111111111111",
          },
        }),
      },
    );
  });

  it("lists Recall managed calendars", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          next: null,
          results: [
            {
              id: "44444444-4444-4444-8444-444444444444",
              platform: "google_calendar",
              platform_email: "test@iosg.vc",
              status: "connected",
            },
          ],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { listRecallCalendars } = await import("@/lib/vendors/recall");

    await expect(listRecallCalendars()).resolves.toEqual([
      {
        id: "44444444-4444-4444-8444-444444444444",
        platform: "google_calendar",
        platform_email: "test@iosg.vc",
        status: "connected",
      },
    ]);

    expect(fetchMock).toHaveBeenCalledWith(
      "https://us-east-1.recall.ai/api/v2/calendars/",
      {
        method: "GET",
        headers: {
          Authorization: "Token recall-key",
          Accept: "application/json",
        },
      },
    );
  });

  it("deletes a Recall managed calendar", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 204,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { deleteRecallCalendar } = await import("@/lib/vendors/recall");

    await expect(
      deleteRecallCalendar({
        calendarId: "44444444-4444-4444-8444-444444444444",
      }),
    ).resolves.toEqual({});

    expect(fetchMock).toHaveBeenCalledWith(
      "https://us-east-1.recall.ai/api/v2/calendars/44444444-4444-4444-8444-444444444444/",
      {
        method: "DELETE",
        headers: {
          Authorization: "Token recall-key",
          Accept: "application/json",
        },
      },
    );
  });

  it.each([
    "2026-06-30T11:00:00.000Z",
    "2026-10-29T04:24:04.227809+00:00",
  ])("lists changed Recall calendar events since %s", async (updatedAtGte) => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          next: null,
          results: [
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
                attendees: [{ email: "alice@example.com" }],
              },
            },
          ],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { listRecallCalendarEvents } = await import("@/lib/vendors/recall");

    await expect(
      listRecallCalendarEvents({
        calendarId: "44444444-4444-4444-8444-444444444444",
        updatedAtGte,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        id: "55555555-5555-4555-8555-555555555555",
        meeting_url: "https://meet.google.com/abc-defg-hij",
      }),
    ]);

    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://us-east-1.recall.ai/api/v2/calendar-events/?calendar_id=44444444-4444-4444-8444-444444444444&updated_at__gte=${encodeURIComponent(updatedAtGte)}`,
    );
  });

  it.each([new TypeError("fetch failed"), 409, 503])("retries calendar scheduling with the same request after %s", async (failure) => {
    vi.stubEnv("RECALL_API_KEY", "recall-key");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://tape.example.com");
    const fetchMock = vi.fn();
    if (typeof failure === "number") fetchMock.mockResolvedValueOnce(new Response(null, { status: failure }));
    else fetchMock.mockRejectedValueOnce(failure);
    fetchMock.mockResolvedValueOnce(Response.json({ bots: [{ bot_id: "bot-1" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const { scheduleRecallCalendarEventBot } = await import("@/lib/vendors/recall");

    await expect(scheduleRecallCalendarEventBot({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
      deduplicationKey: "same-meeting",
    })).resolves.toEqual({ bots: [{ bot_id: "bot-1" }] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].body).toEqual(fetchMock.mock.calls[0][1].body);
  });

  it("retries when the bot may have been scheduled but the response body was interrupted", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://tape.example.com");
    const interrupted = new ReadableStream({
      start(controller) {
        controller.error(new TypeError("terminated"));
      },
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(interrupted))
      .mockResolvedValueOnce(Response.json({ bots: [{ bot_id: "bot-1" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const { scheduleRecallCalendarEventBot } = await import("@/lib/vendors/recall");

    await expect(scheduleRecallCalendarEventBot({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
      deduplicationKey: "same-meeting",
    })).resolves.toEqual({ bots: [{ bot_id: "bot-1" }] });
    expect(fetchMock.mock.calls[1][1].body).toEqual(fetchMock.mock.calls[0][1].body);
  });

  it("does not retry an invalid calendar scheduling request", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://tape.example.com");
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const { scheduleRecallCalendarEventBot } = await import("@/lib/vendors/recall");
    await expect(scheduleRecallCalendarEventBot({
      calendarEventId: "55555555-5555-4555-8555-555555555555",
      deduplicationKey: "same-meeting",
    })).rejects.toThrow("400");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("schedules a Recall bot for a Calendar V2 event", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    vi.stubEnv(
      "NEXT_PUBLIC_APP_URL",
      "https://meeting-note-dev.inevitable.tech",
    );
    vi.stubEnv(
      "RECALL_REALTIME_WEBHOOK_URL",
      "https://tape.example.com/api/recall/realtime/webhook",
    );
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "55555555-5555-4555-8555-555555555555",
          bots: [
            {
              bot_id: "bot_123",
              deduplication_key: "shared_event_123@example.com",
              meeting_url: "https://meet.google.com/abc-defg-hij",
              start_time: "2026-06-30T12:00:00.000Z",
            },
          ],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { scheduleRecallCalendarEventBot } = await import(
      "@/lib/vendors/recall"
    );

    await expect(
      scheduleRecallCalendarEventBot({
        calendarEventId: "55555555-5555-4555-8555-555555555555",
        deduplicationKey: "shared_event_123@example.com",
        botName: "IOSG Old Friend",
        joinAt: "2026-06-30T11:30:00.000Z",
        metadata: {
          calendarEventId: "33333333-3333-4333-8333-333333333333",
          meetingId: "11111111-1111-4111-8111-111111111111",
        },
      }),
    ).resolves.toEqual({
      id: "55555555-5555-4555-8555-555555555555",
      bots: [
        {
          bot_id: "bot_123",
          deduplication_key: "shared_event_123@example.com",
          meeting_url: "https://meet.google.com/abc-defg-hij",
          start_time: "2026-06-30T12:00:00.000Z",
        },
      ],
    });

    const [, init] = fetchMock.mock.calls[0];
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://us-east-1.recall.ai/api/v2/calendar-events/55555555-5555-4555-8555-555555555555/bot/",
    );
    expect(init).toMatchObject({
      method: "POST",
      headers: {
        Authorization: "Token recall-key",
        "Content-Type": "application/json",
        Accept: "application/json",
      },
    });
    expect(JSON.parse(String(init.body))).toEqual({
      deduplication_key: "shared_event_123@example.com",
      bot_config: {
        bot_name: "IOSG Old Friend",
        join_at: "2026-06-30T11:30:00.000Z",
        automatic_leave: {
          waiting_room_timeout: 3600,
        },
        automatic_video_output: {
          in_call_not_recording: {
            kind: "jpeg",
            b64_data: expect.any(String),
          },
          in_call_recording: {
            kind: "jpeg",
            b64_data: expect.any(String),
          },
        },
        recording_config: {
          retention: { type: "timed", hours: 168 },
          video_mixed_participant_video_when_screenshare: "hide",
          realtime_endpoints: [
            {
              type: "webhook",
              url: "https://tape.example.com/api/recall/realtime/webhook",
              events: [
                "participant_events.chat_message",
                "participant_events.speech_on",
                "participant_events.speech_off",
              ],
            },
          ],
        },
        metadata: {
          calendarEventId: "33333333-3333-4333-8333-333333333333",
          meetingId: "11111111-1111-4111-8111-111111111111",
        },
      },
    });
  });

  it("treats a missing Calendar V2 event bot as already deleted", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("", {
        status: 404,
        statusText: "Not Found",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { deleteRecallCalendarEventBot } = await import(
      "@/lib/vendors/recall"
    );

    await expect(
      deleteRecallCalendarEventBot({
        calendarEventId: "55555555-5555-4555-8555-555555555555",
      }),
    ).resolves.toEqual({});
  });
});
