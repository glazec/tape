import workflow from "../formal/workflow.json";
import { assetSource } from "@/db/schema";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import type { SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const database = process.env.TAPE_SHARING_TEST_DATABASE;
let client: Client;
const { beforeWrite, removeBot, removeMedia, send } = vi.hoisted(() => ({
  beforeWrite: vi.fn(), removeBot: vi.fn(), removeMedia: vi.fn(), send: vi.fn(),
}));
const session = vi.hoisted(() => ({ getCurrentUser: vi.fn(), getOrCreateWorkspaceForSessionUser: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getCurrentUser: session.getCurrentUser }));
vi.mock("@/lib/workspace", async original => ({
  ...await original<typeof import("@/lib/workspace")>(),
  getOrCreateWorkspaceForSessionUser: session.getOrCreateWorkspaceForSessionUser,
}));
vi.mock("@/lib/database-env", () => ({ databaseEnv: { DATABASE_URL: database } }));
vi.mock("@neondatabase/serverless", () => ({ neon: () => ({}) }));
vi.mock("drizzle-orm/neon-http", () => ({
  drizzle: () => ({ execute: (statement: SQL) => drizzle(client).execute(statement) }),
}));
vi.mock("@/db/client", async importOriginal => ({
  ...await importOriginal<typeof import("@/db/client")>(),
  get db() { return drizzle(client); },
  databaseSql: { transaction: async (build: (tx: unknown) => {sql: string; params: unknown[]}[]) => {
    const connection: Client = await beforeWrite() ?? client;
    // Neon binds each interpolation as one parameter, including UUID arrays.
    const tx = Object.assign((parts: TemplateStringsArray, ...params: unknown[]) => ({
      sql: parts.reduce((text, part, index) => text + (index ? `$${index}` : "") + part, ""),
      params,
    }), { query: (sql: string, params: unknown[]) => ({ sql, params }) });
    const results = [];
    for (const query of build(tx)) results.push((await connection.query(query.sql, query.params)).rows);
    return results;
  } },
}));
vi.mock("@/lib/vendors/twenty", () => ({ getTwentyCrmCompanyDomains: async () => [] }));
vi.mock("@/lib/provider-usage", () => ({ recordElevenLabsTranscriptUsage: vi.fn() }));
const { retrieveRecording, storage } = vi.hoisted(() => ({ retrieveRecording: vi.fn(), storage: vi.fn() }));
vi.mock("@/lib/vendors/recall", () => ({
  deleteScheduledRecallBot: removeBot, retrieveRecallRecording: retrieveRecording,
}));
vi.mock("@/lib/r2", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/r2")>(),
  createR2Client: () => ({ send: storage, destroy: vi.fn() }),
}));
vi.mock("@/lib/meeting-media-cleanup", () => ({ deleteMeetingMediaObjects: removeMedia }));
vi.mock("@/lib/media-conversion", () => ({ convertVideoObjectToAudio: vi.fn() }));
const sendEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/vendors/resend", () => ({ sendResendEmail: sendEmail }));
vi.mock("@/lib/vendors/openrouter", () => ({ generateMeetingNotes: async () => "Meeting notes" }));
vi.mock("@/lib/provider-credit", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/provider-credit")>(),
  assertMeetingHasProviderCredit: vi.fn(),
}));
vi.mock("@/inngest/client", async importOriginal => {
  const { inngest } = await importOriginal<typeof import("@/inngest/client")>();
  return { inngest: { send, createFunction: inngest.createFunction.bind(inngest) } };
});
vi.mock("@/lib/team-configuration", () => ({ getMeetingTranslationLanguage: () => "en" }));
vi.mock("@/lib/active-transcript-text", () => ({ getActiveTranscriptText: () => "这是中文会议记录" }));

const teamId = randomUUID(), userId = randomUUID(), meetingId = randomUUID();
async function status() {
  return (await client.query("select status from meetings where id = $1", [meetingId])).rows[0]?.status;
}
async function translationStatus() {
  return (await client.query("select translation_status from meetings where id = $1", [meetingId])).rows[0].translation_status;
}
async function job(mode: string, state: string, hours: number) {
  const { rows } = await client.query(`insert into transcript_jobs (meeting_id, mode, status, created_at, updated_at)
    values ($1, $2, $3, now() - interval '1 hour' * $4, now() - interval '1 hour' * $4) returning id`,
  [meetingId, mode, state, hours]);
  return rows[0].id as string;
}

function invokeSubmission(handler: unknown, data: object, step: object, attempt = 4) {
  return (handler as { fn: (input: unknown) => Promise<unknown> }).fn({ event: { data }, step, attempt });
}

