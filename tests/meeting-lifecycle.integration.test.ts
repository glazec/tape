import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const database = process.env.TAPE_SHARING_TEST_DATABASE;
let client: Client;
const dialect = new PgDialect();
const { beforeWrite, removeBot, removeMedia, send } = vi.hoisted(() => ({
  beforeWrite: vi.fn(), removeBot: vi.fn(), removeMedia: vi.fn(), send: vi.fn(),
}));
vi.mock("@/lib/database-env", () => ({ databaseEnv: {} }));
vi.mock("@neondatabase/serverless", () => ({ neon: () => ({}) }));
vi.mock("drizzle-orm/neon-http", () => ({
  drizzle: () => ({ execute: (statement: ReturnType<typeof sql>) => drizzle(client).execute(statement) }),
}));
vi.mock("@/db/client", async importOriginal => ({
  ...await importOriginal<typeof import("@/db/client")>(),
  get db() { return drizzle(client); },
  databaseSql: { transaction: async (build: (tx: unknown) => {sql: string; params: unknown[]}[]) => {
    await beforeWrite();
    const tx = Object.assign((parts: TemplateStringsArray, ...args: unknown[]) => dialect.sqlToQuery(sql(parts, ...args)),
      { query: (sql: string, params: unknown[]) => ({ sql, params }) });
    const results = [];
    for (const query of build(tx)) results.push((await client.query(query.sql, query.params)).rows);
    return results;
  } },
}));
vi.mock("@/lib/vendors/twenty", () => ({ getTwentyCrmCompanyDomains: async () => [] }));
vi.mock("@/lib/provider-usage", () => ({ recordElevenLabsTranscriptUsage: vi.fn() }));
vi.mock("@/lib/vendors/recall", () => ({ deleteScheduledRecallBot: removeBot }));
vi.mock("@/lib/meeting-media-cleanup", () => ({ deleteMeetingMediaObjects: removeMedia }));
const sendEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/vendors/resend", () => ({ sendResendEmail: sendEmail }));
vi.mock("@/lib/vendors/openrouter", () => ({ generateMeetingNotes: async () => "Meeting notes" }));
vi.mock("@/lib/provider-credit", () => ({ assertMeetingHasProviderCredit: async () => {} }));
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
  });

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

  it("coalesces completed parts, survives a failed delivery and does not reset translation on retry", async () => {
    const { deliverMeetingTasks } = await import("@/lib/meeting-outbox");
    const { finalizeMeetingTranscriptGeneration } = await import("@/lib/transcript-job-failure");
    const first = await job("replace", "running", 2);
    const last = await job("append", "running", 1);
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
