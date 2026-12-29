import { createHmac, randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { expect, it, vi } from "vitest";

const database = process.env.TAPE_SHARING_TEST_DATABASE;
let client: Client;
const { send, list, schedule } = vi.hoisted(() => ({ send: vi.fn(), list: vi.fn(), schedule: vi.fn() }));
vi.mock("@/db/client", () => ({ get db() { return drizzle(client); } }));
vi.mock("@/inngest/client", async original => {
  const { inngest } = await original<typeof import("@/inngest/client")>();
  return { inngest: { send, createFunction: inngest.createFunction.bind(inngest) } };
});
vi.mock("@/lib/vendors/recall", () => ({
  listRecallCalendarEvents: list, scheduleRecallCalendarEventBot: schedule,
}));
vi.mock("@/lib/google-calendar-oauth", () => ({}));
vi.mock("@/lib/recall-meetings", () => ({ applyRecallMeetingEvent: vi.fn() }));
vi.mock("@/lib/meeting-share-rules", () => ({ applyMeetingShareRules: vi.fn() }));
vi.mock("@/lib/meeting-participant-access", () => ({ syncMeetingParticipantAccess: vi.fn() }));

it.skipIf(!database)("replays a signed calendar receipt without rewinding the cursor or scheduling another bot", async () => {
  const url = new URL(database!);
  if (url.hostname !== "127.0.0.1" || !["/meeting_note", "/tape_activation_test"].includes(url.pathname)) {
    throw new Error("Use a disposable local meeting_note database");
  }
  client = new Client({ connectionString: database });
  await client.connect();
  try {
    await client.query("begin");
    const teamId = randomUUID(), userId = randomUUID(), calendarId = randomUUID();
    await client.query("insert into teams (id,name) values ($1,'Calendar test')", [teamId]);
    await client.query("insert into users (id,auth_user_id,email) values ($1,$2,$3)", [userId, userId, `${userId}@test.invalid`]);
    await client.query("insert into team_memberships (team_id,user_id,role) values ($1,$2,'member')", [teamId, userId]);
    await client.query(`insert into calendar_connections
      (team_id,user_id,external_calendar_id,auto_join_enabled,recall_calendar_id)
      values ($1,$2,'primary',true,$3)`, [teamId, userId, calendarId]);

    const { POST } = await import("@/app/api/recall/webhook/route");
    const { POST: calendarPost } = await import("@/app/api/recall/calendar/webhook/route");
    const { processRecallCalendarDelivery } = await import("@/inngest/recall-calendar-webhook");
    const worker = processRecallCalendarDelivery as unknown as {
      fn: (input: { event: { data: unknown }; attempt: number }) => Promise<unknown>;
    };
    const run = (index: number, attempt = 0) => worker.fn({ event: send.mock.calls[index][0], attempt });
    const state = async () => (await client.query(`select recall_calendar_last_synced_at as cursor,
      (select count(*)::int from vendor_webhook_events where payload #>> '{data,calendar_id}'=$1 and processed_at is not null) as done,
      (select count(*)::int from meetings where team_id=$2 and recall_bot_id='calendar-bot') as scheduled
      from calendar_connections where recall_calendar_id=$1`, [calendarId, teamId])).rows[0];

    const key = Buffer.from(randomUUID());
    vi.stubEnv("RECALL_WEBHOOK_SECRET", `whsec_${key.toString("base64")}`);
    const post = (id: string, change: Date, route = POST) => {
      const timestamp = Math.floor(Date.now() / 1000);
      const body = JSON.stringify({ event: "calendar.sync_events", data: { calendar_id: calendarId, last_updated_ts: change.toISOString() } });
      const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
      return route(new Request("https://test.invalid/api/recall/webhook", {
        method: "POST", body,
        headers: { "svix-id": id, "svix-timestamp": String(timestamp), "svix-signature": `v1,${signature}` },
      }));
    };

    const message = randomUUID(), latest = new Date();
    const unchanged = { cursor: null, done: 0, scheduled: 0 };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    send.mockRejectedValueOnce(new Error("queue unavailable")).mockResolvedValue({ ids: ["accepted"] });
    expect((await post(message, latest)).status).toBe(500);
    const simultaneous = await Promise.all([post(message, latest), post(message, latest, calendarPost)]);
    expect(simultaneous.map(response => response.status).sort()).toEqual([200, 503]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].data).toEqual(send.mock.calls[0][0].data);
    expect(list).not.toHaveBeenCalled();
    expect(await state()).toEqual(unchanged);

    list.mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(run(1)).rejects.toThrow("provider unavailable");
    expect(await state()).toEqual(unchanged);
    const appointment = {
      id: randomUUID(), start_time: new Date(Date.now() + 86_400_000).toISOString(),
      meeting_url: "https://meet.google.com/abc-defg-hij", raw: { summary: "Delivery test" },
    };
    list.mockResolvedValue([appointment]);
    schedule.mockImplementation(({ deduplicationKey }) => ({
      bots: [{ bot_id: "calendar-bot", deduplication_key: deduplicationKey }],
    }));
    await run(1, 1);
    expect(await state()).toEqual({ cursor: latest, done: 1, scheduled: 1 });
    await expect(run(0)).resolves.toMatchObject({ action: "skipped" });
    expect((await post(message, latest)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledTimes(2);

    expect((await post(randomUUID(), new Date(latest.getTime() - 60_000))).status).toBe(200);
    await run(2);
    expect(await state()).toEqual({ cursor: latest, done: 2, scheduled: 1 });
    expect(schedule).toHaveBeenCalledOnce();

    // A legacy inline handler died with an active claim.
    const legacy = randomUUID();
    const { rows: [stored] } = await client.query(`insert into vendor_webhook_events
      (provider,event_type,idempotency_key,payload,processing_started_at)
      select provider,event_type,$2,payload,now() - interval '11 minutes'
      from vendor_webhook_events where idempotency_key=$1 returning id`, [message, legacy]);
    expect((await post(legacy, latest)).status).toBe(200);
    expect(send.mock.calls[3][0].data.deliveryId).toBe(stored.id);
    await run(3);
    expect(await state()).toEqual({ cursor: latest, done: 3, scheduled: 1 });
    expect((await post(legacy, latest)).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(4);

    const replacement = randomUUID();
    expect((await post(randomUUID(), new Date(latest.getTime() + 60_000))).status).toBe(200);
    list.mockImplementationOnce(async () => {
      await client.query(`update calendar_connections set recall_calendar_id=$2, recall_calendar_last_synced_at=null
        where recall_calendar_id=$1`, [calendarId, replacement]);
      return [{ ...appointment, id: randomUUID(), start_time: new Date(Date.now() + 172_800_000).toISOString() }];
    });
    await expect(run(4)).resolves.toMatchObject({ action: "skipped", reason: "calendar_replaced" });
    expect(schedule).toHaveBeenCalledOnce();
    const { rows } = await client.query("select recall_calendar_last_synced_at from calendar_connections where recall_calendar_id=$1", [replacement]);
    expect(rows[0].recall_calendar_last_synced_at).toBeNull();
  } finally {
    await client.query("rollback");
    await client.end();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});