describe.skipIf(!database)("meeting lifecycle on migrated PostgreSQL", () => {
  beforeEach(async () => {
    const url = new URL(database!);
    if (url.hostname !== "127.0.0.1" || !["/meeting_note", "/tape_activation_test"].includes(url.pathname)) {
      throw new Error("Use a disposable local meeting_note database");
    }
    client = new Client({ connectionString: database });
    await client.connect();
    await client.query("begin");
    await client.query("insert into teams (id, name) values ($1, 'Lifecycle test')", [teamId]);
    await client.query("insert into users (id, auth_user_id, email) values ($1::uuid, $1::uuid::text, $2)", [userId, `${userId}@test.invalid`]);
    await client.query("insert into team_memberships (team_id, user_id, role) values ($1,$2,'member')", [teamId, userId]);
    await client.query(`insert into meetings (id,team_id,owner_user_id,title,platform,status)
      values ($1,$2,$3,'Test','upload','processing')`, [meetingId, teamId, userId]);
  });
  afterEach(async () => {
    await client.query("rollback");
    await client.end();
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("resumes queued research with one key and never reopens a dispatched or manual task", async () => {
    const { queueResearch, recordResearchThread } = await import("@/db/client");
    const key = randomUUID();
    const enqueue = () => queueResearch(meetingId, "source", "question", key);
    expect(await enqueue()).toBe(true);
    expect(await enqueue()).toBe(true);
    await recordResearchThread(key, "first");
    await recordResearchThread(key, "duplicate");
    expect(await enqueue()).toBe(false);
    const manual = () => queueResearch(meetingId, "source", "other", key + "-manual", true);
    expect(await manual()).toBe(true);
    expect(await manual()).toBe(false);
    const { rows } = await client.query(`select thread_id, email_result from app_private.meeting_research
      where meeting_id=$1 order by thread_id nulls last`, [meetingId]);
    expect(rows).toEqual([{ thread_id: "first", email_result: null }, { thread_id: null, email_result: "manual" }]);
  });

  it("serializes manual and scheduled joins for one room", async () => {
    const { withMeetingBotRoomLock } = await import("@/lib/meeting-bot-room");
    const locks = new Set<string>();
    const join = (meetingUrl: string) => withMeetingBotRoomLock({ teamId, meetingUrl }, async connection => {
      const { rows } = await connection.query(`select classid, objid from pg_locks
        where pid = pg_backend_pid() and locktype = 'advisory' and mode = 'ExclusiveLock' and granted`);
      expect(rows).toHaveLength(1);
      locks.add(JSON.stringify(rows[0]));
    });
    await Promise.all([join("https://meet.google.com/abc-defg-hij"), join("https://meet.google.com/abc-defg-hij?authuser=1")]);
    expect(locks.size).toBe(workflow.sameRoom);
  });

  async function addCalendarEvent(startsAt: Date) {
    const [{ id }] = (await client.query(`insert into calendar_connections (team_id,user_id,external_calendar_id)
      values ($1,$2,'primary') returning id`, [teamId, userId])).rows;
    await client.query(`insert into calendar_events (id,team_id,connection_id,external_event_id,title,starts_at)
      values ($1,$2,$3,'event','Original',$4)`, [meetingId, teamId, id, startsAt]);
    return id;
  }

  it.each(["attempt", "attempt with pending bot", "transcript", "recording"] as const)(
    "retains a calendar meeting when a local %s precedes the last guest decline",
    async (source) => {
      const { autoJoinCalendarEvent } = await import("@/lib/calendar-auto-join");
      const startsAt = new Date();
      const id = await addCalendarEvent(startsAt);
      const original = source.startsWith("attempt") ? "scheduled" : "failed";
      const pendingBot = source === "attempt with pending bot" ? "pending" : null;
      await client.query("update meetings set status = $2, calendar_event_id = $1, recall_bot_id = $3 where id = $1",
        [meetingId, original, pendingBot]);
      if (original === "scheduled") {
        await client.query(`insert into local_recording_attempts
          (meeting_id,user_id,device_id_hash,fallback_intent_id_hash,attempt_state,claimed_at,expires_at,notification_state)
          values ($1,$2,'device','intent','started',now(),now()+interval '1 hour','manual')`, [meetingId, userId]);
      } else if (source === "transcript") {
        await job("replace", "failed", 1);
      } else {
        await client.query("insert into recordings (meeting_id,source) values ($1,'upload')", [meetingId]);
      }
      await autoJoinCalendarEvent({
        connection: { id, teamId, userId, autoJoinEnabled: true, workspaceDomain: "test.invalid" },
        event: {
          externalEventId: "event", title: "Updated invitation", startsAt,
          attendees: [{ email: "guest@outside.test", responseStatus: "declined" }],
        },
      });
      expect(await status()).toBe(original);
      if (pendingBot) expect(removeBot).toHaveBeenCalledExactlyOnceWith({ botId: pendingBot });
    },
  );

  it.each(["scheduled", "failed"] as const)("ignores stale cancellation of a %s meeting after capture starts", async (previous) => {
    const { cancelScheduledMeetingBotFromCalendar } = await import("@/lib/calendar-bot-scheduling");
    await cancelScheduledMeetingBotFromCalendar({
      meeting: {
        id: meetingId, ownerUserId: userId, status: previous, title: "Test", titleSource: "calendar",
        recallBotId: null, recallRecordingId: null, startedAt: null, endedAt: null, meetingUrl: null, platform: "upload",
      },
      startsAt: new Date(), endsAt: null, meetingUrl: null, title: "New title", nextStatus: "cancelled",
    });
    expect(await status()).toBe("processing");
  });

  it.each(["calendar", "manual"])("keeps recording timing during a stale rename of a %s link", async (source) => {
    const { syncExistingCalendarMeeting, syncManualLinkCalendarMeeting } = await import("@/lib/calendar-meeting-sync");
    const meetingUrl = "https://zoom.us/j/2345678901";
    const startsAt = new Date("2026-07-01T20:00:00Z");
    await addCalendarEvent(startsAt);
    const actualStart = new Date(startsAt.getTime() + 180_000);
    const actualEnd = new Date(startsAt.getTime() + 300_000);
    await client.query(`update meetings set calendar_event_id = $1, recall_bot_id = 'bot', recall_recording_id = 'saved',
      started_at = $2, ended_at = $3 where id = $1`, [meetingId, actualStart, actualEnd]);
    const meeting = {
      id: meetingId, ownerUserId: userId, status: "scheduled", title: "Test", titleSource: "calendar",
      recallBotId: "bot", recallRecordingId: null, startedAt: startsAt, endedAt: null,
      meetingUrl, platform: "zoom", calendarEventId: meetingId, meetingUrlSource: source,
    } as const;
    const change = { startsAt, endsAt: null, title: "Renamed" };
    const result = source === "manual"
      ? await syncManualLinkCalendarMeeting({ ...change, calendarEventId: meetingId, existingMeeting: meeting })
      : await syncExistingCalendarMeeting({
          ...change, meeting, teamId, meetingUrl, platform: "zoom", calendarEvent: { id: meetingId },
          event: { externalEventId: "event", title: "Renamed", startsAt, meetingUrl },
        });
    const { rows } = await client.query("select recall_recording_id, started_at, ended_at from meetings where id = $1", [meetingId]);
    expect(rows[0]).toEqual({ recall_recording_id: "saved", started_at: actualStart, ended_at: actualEnd });
    expect(result.action).toBe("skipped");
  });

  it("reports only the requested meeting's latest transcript job when polling", async () => {
    const { getMeetingRefreshStatus } = await import("@/lib/meeting-queries");
    const workspace = { teamId, userId, domain: "test.invalid" };
    const otherId = randomUUID();
    await client.query(`insert into meetings (id,team_id,owner_user_id,title,platform)
      values ($1,$2,$3,'Other','upload')`, [otherId, teamId, userId]);
    await job("replace", "completed", 2);
    await job("replace", "running", 1);
    await client.query("set local role tape_authenticated");
    await client.query("select set_config('request.jwt.claims',$1,true)", [
      JSON.stringify({ sub: userId, email: `${userId}@test.invalid` }),
    ]);
    expect((await getMeetingRefreshStatus(workspace, otherId))?.transcriptJobStatus).toBeNull();
    expect((await getMeetingRefreshStatus(workspace, meetingId))?.transcriptJobStatus).toBe("running");
  });

  it.each(["recipient", "policy", "deleted seed", "pending invite"])(
    "revokes an external reader without directory access (%s)", async removal => {
      const { createMeetingSharePolicy, deleteOwnedMeetingWithShares, revokeMeetingRecipientAccess, revokeMeetingSharePolicy } =
        await import("@/lib/meeting-share-service");
      const { grantPendingMeetingShares } = await import("@/lib/workspace");
      const reader = randomUUID(), email = `${reader}@external.test`, seed = randomUUID();
      await client.query("insert into users (id,auth_user_id,email) values ($1::uuid,$1::uuid::text,$2)", [reader, email]);
      await client.query(`insert into meetings (id,team_id,owner_user_id,title,platform)
        values ($1,$2,$3,'Seed','upload')`, [seed, teamId, userId]);
      const asUser = async (id: string) => {
        await client.query("set local role tape_authenticated");
        await client.query("select set_config('request.jwt.claims',$1,true)", [
          JSON.stringify({ sub: id, email: id === reader ? email : `${userId}@test.invalid` }),
        ]);
      };
      const completed = await job("replace", "completed", 1);
      await client.query("insert into transcript_segments(meeting_id,job_id,text,start_ms) values ($1,$2,'private',0)", [meetingId, completed]);
      await client.query(`insert into media_assets(meeting_id,source,type,bucket,object_key,mime_type)
        values ($1,'upload','audio','r2','private.wav','audio/wav')`, [meetingId]);
      const canRead = async () => {
        const { rows: [access] } = await client.query(`select
          exists(select from meetings where id=$1) as meeting,
          exists(select from transcript_segments where meeting_id=$1) as transcript,
          exists(select from media_assets where meeting_id=$1) as media`, [meetingId]);
        expect(access.transcript).toBe(access.meeting);
        expect(access.media).toBe(access.meeting);
        return access.meeting;
      };
      const share = (related: boolean) => createMeetingSharePolicy({
        createdByUserId: userId, matchKeys: [], meetingIds: related ? [seed, meetingId] : [meetingId],
        ownerUserId: userId, recipientEmail: email, scope: related ? "related" : "single",
        seedMeetingId: related ? seed : meetingId, teamId,
      });
      await asUser(userId);
      expect((await client.query("select id from users where id=$1", [reader])).rowCount).toBe(0);
      const policy = await share(removal === "deleted seed");
      expect(policy).toMatchObject({ pending: true, shared: true });
      await asUser(reader);
      expect(await canRead()).toBe(false);
      if (removal !== "pending invite") {
        await grantPendingMeetingShares(reader, email);
        expect(await canRead()).toBe(true);
      }
      await asUser(userId);
      if (removal === "deleted seed") {
        expect(await deleteOwnedMeetingWithShares({ teamId, userId }, seed)).toBe(true);
      } else if (removal === "policy") {
        const related = await share(true);
        await revokeMeetingSharePolicy(policy.id);
        await asUser(reader);
        expect(await canRead()).toBe(workflow.alternate);
        await asUser(userId);
        await revokeMeetingSharePolicy(related.id);
      } else {
        await revokeMeetingRecipientAccess({ createdByUserId: userId, meetingId, recipientEmail: email });
      }
      await asUser(reader);
      await grantPendingMeetingShares(reader, email);
      expect(await canRead()).toBe(workflow.revoked);
      session.getCurrentUser.mockResolvedValue({ id: reader, email });
      session.getOrCreateWorkspaceForSessionUser.mockResolvedValue({ teamId, userId: reader, domain: "external.test" });
      const routes = [
        await import("@/app/api/meetings/[meetingId]/status/route"),
        await import("@/app/api/meetings/[meetingId]/export/route"),
        await import("@/app/api/meetings/[meetingId]/audio/route"),
      ];
      const context = { params: Promise.resolve({ meetingId }) };
      for (const route of routes) {
        expect((await route.GET(new Request("https://test.invalid/?download=1"), context)).status).toBe(404);
      }
      await client.query("set local role tape_mcp");
      expect(await canRead()).toBe(false);
      await asUser(userId);
      expect(await canRead()).toBe(true);
      expect((await client.query("select id from users where id=$1", [reader])).rowCount).toBe(0);
      expect(await share(false)).toMatchObject({ shared: true });
      await asUser(reader);
      await grantPendingMeetingShares(reader, email);
      expect(await canRead()).toBe(true);
      expect((await routes[0].GET(new Request("https://test.invalid/"), context)).status).toBe(200);
    },
  );

  async function insertLegacyShare(kind: string) {
    const reader = randomUUID(), email = `${reader}@test.invalid`, policyId = randomUUID();
    // Legacy grants and invitations share an id with their mirrored policy.
    if (kind === "grant") {
      await client.query("insert into users (id,auth_user_id,email) values ($1::uuid,$1::uuid::text,$2)", [reader, email]);
      await client.query("insert into team_memberships (team_id,user_id,role) values ($1,$2,'member')", [teamId, reader]);
      await client.query("insert into meeting_access (id,meeting_id,user_id,role) values ($1,$2,$3,'attendee')", [policyId, meetingId, reader]);
    } else {
      await client.query("insert into meeting_share_invites (id,meeting_id,email,created_by_user_id) values ($1,$2,$3,$4)", [policyId, meetingId, email, userId]);
    }
    return { reader, email, policyId };
  }

  it.each([
    ["grant", "recipient"],
    ["grant", "policy"],
    ["grant", "meeting deletion"],
    ["invite", "recipient"],
    ["invite", "policy"],
  ])("revokes a legacy manual %s by %s", async (kind, removal) => {
    const { deleteOwnedMeetingWithShares, revokeMeetingRecipientAccess, revokeMeetingSharePolicy } =
      await import("@/lib/meeting-share-service");
    const { email, policyId } = await insertLegacyShare(kind);
    const readState = async () => (await client.query(`
      select policy.revoked_at is null as policy_active, policy.seed_meeting_id as seed,
        (select revoked_at is null from meeting_access where id=$1) as grant_active,
        (select revoked_at is null from meeting_share_invites where id=$1) as invite_active,
        (select revoked_at is null from meeting_access_sources where meeting_id=$2 and source_id=$1::uuid::text) as source_active
      from meeting_share_policies as policy where id=$1
    `, [policyId, meetingId])).rows[0];
    const state = (active: boolean) => ({
      policy_active: active, seed: meetingId, source_active: active,
      grant_active: kind === "grant" ? active : null,
      invite_active: kind === "invite" ? active : null,
    });
    expect(await readState()).toEqual(state(true));
    await client.query("set local role tape_authenticated");
    await client.query("select set_config('request.jwt.claims',$1,true)", [
      JSON.stringify({ sub: userId, email: `${userId}@test.invalid` }),
    ]);
    if (removal === "meeting deletion") {
      expect(await deleteOwnedMeetingWithShares({ teamId, userId }, meetingId)).toBe(true);
    } else if (removal === "policy") {
      await revokeMeetingSharePolicy(policyId);
    } else {
      await revokeMeetingRecipientAccess({ createdByUserId: userId, meetingId, recipientEmail: email });
    }
    await client.query("reset role");
    expect(await readState()).toEqual(removal === "meeting deletion"
      ? { policy_active: false, seed: null, source_active: null, grant_active: null, invite_active: null }
      : state(false));
  });

  it("limits legacy attendee policy changes to revocation by a manager", async () => {
    const { reader, policyId } = await insertLegacyShare("grant");
    await client.query("set local role tape_authenticated");
    const asUser = (id: string) => client.query("select set_config('request.jwt.claims',$1,true)", [
      JSON.stringify({ sub: id, email: `${id}@test.invalid` }),
    ]);
    await asUser(reader);
    const revoke = () => client.query("update meeting_share_policies set revoked_at=now() where id=$1", [policyId]);
    expect((await revoke()).rowCount).toBe(0);
    await asUser(userId);
    await client.query("savepoint before_change");
    await expect(client.query(`update meeting_share_policies set recipient_email='other@test.invalid',
      revoked_at=now() where id=$1`, [policyId])).rejects.toMatchObject({ code: "42501" });
    await client.query("rollback to savepoint before_change");
    expect((await revoke()).rowCount).toBe(1);
    await expect(client.query("update meeting_share_policies set revoked_at=null where id=$1", [policyId]))
      .rejects.toMatchObject({ code: "42501" });
  });

  it.each(["participant", "related policy"])(
    "does not restore a revoked grant when overlapping sync commits last (%s)", async source => {
      const { grantMeetingAccessByEmail } = await import("@/lib/meeting-access-grants");
      const { applyMeetingShareRules } = await import("@/lib/meeting-share-rules");
      const { createMeetingSharePolicy, revokeMeetingRecipientAccess, revokeMeetingSharePolicy } =
        await import("@/lib/meeting-share-service");
      const reader = randomUUID(), email = `${reader}@test.invalid`;
      await client.query("insert into users(id,auth_user_id,email) values($1::uuid,$1::uuid::text,$2)", [reader, email]);
      await client.query("insert into team_memberships(team_id,user_id,role) values ($1,$2,'member')", [teamId, reader]);
      const grant = () => grantMeetingAccessByEmail({
        createdByUserId: userId, email, meetingId, role: "attendee", source: "participant", sourceId: "calendar",
      });
      if (source === "participant") await grant();
      await client.query("set local role tape_authenticated");
      await client.query("select set_config('request.jwt.claims',$1,true)", [
        JSON.stringify({ sub: userId, email: `${userId}@test.invalid` }),
      ]);
      const policy = await createMeetingSharePolicy({
        createdByUserId: userId, matchKeys: ["participant:email:partner@outside.test"], meetingIds: [meetingId],
        ownerUserId: userId, recipientEmail: email, scope: "related", seedMeetingId: meetingId, teamId,
      });
      expect(policy.shared).toBe(true);
      const sync = new Client({ connectionString: database });
      await sync.connect();
      const { rows: [session] } = await sync.query("select pg_backend_pid() as pid");
      // A second real connection must be able to see the original grant.
      await client.query("commit");
      try {
        await client.query("begin");
        if (source === "participant") {
          await revokeMeetingRecipientAccess({ createdByUserId: userId, meetingId, recipientEmail: email });
        } else {
          await revokeMeetingSharePolicy(policy.id);
        }
        await sync.query("begin; set local statement_timeout='4s'");
        beforeWrite.mockResolvedValueOnce(sync);
        const syncing = source === "participant" ? grant() : applyMeetingShareRules({
          attendeeEmails: ["partner@outside.test"], meetingId, ownerUserId: userId,
          teamId, title: "Weekly", workspaceDomain: "test.invalid",
        });
        await expect.poll(async () => (await client.query(
          "select pg_backend_pid() = any(pg_blocking_pids($1)) as waiting", [session.pid],
        )).rows[0].waiting).toBe(true);
        await client.query("commit");
        await syncing;
        await sync.query("commit");
        for (const table of ["meeting_access", "meeting_access_sources", "meeting_share_invites"]) {
          expect((await client.query(`select 1 from ${table} where meeting_id=$1 and revoked_at is null`, [meetingId])).rowCount).toBe(0);
        }
      } finally {
        await client.query("rollback");
        await sync.end();
        await client.query("delete from teams where id=$1", [teamId]);
        await client.query("delete from users where id in ($1,$2)", [userId, reader]);
        await client.query("begin");
      }
    },
  );

  it.each(["finished", "interrupted", "in flight"])(
    "recovers private files after deletion during an archive transfer (%s)", async outcome => {
      const { Readable } = await import("node:stream");
      const { archiveRecording, pendingRecordingArchives } = await import("@/lib/archive-recall");
      const { deleteOwnedMeetingWithShares } = await import("@/lib/meeting-share-service");
      const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
      for (const name of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"]) {
        vi.stubEnv(name, "fixture");
      }
      const id = randomUUID();
      await client.query("update meetings set recall_recording_id=$2 where id=$1", [meetingId, id]);
      retrieveRecording.mockResolvedValue({
        id, status: { code: "done" }, started_at: new Date().toISOString(),
        media_shortcuts: {
          video_mixed: { data: { download_url: "https://cdn.recall.ai/video" } },
          participant_events: { data: { participant_events_download_url: "https://cdn.recall.ai/events" } },
        },
      });
      vi.stubGlobal("fetch", async () => new Response("abc"));
      storage.mockImplementation(async ({ input }) => {
        if (input.Body) {
          await input.Body.toArray();
          return {};
        }
        if (input.Key.endsWith("/video_mixed")) {
          expect((await client.query("select id from media_assets where meeting_id=$1", [meetingId])).rowCount).toBe(0);
          expect(await deleteOwnedMeetingWithShares({ teamId, userId }, meetingId)).toBe(true);
          if (outcome !== "in flight") await deliverMeetingTasks({ meetingId });
          if (outcome === "interrupted") throw new Error("worker stopped");
        }
        return { ContentLength: 3, Body: Readable.from(["abc"]) };
      });
      if (outcome === "interrupted") await expect(archiveRecording(id)).rejects.toThrow("worker stopped");
      else await expect(archiveRecording(id)).resolves.toBe(0);
      await pendingRecordingArchives();
      expect(await deliverMeetingTasks({ meetingId })).toEqual({ claimed: 1, deferred: 0 });
      expect(removeMedia).toHaveBeenLastCalledWith(meetingId, expect.arrayContaining([
        { bucket: "fixture", objectKey: `recall/${id}/video_mixed` },
        { bucket: "fixture", objectKey: `recall/${id}/participant_events` },
      ]));
      await pendingRecordingArchives();
      expect((await deliverMeetingTasks({ meetingId })).claimed).toBe(0);
      storage.mockClear();
      expect(await archiveRecording(id)).toBe(0);
      expect(storage).not.toHaveBeenCalled();
    },
  );

  it("retires the bot and retries just failed media after an owner deletes the occurrence", async () => {
    const { deleteOwnedMeetingWithShares } = await import("@/lib/meeting-share-service");
    const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
    const eventId = randomUUID();
    await client.query(`with c as (
      insert into calendar_connections (team_id,user_id,external_calendar_id) values ($1,$2,'primary') returning id
    ) insert into calendar_events (id,team_id,connection_id,external_event_id,title,team_meeting_key,starts_at)
      select $3,$1,id,'external','Invite','key',now() from c`, [teamId,userId,eventId]);
    await client.query(`update meetings set status = 'scheduled', calendar_event_id = $2, recall_bot_id = 'bot'
      where id = $1`, [meetingId, eventId]);
    await client.query(`insert into media_assets (meeting_id,source,type,bucket,object_key,mime_type)
      values ($1,'upload','audio','r2','upload.wav','audio/wav')`, [meetingId]);
    await client.query(`insert into meeting_share_policies
      (team_id, owner_user_id, seed_meeting_id, created_by_user_id, recipient_email, scope)
      values ($1,$2,$3,$2,'guest@example.test','related')`, [teamId, userId, meetingId]);
    await client.query("set local role tape_authenticated");
    await client.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ app_context_trusted: true, app_team_id: teamId, app_user_id: userId }),
    ]);
    expect(await deleteOwnedMeetingWithShares({ teamId, userId: randomUUID() }, meetingId)).toBe(false);
    expect(await status()).toBe("scheduled");
    expect(await deleteOwnedMeetingWithShares({ teamId, userId }, meetingId)).toBe(true);
    await client.query("reset role");
    expect(await status()).toBeUndefined();
    const { rows: [policy] } = await client.query("select revoked_at from meeting_share_policies where team_id=$1", [teamId]);
    expect(policy.revoked_at).not.toBeNull();
    const removed = await client.query(`select
      app_private.calendar_occurrence_removed($1,$2,now(),'other') as event,
      app_private.calendar_occurrence_removed($1,gen_random_uuid(),now(),'key') as sibling,
      app_private.calendar_occurrence_removed($1,$2,now() + interval '7 days','key') as later`, [teamId, eventId]);
    expect(removed.rows[0]).toEqual({ event: true, sibling: true, later: false });
    await client.query("set local role tape_authenticated");
    const isRemoved = async () => (await client.query(
      "select app_private.calendar_occurrence_removed($1,$2,now(),'key') as removed", [teamId, eventId],
    )).rows[0].removed;
    expect(await isRemoved()).toBe(true);
    await client.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ app_context_trusted: true, app_team_id: randomUUID(), app_user_id: randomUUID() }),
    ]);
    expect(await isRemoved()).toBe(false);
    await client.query("reset role");
    expect(await isRemoved()).toBe(true);
    removeMedia.mockRejectedValueOnce(new Error("R2 offline"));
    expect(await deliverMeetingTasks({ meetingId })).toEqual({ claimed: 2, deferred: 1 });
    expect(removeBot).toHaveBeenCalledWith({ botId: "bot" });
    expect(removeMedia).toHaveBeenCalledWith(meetingId, [{ bucket: "r2", objectKey: "upload.wav" }]);
    expect((await deliverMeetingTasks({ meetingId })).claimed).toBe(0);
    await client.query("update app_private.meeting_outbox set due_at=now() where meeting_id=$1", [meetingId]);
    expect(await deliverMeetingTasks({ meetingId })).toEqual({ claimed: 1, deferred: 0 });
    expect(removeBot).toHaveBeenCalledTimes(1);
    expect(removeMedia).toHaveBeenCalledTimes(2);
  });

  it.each(["confirmed", "interrupted", "shared"])("coordinates direct cancellation with retries (%s)", async outcome => {
    const { claimDeletedMeetingBot } = await import("@/db/client");
    const { deleteOwnedMeetingWithShares } = await import("@/lib/meeting-share-service");
    const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
    const botId = randomUUID();
    await client.query("update meetings set status='scheduled', recall_bot_id=$1 where id=$2", [botId, meetingId]);
    if (outcome === "shared") {
      await client.query(`insert into meetings(team_id,owner_user_id,title,platform,status,recall_bot_id)
        values ($1,$2,'Copy','upload','scheduled',$3)`, [teamId,userId,botId]);
    }
    expect(await claimDeletedMeetingBot(meetingId)).toBeNull();
    expect(await deleteOwnedMeetingWithShares({ teamId,userId }, meetingId)).toBe(true);
    const task = await claimDeletedMeetingBot(meetingId);
    expect(task?.botId).toEqual(outcome === "shared" ? undefined : botId);
    expect(await claimDeletedMeetingBot(meetingId)).toBeNull();
    if (outcome === "confirmed") await task!.confirm();
    await deliverMeetingTasks({ meetingId });
    expect(removeBot).not.toHaveBeenCalled();
    await client.query("update app_private.meeting_outbox set due_at=now() where meeting_id=$1", [meetingId]);
    await deliverMeetingTasks({ meetingId });
    expect(removeBot).toHaveBeenCalledTimes(outcome === "interrupted" ? 1 : 0);
    expect((await client.query("select 1 from app_private.meeting_outbox where meeting_id=$1", [meetingId])).rowCount).toBe(0);
  });

  it("does not enqueue cleanup on creation rollback, or when the deletion itself rolls back", async () => {
    const { deleteOwnedMeetingWithShares } = await import("@/lib/meeting-share-service");
    const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
    await client.query("savepoint before_delete");
    expect(await deleteOwnedMeetingWithShares({ teamId, userId }, meetingId)).toBe(true);
    await client.query("rollback to savepoint before_delete");
    expect(await status()).toBe("processing");
    expect((await deliverMeetingTasks({ meetingId })).claimed).toBe(0);
    await client.query("delete from meetings where id=$1", [meetingId]);
    expect((await deliverMeetingTasks({ meetingId })).claimed).toBe(0);
  });

  it.each([false, true])("checks transcript ownership inside the write transaction (replaced: %s)", async replace => {
    const { applyElevenLabsTranscriptEvent } = await import("@/lib/elevenlabs-transcripts");
    const original = await job("replace", "running", 1);
    if (replace) {
      beforeWrite.mockImplementationOnce(async () => {
        const replacement = await job("replace", "completed", 0);
        await client.query(`insert into transcript_segments(meeting_id,job_id,text,start_ms)
          values ($1,$2,'Manual correction',0)`, [meetingId, replacement]);
        await client.query("update meetings set status='ready' where id=$1", [meetingId]);
      });
    }
    const event = {
      eventType: "speech_to_text_transcription", type: "speech_to_text_transcription",
      requestId: "completion", transcriptId: null, status: "completed",
      transcriptionText: "Original", transcriptionWords: [],
      metadata: { meetingId, transcriptJobId: original },
    } as const;
    const applied = await applyElevenLabsTranscriptEvent({ ...event, transcriptionWords: [] });
    expect(applied).toMatchObject(replace
      ? { action: "skip", reason: "superseded_transcript_job" }
      : { action: "complete", meetingFinalized: true });
    expect(await status()).toBe("ready");
    const segments = await client.query("select text from transcript_segments where meeting_id=$1", [meetingId]);
    expect(segments.rows).toEqual([{ text: replace ? "Manual correction" : "Original" }]);
    const queue = await client.query("select job_id from app_private.meeting_outbox where meeting_id=$1", [meetingId]);
    expect(queue.rows).toEqual(replace ? [] : [{ job_id: original }]);
  });

  it.each(["receipt", "timeout", "credit"])("keeps a completed transcript readable after a late submission %s", async outcome => {
    const { transcribeAudio } = await import("@/inngest/functions");
    const { applyElevenLabsTranscriptEvent } = await import("@/lib/elevenlabs-transcripts");
    const { exportTranscriptSection } = await import("@/lib/transcript-export");
    const { loadMeetingEmailSnapshot } = await import("@/lib/meeting-email-records");
    const { assertMeetingHasProviderCredit, ProviderCreditExhaustedError } = await import("@/lib/provider-credit");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://tape.test");
    const transcriptJobId = await job("replace", "queued", 1);
    const recordingId = randomUUID();
    await client.query("insert into recordings (id,meeting_id,source,duration_ms) values ($1,$2,'upload',15000)", [recordingId,meetingId]);
    await client.query("update transcript_jobs set recording_id=$1 where id=$2", [recordingId,transcriptJobId]);
    const data = { meetingId, transcriptJobId, recordingId, audioUrl: "https://media.test/file.mp3" };
    const complete = async () => {
      // The webhook can commit before the submission step resumes.
      await applyElevenLabsTranscriptEvent({
        eventType: "speech_to_text_transcription", type: "speech_to_text_transcription",
        requestId: "completion", transcriptId: null, status: "completed",
        transcriptionText: "Keep these words", transcriptionWords: [], metadata: data,
      });
    };
    if (outcome === "credit") {
      vi.mocked(assertMeetingHasProviderCredit).mockImplementationOnce(async () => {
        await complete();
        throw new ProviderCreditExhaustedError();
      });
    }
    const run = vi.fn(async () => {
      await complete();
      if (outcome === "timeout") throw new Error("Lost provider receipt");
      return { request_id: "submission", transcription_id: "late-result" };
    });
    const invoke = () => invokeSubmission(transcribeAudio, data, { run });
    if (outcome === "timeout") await expect(invoke()).rejects.toThrow("Lost provider receipt");
    else await invoke();
    expect(await status()).toBe("ready");
    expect((await client.query("select status, provider_job_id, error_message from transcript_jobs where id=$1", [transcriptJobId])).rows)
      .toEqual([{ status: "completed", provider_job_id: "completion", error_message: null }]);
    expect(await pendingResults()).toEqual([]);
    expect(await exportTranscriptSection({ teamId, userId, domain: "test.invalid" }, meetingId, "Test"))
      .toContain("Keep these words");
    expect(await loadMeetingEmailSnapshot(data)).toMatchObject({ action: "ready" });
    await invoke();
    expect(run).toHaveBeenCalledTimes(outcome === "credit" ? 0 : 1);
  });

  async function submitDirectTranscript(transcriptionId: string | null = "result") {
    const { transcribeAudio } = await import("@/inngest/functions");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://tape.test");
    vi.stubEnv("ELEVENLABS_API_KEY", "local-test");
    const transcriptJobId = await job("replace", "queued", 1);
    const recordingId = randomUUID();
    await client.query("insert into recordings (id,meeting_id,source,duration_ms) values ($1,$2,'upload',15000)", [recordingId, meetingId]);
    await client.query("update transcript_jobs set recording_id=$1 where id=$2", [recordingId, transcriptJobId]);
    const metadata = { meetingId, transcriptJobId, recordingId };
    await invokeSubmission(transcribeAudio, { ...metadata, audioUrl: "https://media.test/file.mp3" }, {
      run: async () => ({ request_id: "request", transcription_id: transcriptionId }),
    });
    return metadata;
  }

  const savedTranscript = {
    transcription_id: "result", text: "Recovered",
    words: [{ type: "word", text: "Recovered", speaker_id: "speaker_0", start: 1, end: 2 }],
  };
  const afterMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000);
  const pendingResults = async () => (await client.query(
    "select request_id,transcription_id from app_private.pending_transcript_results where meeting_id=$1", [meetingId],
  )).rows;

  it.each(["recovery", "callback"])("serializes simultaneous callback and recovery when %s writes first", async first => {
    const { recoverMissingTranscriptCallbacks } = await import("@/lib/transcript-result-recovery");
    const { applyElevenLabsTranscriptEvent } = await import("@/lib/elevenlabs-transcripts");
    const { normalizeElevenLabsWebhook } = await import("@/lib/vendors/elevenlabs");
    const { recordElevenLabsTranscriptUsage } = await import("@/lib/provider-usage");
    const metadata = await submitDirectTranscript();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(savedTranscript)));
    const callback = () => applyElevenLabsTranscriptEvent(normalizeElevenLabsWebhook({
      type: "speech_to_text_transcription",
      data: { request_id: "request", transcription: savedTranscript, webhook_metadata: metadata },
    }));
    const recover = () => recoverMissingTranscriptCallbacks(afterMinutes(20));
    const winner = new Client({ connectionString: database });
    const waiter = new Client({ connectionString: database });
    await Promise.all([winner.connect(), waiter.connect()]);
    await client.query("commit");
    try {
      await winner.query("begin; set local statement_timeout='4s'");
      await waiter.query("begin; set local statement_timeout='4s'");
      const { rows: [session] } = await waiter.query("select pg_backend_pid() as pid");
      // Both requests have validated the active job before the first write commits.
      beforeWrite.mockImplementationOnce(async () => {
        if (first === "callback") await callback();
        else await recover();
        return waiter;
      }).mockResolvedValueOnce(winner);
      const pending = first === "callback" ? recover() : callback();
      await expect.poll(async () => (await winner.query(
        "select pg_backend_pid() = any(pg_blocking_pids($1)) as waiting", [session.pid],
      )).rows[0].waiting, { timeout: 2500 }).toBe(true);
      await winner.query("commit");
      expect(await pending).toMatchObject(first === "callback"
        ? { recoveredTranscriptCount: 0, transcriptLookupErrorCount: 0 }
        : { action: "skip" });
      await waiter.query("commit");
      expect(await status()).toBe("ready");
      expect(await pendingResults()).toEqual([]);
      expect(recordElevenLabsTranscriptUsage).toHaveBeenCalledOnce();
      expect((await client.query("select text from transcript_segments where meeting_id=$1", [meetingId])).rows)
        .toEqual([{ text: "Recovered" }]);
      expect((await client.query("select 1 from app_private.meeting_outbox where meeting_id=$1 and kind='enrich_transcript'", [meetingId])).rowCount).toBe(1);
    } finally {
      await Promise.all([winner.end(), waiter.end()]);
      await client.query("delete from teams where id=$1", [teamId]);
      await client.query("delete from users where id=$1", [userId]);
      await client.query("begin");
    }
  });

  it("keeps receipt bindings private and skips a locked receipt without extending the timeout", async () => {
    const { recoverMissingTranscriptCallbacks } = await import("@/lib/transcript-result-recovery");
    const { reconcileStaleMeetingJobs } = await import("@/lib/stale-meeting-jobs");
    const { transcriptJobId } = await submitDirectTranscript();
    const roles = await client.query(`select role from unnest(array['tape_authenticated', 'tape_mcp']) role
      where has_table_privilege(role, 'app_private.pending_transcript_results', 'select,insert,update,delete')`);
    expect(roles.rows).toEqual([]);
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const peer = new Client({ connectionString: database });
    await peer.connect();
    await client.query("commit");
    try {
      await peer.query("begin");
      await peer.query("select 1 from app_private.pending_transcript_results where job_id=$1 for update", [transcriptJobId]);
      await client.query("begin; set local statement_timeout='2s'");
      expect(await recoverMissingTranscriptCallbacks(afterMinutes(20))).toMatchObject({ checkedTranscriptCount: 0 });
      await peer.query("commit");
      expect(await recoverMissingTranscriptCallbacks(afterMinutes(20))).toMatchObject({ transcriptLookupErrorCount: 1 });
      await recoverMissingTranscriptCallbacks(afterMinutes(21));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await status()).toBe("processing");
      await reconcileStaleMeetingJobs({ now: afterMinutes(361) });
      expect(await status()).toBe("failed");
      expect(await pendingResults()).toEqual([]);
      expect(send).not.toHaveBeenCalled();
    } finally {
      await peer.end();
      await client.query("rollback");
      await client.query("delete from teams where id=$1", [teamId]);
      await client.query("delete from users where id=$1", [userId]);
      await client.query("begin");
    }
  });

  it("recovers a missed callback once through the normal timeline, usage and delivery paths", async () => {
    const { functions } = await import("@/inngest/functions");
    const sweep = functions.find(handler => handler.id() === "reconcile-stale-meeting-jobs");
    const { recoverMissingTranscriptCallbacks } = await import("@/lib/transcript-result-recovery");
    const { applyElevenLabsTranscriptEvent } = await import("@/lib/elevenlabs-transcripts");
    const { normalizeElevenLabsWebhook } = await import("@/lib/vendors/elevenlabs");
    const { recordElevenLabsTranscriptUsage } = await import("@/lib/provider-usage");
    const usage = await vi.importActual<typeof import("@/lib/provider-usage")>("@/lib/provider-usage");
    vi.mocked(recordElevenLabsTranscriptUsage).mockImplementationOnce(usage.recordElevenLabsTranscriptUsage);
    const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
    const { exportTranscriptSection } = await import("@/lib/transcript-export");
    const metadata = await submitDirectTranscript();
    expect(await pendingResults()).toEqual([{ request_id: "request", transcription_id: "result" }]);
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json(savedTranscript));
    vi.stubGlobal("fetch", fetchMock);
    await recoverMissingTranscriptCallbacks();
    expect(fetchMock).not.toHaveBeenCalled();
    await client.query("update app_private.pending_transcript_results set next_check_at=now() where job_id=$1", [metadata.transcriptJobId]);
    expect(await invokeSubmission(sweep, {}, {})).toMatchObject({ checkedTranscriptCount: 1, recoveredTranscriptCount: 0 });
    await recoverMissingTranscriptCallbacks(afterMinutes(20));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await status()).toBe("processing");
    expect(send).not.toHaveBeenCalled();
    expect(await recoverMissingTranscriptCallbacks(afterMinutes(50))).toMatchObject({ recoveredTranscriptCount: 1 });
    expect(await status()).toBe("ready");
    expect(await pendingResults()).toEqual([]);
    expect(await exportTranscriptSection({ teamId, userId, domain: "test.invalid" }, meetingId, "Test"))
      .toContain("Recovered");
    const late = normalizeElevenLabsWebhook({ type: "speech_to_text_transcription",
      data: { request_id: "request", transcription: savedTranscript, webhook_metadata: metadata } });
    expect(await applyElevenLabsTranscriptEvent(late)).toMatchObject({ action: "skip" });
    const { markTranscriptJobFailedSafely } = await import("@/lib/transcript-job-failure");
    expect(await markTranscriptJobFailedSafely({ meetingId, transcriptJobId: metadata.transcriptJobId,
      errorMessage: "late failure" })).toEqual({ jobUpdated: workflow.lateFailure, meetingFinalized: false });
    expect(await status()).toBe("ready");
    await recoverMissingTranscriptCallbacks(afterMinutes(90));
    // PostgreSQL's now() stays fixed at the start of this rollback fixture.
    await client.query("update app_private.meeting_outbox set due_at=now() where meeting_id=$1", [meetingId]);
    await deliverMeetingTasks(metadata);
    await deliverMeetingTasks(metadata);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [job] = (await client.query("select billing_keyterms_used from transcript_jobs where id=$1", [metadata.transcriptJobId])).rows;
    expect(recordElevenLabsTranscriptUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      transcriptJobId: metadata.transcriptJobId, model: "scribe_v3", keytermsUsed: job.billing_keyterms_used,
    }));
    const billed = await client.query(`select quantity, model, idempotency_key from provider_usage_events
      where meeting_id=$1 and category='transcription'`, [meetingId]);
    expect(billed.rows).toEqual([{ quantity: 15000, model: "scribe_v3",
      idempotency_key: `elevenlabs:transcription:${metadata.transcriptJobId}` }]);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: `transcript-enrichment:${metadata.transcriptJobId}`,
      data: expect.objectContaining({ meetingId, transcriptJobId: metadata.transcriptJobId, sendCompletionEmail: true }),
    }));
    const rows = await client.query(`select j.provider_job_id,j.status,s.text,s.start_ms,s.end_ms
      from transcript_jobs j join transcript_segments s on s.job_id=j.id where j.id=$1`, [metadata.transcriptJobId]);
    expect(rows.rows).toEqual([{ provider_job_id: "request", status: "completed", text: "Recovered", start_ms: 1000, end_ms: 2000 }]);
  });

  it.each(["missing ID", "replaced", "deleted", "expired receipt", "timed out", "chunked recovery"])(
    "never fetches a result without a current bound receipt (%s)", async reason => {
      const { recoverMissingTranscriptCallbacks } = await import("@/lib/transcript-result-recovery");
      const { reconcileStaleMeetingJobs } = await import("@/lib/stale-meeting-jobs");
      const { transcriptJobId } = await submitDirectTranscript(reason === "missing ID" ? null : "result");
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      if (reason === "replaced") await job("replace", "queued", 0);
      if (reason === "deleted") await client.query("delete from meetings where id=$1", [meetingId]);
      if (reason === "timed out") await reconcileStaleMeetingJobs({ now: afterMinutes(370) });
      if (reason === "chunked recovery") await client.query("update transcript_jobs set error_message='chunked' where id=$1", [transcriptJobId]);
      await recoverMissingTranscriptCallbacks(afterMinutes(reason === "expired receipt" ? 370 : 20));
      expect(await pendingResults()).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(["request changed", "recording changed", "superseded", "cancelled", "callback completed"])(
    "checks the receipt again under the timeline lock after the fetch (%s)", async reason => {
      const { recoverMissingTranscriptCallbacks } = await import("@/lib/transcript-result-recovery");
      const { recordElevenLabsTranscriptUsage } = await import("@/lib/provider-usage");
      const { transcriptJobId } = await submitDirectTranscript();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(savedTranscript)));
      beforeWrite.mockImplementationOnce(async () => {
        if (reason === "request changed") await client.query("update transcript_jobs set provider_job_id='other' where id=$1", [transcriptJobId]);
        if (reason === "recording changed") await client.query("update transcript_jobs set recording_id=null where id=$1", [transcriptJobId]);
        if (reason === "superseded") await job("replace", "queued", 0);
        if (reason === "cancelled") await client.query("update meetings set status='cancelled' where id=$1", [meetingId]);
        if (reason === "callback completed") await client.query("update transcript_jobs set status='completed' where id=$1", [transcriptJobId]);
      });
      await recoverMissingTranscriptCallbacks(afterMinutes(20));
      expect(beforeWrite).toHaveBeenCalledTimes(1);
      expect((await client.query("select 1 from transcript_segments where meeting_id=$1", [meetingId])).rows).toEqual([]);
      expect(recordElevenLabsTranscriptUsage).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("only dispatches an unmeasured recording for the current pending job in its own meeting", async () => {
    const { transcribeAudio } = await import("@/inngest/functions");
    const old = await job("replace", "queued", 2);
    const current = await job("replace", "queued", 1);
    const sent = await job("append", "running", 0);
    await client.query("update transcript_jobs set provider_job_id='accepted' where id=$1", [sent]);
    const sendEvent = vi.fn();
    const submit = (transcriptJobId: string, id = meetingId) => invokeSubmission(transcribeAudio,
      { meetingId: id, transcriptJobId, audioUrl: "https://media.test/file.mp3" }, { sendEvent });
    await submit(old);
    await submit(sent);
    await submit(current, randomUUID());
    expect(await invokeSubmission(transcribeAudio, {
      meetingId, transcriptJobId: current, recordingId: randomUUID(), audioUrl: "https://media.test/file.mp3",
    }, { sendEvent })).toMatchObject({ action: "skipped" });
    await submit(current);
    expect(sendEvent).toHaveBeenCalledTimes(1);
    expect(sendEvent).toHaveBeenCalledWith("queue-chunked-transcription", expect.objectContaining({
      name: "meeting/transcribe.audio-in-chunks", data: expect.objectContaining({ transcriptJobId: current }),
    }));
    expect((await client.query("select status from transcript_jobs where id=$1", [old])).rows[0].status).toBe("queued");
  });

  it("does not enqueue chunks if a callback wins after the duration check", async () => {
    const { transcribeAudio } = await import("@/inngest/functions");
    const { assertMeetingHasProviderCredit } = await import("@/lib/provider-credit");
    const transcriptJobId = await job("replace", "running", 1);
    vi.mocked(assertMeetingHasProviderCredit).mockImplementationOnce(async () => {
      await client.query("update transcript_jobs set status='completed' where id=$1", [transcriptJobId]);
      return null;
    });
    const sendEvent = vi.fn();
    await invokeSubmission(transcribeAudio, { meetingId, transcriptJobId, audioUrl: "https://media.test/file.mp3" }, { sendEvent });
    expect(sendEvent).not.toHaveBeenCalled();
    expect((await client.query("select status from transcript_jobs where id=$1", [transcriptJobId])).rows[0].status).toBe("completed");
  });

  it.each(["queued", "completed"])("only fails a still pending video conversion on its last retry (%s)", async state => {
    const { convertVideoToAudio } = await import("@/inngest/functions");
    const { convertVideoObjectToAudio } = await import("@/lib/media-conversion");
    vi.mocked(convertVideoObjectToAudio).mockRejectedValue(new Error("Conversion failed"));
    const transcriptJobId = await job("replace", state, 1);
    const data = { meetingId, transcriptJobId, sourceMediaAssetId: randomUUID(), sourceObjectKey: "movie.mp4",
      audioMediaAssetId: randomUUID(), audioObjectKey: "audio.mp3" };
    const read = async () => (await client.query("select status from transcript_jobs where id=$1", [transcriptJobId])).rows[0].status;
    await expect(invokeSubmission(convertVideoToAudio, data, {}, 1)).rejects.toThrow("Conversion failed");
    expect(await read()).toBe(state);
    await expect(invokeSubmission(convertVideoToAudio, data, {}, 2)).rejects.toThrow("Conversion failed");
    expect(await read()).toBe(state === "queued" ? "failed" : "completed");
  });

  it.each([
    ["running", 0, "running"],
    ["completed", 0, "completed"],
    ["completed", 3, "queued"],
    ["running", 3, "queued"],
  ] as const)("keeps newer translations and queues stale ones (%s, %i hours ago)", async (state, hours, expected) => {
    const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
    const transcriptJobId = await job("replace", "running", 1);
    await client.query(`update transcript_jobs set status='completed', completion_email_ready_at=now(),
      updated_at=now() where id=$1`, [transcriptJobId]);
    await client.query(`update meetings set status='ready', translation_status=$2::job_status,
      translation_started_at=now() - interval '1 hour' * $3,
      translation_completed_at=case when $2::job_status='completed' then now() - interval '1 hour' * $3 end
      where id=$1`, [meetingId, state, hours]);
    expect(await deliverMeetingTasks({ meetingId, transcriptJobId })).toEqual({ claimed: 1, deferred: 0 });
    expect(await translationStatus()).toBe(expected);
    if (expected === "queued") {
      const { rows } = await client.query("select translation_started_at from meetings where id=$1", [meetingId]);
      expect(rows[0].translation_started_at).toBeNull();
    }
    expect(send).toHaveBeenCalledOnce();
  });

  it("linking an existing meeting does not reissue completion events", async () => {
    const other = randomUUID();
    await client.query(`insert into meetings(id,team_id,owner_user_id,title,platform,status)
      values ($1,$2,$3,'Source','upload','ready')`, [other, teamId, userId]);
    await client.query("update meetings set status='ready' where id=$1", [meetingId]);
    for (const kind of ["merge", "continuation"]) {
      await client.query("insert into meeting_parts(meeting_id,source_meeting_id,kind) values ($1,$2,$3)", [meetingId, other, kind]);
      const pending = await client.query(`select 1 from app_private.meeting_outbox
        where meeting_id in ($1, $2) and kind='enrich_transcript'`, [meetingId, other]);
      expect(pending.rowCount).toBe(0);
      await client.query("delete from meeting_parts where source_meeting_id=$1", [other]);
    }
  });

  // Manual text is tested through completeManualTranscriptUpload below.
  const inputs = {
    recall: "google_meet", local_recorder: "in_person", upload: "upload",
    elevenlabs: null, // derived output, never a recording input
  } as const satisfies Record<typeof assetSource.enumValues[number], string | null>;
  it.each(assetSource.enumValues.filter(source => inputs[source]))("coalesces continued recordings and retries delivery without resetting translation (%s)", async source => {
    await client.query("update meetings set platform=$2 where id=$1", [meetingId, inputs[source]]);
    const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
    const { finalizeMeetingTranscriptGeneration } = await import("@/lib/transcript-job-failure");
    const first = await job("replace", "running", 2);
    const last = await job("append", "running", 1);
    for (const id of [first, last]) {
      await client.query(`with asset as (
        insert into media_assets(meeting_id,source,type,bucket,object_key,mime_type)
        values ($1,$2,'audio','r2',$3,'audio/wav') returning id)
        update transcript_jobs set media_asset_id=asset.id from asset where transcript_jobs.id=$4`,
        [meetingId, source, id + ".wav", id]);
    }
    const complete = async (id: string) => {
      await client.query("update transcript_jobs set status='completed',completion_email_ready_at=now() where id=$1", [id]);
      return finalizeMeetingTranscriptGeneration(meetingId, new Date());
    };
    expect(await complete(first)).toBe(false);
    expect((await deliverMeetingTasks({ meetingId, transcriptJobId: first })).claimed).toBe(0);
    expect(await complete(last)).toBe(true);
    expect((await deliverMeetingTasks({ meetingId, transcriptJobId: first })).claimed).toBe(0);
    send.mockRejectedValueOnce(new Error("queue unavailable"));
    const scope = { meetingId, transcriptJobId: last };
    expect(await deliverMeetingTasks(scope)).toEqual({ claimed: 1, deferred: 1 });
    expect(await translationStatus()).toBe("queued");
    await client.query("update meetings set translation_status='completed',translation_completed_at=now() where id=$1", [meetingId]);
    expect(send).toHaveBeenCalledWith({
      id: `transcript-enrichment:${last}`, name: "meeting/enrich.transcript",
      data: { ...scope, sendCompletionEmail: true, translationLanguage: "en", translateTranscript: true },
    });
    await client.query("update app_private.meeting_outbox set due_at=now() where meeting_id=$1", [meetingId]);
    expect(await deliverMeetingTasks(scope)).toEqual({ claimed: 1, deferred: 0 });
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(await translationStatus()).toBe("completed");
    expect((await deliverMeetingTasks(scope)).claimed).toBe(0);
    expect(await status()).toBe("ready");
  });

  it.each([
    ["Ada: Hello everyone.", false],
    ["Speaker 1: Shall we begin? Yes, please.", true],
    ["Shall we begin? Yes, please.", true],
  ] as const)("schedules an authenticated import once, with the speaker delay when needed (%s)", async (transcriptText, infer) => {
    const { completeManualTranscriptUpload } = await import("@/lib/meeting-recovery-uploads");
    const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
    const { listPendingMeetingEmails } = await import("@/lib/meeting-email-records");
    const { SPEAKER_INFERENCE_TIMEOUT_SECONDS } = await import("@/lib/manual-transcript-speaker-labels");
    const historical = await job("replace", "completed", 2);
    await client.query("update transcript_jobs set status='completed' where id=$1", [historical]);
    expect((await client.query("select 1 from app_private.meeting_outbox where meeting_id=$1", [meetingId])).rowCount).toBe(0);
    await client.query("set local role tape_authenticated");
    await client.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ app_context_trusted: true, app_team_id: teamId, app_user_id: userId }),
    ]);
    const manual = await completeManualTranscriptUpload({
      workspace: { teamId, userId, domain: "test.invalid" }, meetingId, transcriptText,
    });
    expect(Boolean(manual.inferSpeakers)).toBe(infer);
    expect(await status()).toBe("ready");
    await client.query("reset role");
    const scope = { meetingId, transcriptJobId: manual.transcriptJobId };
    const queue = await client.query(`select job_id, extract(epoch from due_at - now())::int as delay
        from app_private.meeting_outbox where meeting_id=$1`, [meetingId]);
    expect(queue.rows).toEqual([{ job_id: manual.transcriptJobId, delay: infer ? SPEAKER_INFERENCE_TIMEOUT_SECONDS : 0 }]);
    if (infer) {
      expect(await listPendingMeetingEmails()).not.toContainEqual(scope);
      expect((await deliverMeetingTasks(scope)).claimed).toBe(0);
      await client.query("update app_private.meeting_outbox set due_at=now() where meeting_id=$1", [meetingId]);
    } else {
      expect(await listPendingMeetingEmails()).toContainEqual(scope);
    }
    expect(await deliverMeetingTasks(scope)).toEqual({ claimed: 1, deferred: 0 });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      name: "meeting/enrich.transcript", data: expect.objectContaining({ ...scope, sendCompletionEmail: true }),
    }));
    await client.query("update transcript_jobs set status='completed' where id=$1", [manual.transcriptJobId]);
    expect((await deliverMeetingTasks(scope)).claimed).toBe(0);
  });

  if (process.env.TAPE_EXPLORATION === "1") {
    it("charges a generation once across repeated usage reports", async () => {
      const { recordOpenRouterCompletionUsage } = await vi.importActual<typeof import("@/lib/provider-usage")>("@/lib/provider-usage");
      const { testAsync } = await import("@hegeldev/hegel");
      const g = await import("@hegeldev/hegel/generators");
      await testAsync(async tc => {
        const generationId = randomUUID();
        const micros = tc.draw(g.integers({ minValue: 1, maxValue: 1_000_000 }));
        const attempts = tc.draw(g.integers({ minValue: 2, maxValue: 6 }));
        for (let i = 0; i < attempts; i++) {
          await recordOpenRouterCompletionUsage({
            generationId, workspace: { teamId, userId }, category: "assistant",
            usage: { costUsd: micros / 1_000_000 },
          });
        }
        const { rows } = await client.query(
          "select cost_usd_micros::int as cost from provider_usage_events where idempotency_key=$1",
          [`openrouter:generation:${generationId}`],
        );
        expect(rows).toEqual([{ cost: micros }]);
      }, { testCases: 100 });
    }, 60_000);

    it("claims each webhook once per provider across reordered retries", async () => {
      const { recordVendorWebhookEvent, markVendorWebhookEventProcessed, releaseVendorWebhookEventClaim } =
        await import("@/lib/vendor-webhook-events");
      const { testAsync } = await import("@hegeldev/hegel");
      const g = await import("@hegeldev/hegel/generators");
      await testAsync(async tc => {
        const idempotencyKey = randomUUID();
        const completed = new Set<string>();
        const events = tc.draw(g.arrays(g.sampledFrom(["recall", "elevenlabs"] as const),
          { minSize: 2, maxSize: 10 }));
        for (const provider of events) {
          const input = { provider, idempotencyKey, eventType: "test", payload: {} };
          const claim = await recordVendorWebhookEvent(input);
          expect(claim.shouldProcess).toBe(!completed.has(provider));
          if (!claim.shouldProcess) continue;
          expect((await recordVendorWebhookEvent(input)).shouldProcess).toBe(false);
          if (tc.draw(g.booleans())) {
            await releaseVendorWebhookEventClaim({ ...input, processingStartedAt: claim.processingStartedAt! });
          } else {
            await markVendorWebhookEventProcessed(input);
            completed.add(provider);
          }
        }
      }, { testCases: 100 });
    }, 120_000);

    it("never dispatches a stale generation after replacement, retries or deletion", async () => {
      const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
      const { testAsync } = await import("@hegeldev/hegel");
      const g = await import("@hegeldev/hegel/generators");
      await testAsync(async tc => {
        const events = tc.draw(g.arrays(g.sampledFrom(["replace", "deliver", "repeat", "delete"]), {
          minSize: 1, maxSize: 12,
        }));
        await client.query("savepoint scenario");
        send.mockClear();
        try {
          const ids: string[] = [];
          const dispatched = new Set<string>();
          let deleted = false;
          for (const event of ["replace", ...events, "deliver", "repeat"]) {
            if (event === "delete") {
              await client.query("delete from meetings where id=$1", [meetingId]);
              deleted = true;
            } else if (event === "replace" && !deleted) {
              const id = await job("replace", "running", 20 - ids.length);
              ids.push(id);
              await client.query("update transcript_jobs set status='completed',completion_email_ready_at=now() where id=$1", [id]);
              await client.query("update meetings set status='ready' where id=$1", [meetingId]);
            } else {
              const id = event === "repeat" ? ids[0] : ids.at(-1)!;
              const expected = !deleted && id === ids.at(-1) && !dispatched.has(id);
              const before = send.mock.calls.length;
              await deliverMeetingTasks({ meetingId, transcriptJobId: id });
              expect(send.mock.calls.length - before, JSON.stringify(events)).toBe(expected ? 1 : 0);
              if (expected) {
                expect(send.mock.lastCall?.[0].data.transcriptJobId).toBe(id);
                dispatched.add(id);
              }
            }
            if (deleted) expect(await status()).toBeUndefined();
          }
        } finally {
          await client.query("rollback to scenario");
          await client.query("release scenario");
        }
      }, { testCases: 100 });
    }, 120_000);
  }

  it("discards a pending event after replacement or deletion", async () => {
    const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
    const first = await job("replace", "running", 2);
    await client.query("update transcript_jobs set status='completed',completion_email_ready_at=now() where id=$1", [first]);
    const next = await job("replace", "completed", 1);
    await client.query("update meetings set status='ready' where id=$1", [meetingId]);
    expect((await deliverMeetingTasks({ meetingId, transcriptJobId: first })).claimed).toBe(1);
    expect(send).not.toHaveBeenCalled();
    await client.query("update transcript_jobs set status='running' where id=$1", [next]);
    await client.query("update transcript_jobs set status='completed',completion_email_ready_at=now() where id=$1", [next]);
    await client.query("delete from meetings where id=$1", [meetingId]);
    expect((await deliverMeetingTasks({ meetingId, transcriptJobId: next })).claimed).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("delivers an imported transcript once and grants read access to the same eligible participants", async () => {
    const { completeManualTranscriptUpload } = await import("@/lib/meeting-recovery-uploads");
    const { syncMeetingParticipantAccess } = await import("@/lib/meeting-participant-access");
    const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
    const { shareMeetingWithParticipantsOnTranscript } = await import("@/inngest/meeting-participant-sharing");
    const { sendMeetingEmail } = await import("@/inngest/meeting-email");
    vi.stubEnv("RESEND_API_KEY", "mocked");
    sendEmail.mockResolvedValue("receipt");
    const domain = `${teamId}.test`;
    const email = (id: string) => `${id}@${domain}`;
    const invited = randomUUID(), recognized = randomUUID(), mentioned = randomUUID();
    await client.query("insert into allowed_domains (team_id,domain) values ($1,$2)", [teamId,domain]);
    for (const id of [invited, recognized, mentioned]) {
      await client.query("insert into users (id,auth_user_id,email) values ($1::uuid,$1::uuid::text,$2)", [id,email(id)]);
      await client.query("insert into team_memberships (team_id,user_id,role) values ($1,$2,'member')", [teamId,id]);
    }
    await syncMeetingParticipantAccess({ teamId, ownerUserId: userId, meetingId, attendeeEmails: [email(invited)] });
    await client.query(`insert into meeting_participant_timeline (meeting_id,recall_participant_id,email,start_ms)
      values ($1,'speaker',$2,0)`, [meetingId,email(recognized)]);
    const { transcriptJobId } = await completeManualTranscriptUpload({
      workspace: { teamId, userId, domain }, meetingId, transcriptText: `Ada: Please check with ${email(mentioned)}.`,
    });
    await deliverMeetingTasks({ meetingId, transcriptJobId });
    const event = send.mock.calls[0][0];
    const invoke = (handler: unknown) => (handler as { fn: (input: unknown) => Promise<unknown> }).fn({
      event, step: { run: (_name: string, execute: () => unknown) => execute() },
    });
    expect(await invoke(shareMeetingWithParticipantsOnTranscript)).toMatchObject({ sharedCount: 1 });
    expect(await invoke(sendMeetingEmail)).toEqual({ action: "sent", recipientCount: 3 });
    expect(await invoke(sendMeetingEmail)).toMatchObject({ reason: "already_sent" });
    expect(sendEmail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      to: [`${userId}@test.invalid`], bcc: [email(invited),email(recognized)].sort(),
    }), `meeting-email/${transcriptJobId}`);
    await client.query("set local role tape_authenticated");
    for (const id of [invited, recognized, mentioned]) {
      await client.query("select set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ app_context_trusted: true, app_team_id: teamId, app_user_id: id }),
      ]);
      const rows = await client.query("select id from transcript_segments where meeting_id=$1", [meetingId]);
      expect(rows.rowCount).toBe(id === mentioned ? 0 : 1);
    }
  });

  it("checks manual import email, access, revoked and external participants separately and refreshes only unsent attachments", async () => {
    const { loadMeetingEmailSnapshot, prepareMeetingEmail, beginMeetingEmailDelivery, listPendingMeetingEmails } =
      await import("@/lib/meeting-email-records");
    const { shareMeetingWithRecognizedParticipants } = await import("@/lib/meeting-participant-access");
    const { buildMeetingEmail } = await import("@/lib/meeting-email");
    const recipient = randomUUID(), excluded = randomUUID(), guest = randomUUID();
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: userId })]);
    const domain = `${teamId}.test`;
    const email = (id: string) => `${id}@${domain}`;
    await client.query("insert into allowed_domains (team_id,domain) values ($1,$2)", [teamId, domain]);
    for (const id of [recipient, excluded, guest]) {
      await client.query("insert into users (id,auth_user_id,email) values ($1::uuid,$1::uuid::text,$2)", [id, email(id)]);
      await client.query("insert into team_memberships (team_id,user_id,role) values ($1,$2,$3)",
        [teamId,id,id === guest ? "external" : "member"]);
      await client.query(`insert into meeting_participant_timeline
        (meeting_id,recall_participant_id,email,start_ms) values ($1,$2,$3,0)`, [meetingId,id,email(id)]);
    }
    await client.query("insert into meeting_access_exclusions(meeting_id,recipient_email) values ($1,$2)", [meetingId,email(excluded)]);
    await client.query("insert into meeting_attendees(meeting_id,email) values ($1,'unrelated@other.test')", [meetingId]);
    const { rows: [manual] } = await client.query(`insert into transcript_jobs
      (meeting_id,provider,status,completion_email_ready_at,created_at)
      values ($1,'manual','completed',now(),now() - interval '2 hours') returning id`, [meetingId]);
    await client.query("update meetings set status='ready' where id=$1", [meetingId]);
    const addSegment = (id: string, start: number) => client.query(`insert into transcript_segments
      (meeting_id,job_id,speaker,start_ms,text) values ($1,$2,'Speaker 1',$3,$4)`,
    [meetingId,id,start,`Part ${start}`]);
    await addSegment(manual.id, 0);
    expect(await listPendingMeetingEmails()).toContainEqual({ meetingId, transcriptJobId: manual.id });
    const load = async () => {
      const snapshot = await loadMeetingEmailSnapshot({ meetingId, transcriptJobId: manual.id });
      if (snapshot.action !== "ready") throw new Error("Missing email snapshot");
      return snapshot;
    };
    const prepare = async () => {
      const snapshot = await load();
      return prepareMeetingEmail(snapshot, buildMeetingEmail({
        ...snapshot, from: "test@invalid.test", notes: "Test",
      }));
    };
    expect((await load()).recipientEmails).toEqual([`${userId}@test.invalid`, email(recipient)]);
    expect((await shareMeetingWithRecognizedParticipants(meetingId)).sharedCount).toBe(1);
    const grants = await client.query("select user_id from meeting_access where meeting_id=$1 and revoked_at is null", [meetingId]);
    expect(grants.rows).toEqual([{ user_id: recipient }]);
    expect(await prepare()).toMatchObject({ jobIds: [manual.id], dispatchState: "prepared" });
    const before = await load();
    const appended = await job("append", "completed", 1);
    await addSegment(appended, 1000);
    expect(await beginMeetingEmailDelivery(before)).toBe(false);
    expect(await prepare()).toMatchObject({ jobIds: [manual.id, appended], dispatchState: "prepared" });
    const latest = await load();
    expect(await beginMeetingEmailDelivery(latest)).toBe(true);
    expect(await beginMeetingEmailDelivery(latest)).toBe(false);
    await addSegment(await job("append", "completed", 0), 2000);
    expect(await prepare()).toMatchObject({ jobIds: [manual.id, appended], dispatchState: "sending" });
  });

  it("does not strand an appended recording when its sibling is complete", async () => {
    const { reconcileStaleMeetingJobs } = await import("@/lib/stale-meeting-jobs");
    await job("replace", "completed", 9);
    await job("append", "running", 7);
    await reconcileStaleMeetingJobs();
    expect(await status()).toBe("failed");
    await reconcileStaleMeetingJobs();
    expect(await status()).toBe("failed");
  });

  it("ignores obsolete work and waits for fresh parts", async () => {
    const { reconcileStaleMeetingJobs } = await import("@/lib/stale-meeting-jobs");
    await job("replace", "running", 10);
    await job("replace", "completed", 9);
    await reconcileStaleMeetingJobs();
    expect(await status()).toBe("processing");
    await job("append", "queued", 8);
    await job("append", "running", 1);
    await reconcileStaleMeetingJobs();
    expect(await status()).toBe("processing");
  });
});
