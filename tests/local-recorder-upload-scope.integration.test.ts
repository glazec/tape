import capture from "../formal/capture.json";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { failPendingRecordingAttempt } from "@/lib/local-recorder-attempts";
import { getMeetingLiveState } from "@/components/meeting-live-indicator";
import { applyRecallMeetingEvent } from "@/lib/recall-meetings";
import { reconcileStaleMeetingJobs } from "@/lib/stale-meeting-jobs";
import { recordingImportUnavailableReason } from "@/lib/upload-meeting-candidates";
import { PgDialect } from "drizzle-orm/pg-core";
const state = vi.hoisted(() => ({ client: null as import("pg").Client | null }));
const enabled = Boolean(process.env.INTEL_TEST_DATABASE_URL);
vi.mock("@/db/client", async () => {
  const url = process.env.INTEL_TEST_DATABASE_URL;
  if (!url) return { db: {}, databaseSql: {} };
  if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("Use an isolated local database");
  const { Client } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  state.client = new Client({ connectionString: url });
  await state.client.connect();
  const client = state.client;
  const tag = Object.assign((parts: TemplateStringsArray, ...values: unknown[]) => ({
    text: parts.reduce((q, part, i) => q + (i ? `$${i}` : "") + part, ""), values,
  }), { query: (text: string, values: unknown[]) => ({ text, values }) });
  // The surrounding test transaction supplies rollback and lock scope.
  const databaseSql = {
    async transaction(build: (tx: typeof tag) => ReturnType<typeof tag>[]) {
      const results = [];
      for (const query of build(tag)) results.push((await client.query(query)).rows);
      return results;
    },
  };
  return { db: drizzle(client), databaseSql };
});
vi.mock("@/inngest/client", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/lib/r2", () => ({
  parseR2Env: () => ({ R2_BUCKET: "test" }),
  buildMeetingObjectKey: ({ assetId }: { assetId: string }) => assetId,
  getObjectMetadata: async () => ({ contentLength: 100, contentType: "audio/wav" }),
}));
import { importUploadedRecording } from "@/lib/upload-recording-import";
import { authorizeLocalRecorderMultipartUpload, completeLocalRecorderRecordingUpload, failLocalRecorderIntent } from "@/lib/local-recorder-records";
const team = randomUUID(), otherTeam = randomUUID(), user = randomUUID(), meeting = randomUUID();
const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
const input = { clientRecordingId: "scope-test", deviceId: "scope-device", fallbackIntentId: randomUUID(), recordingStartedAt: new Date(), workspace: { teamId: team, userId: user, domain: "example.test" } };
describe.skipIf(!enabled)("Recorder upload workspace boundary", () => {
  beforeAll(async () => {
    const client = state.client!;
    await client.query("BEGIN");
    await client.query("INSERT INTO teams(id,name) VALUES($1,'Capture workspace'),($2,'Other workspace')", [team,otherTeam]);
    await client.query("INSERT INTO users(id,auth_user_id,email) VALUES($1,$3,$2)", [user,`${user}@example.test`,user]);
    await client.query("INSERT INTO team_memberships(team_id,user_id) VALUES($1,$3),($2,$3)", [team,otherTeam,user]);
    await client.query("INSERT INTO meetings(id,team_id,owner_user_id,title,platform,status) VALUES($1,$2,$3,'Synthetic capture','google_meet','recording')", [meeting,team,user]);
    await client.query("INSERT INTO local_recording_attempts(meeting_id,user_id,device_id_hash,fallback_intent_id_hash,attempt_state,expires_at) VALUES($1,$2,$3,$4,'started',now()+interval '1 hour')", [meeting,user,hash(input.deviceId),hash(input.fallbackIntentId)]);
  });
  beforeEach(async () => { await state.client!.query("SAVEPOINT scenario"); });
  afterEach(async () => { await state.client!.query("ROLLBACK TO SAVEPOINT scenario"); });
  afterAll(async () => { if (state.client) { await state.client.query("ROLLBACK"); await state.client.end(); } });
  it("rejects a valid owner and device paired to a different workspace", async () => {
    await expect(authorizeLocalRecorderMultipartUpload({ ...input, workspace: { ...input.workspace, teamId: otherTeam } })).rejects.toThrow("No matching local recording intent");
    expect((await state.client!.query("SELECT attempt_state FROM local_recording_attempts WHERE meeting_id=$1", [meeting])).rows[0].attempt_state).toBe("started");
  });
  it("allows recovery in the original paired workspace", async () => {
    expect((await authorizeLocalRecorderMultipartUpload(input)).meetingId).toBe(meeting);
    expect((await state.client!.query("SELECT attempt_state FROM local_recording_attempts WHERE meeting_id=$1", [meeting])).rows[0].attempt_state).toBe("sealed");
  });
  it.each(capture.writes)("matches Lean upload preparation and timeout from $phase", async row => {
    const client = state.client!;
    const reset = () => client.query(`update local_recording_attempts set attempt_state=$1,
      updated_at=now()-interval '1 day' where meeting_id=$2`, [row.phase, meeting]);
    const read = async () => (await client.query("select attempt_state from local_recording_attempts where meeting_id=$1", [meeting])).rows[0].attempt_state;
    await reset();
    const preparing = authorizeLocalRecorderMultipartUpload(input);
    if (row.prepare === "sealed") await expect(preparing).resolves.toMatchObject({ meetingId: meeting });
    else await expect(preparing).rejects.toThrow("No matching local recording intent");
    expect(await read()).toBe(row.prepare);
    await reset();
    await reconcileStaleMeetingJobs();
    expect(await read()).toBe(row.timeout);
  });

  it.each(capture.reservations)("matches Lean reservation for $phase at $now seconds", async row => {
    const { reservesRecording } = await import("@/lib/local-recording-reservation");
    const { sql } = await import("drizzle-orm");
    const query = new PgDialect().sqlToQuery(sql`
      select ${reservesRecording(sql`to_timestamp(${row.now})`)} as reserved
      from (values (${row.phase}::text, to_timestamp(0), to_timestamp(21600)),
                   (${row.phase}::text, to_timestamp(0), to_timestamp(21602)))
        as a(attempt_state, updated_at, expires_at) order by expires_at
    `);
    const result = await state.client!.query(query.sql, query.params);
    expect(result.rows.map(r => r.reserved)).toEqual([row.expiredAtLimit, row.expiresLater]);
  });

  it.each(capture.arrivals)("preserves audio and queues only one job, import first=$importFirst", async row => {
    const client = state.client!;
    const connection = randomUUID(), event = randomUUID();
    await client.query("insert into calendar_connections(id,team_id,user_id,external_calendar_id) values($1,$2,$3,$4)", [connection, team, user, connection]);
    await client.query(`insert into calendar_events(id,team_id,connection_id,external_event_id,title,starts_at)
      values($1,$2,$3,$4,'Call',now()-interval '2 days')`, [event, team, connection, event]);
    await client.query("update meetings set calendar_event_id=$1,status='missed' where id=$2", [event, meeting]);
    await client.query(`update local_recording_attempts set attempt_state='sealed', claimed_at=now()-interval '2 days',
      expires_at=now()-interval '1 day', updated_at=now()-interval '1 day' where meeting_id=$1`, [meeting]);
    const startedAt = new Date(Date.now() - 172800_000);
    const manual = () => importUploadedRecording({ workspace: input.workspace, meetingId: meeting,
      kind: "audio", startedAt, durationMs: 60000, objectKey: randomUUID() });
    if (row.importFirst) {
      await manual();
      await client.query("update meetings set status='ready' where id=$1", [meeting]);
    }
    const payload = { ...input, recordingStartedAt: startedAt, recordingStoppedAt: new Date(+startedAt + 60000),
      manifest: {}, assets: { computerAudioAssetId: randomUUID(), microphoneAudioAssetId: randomUUID(), synthesizedAudioAssetId: randomUUID() } };
    await authorizeLocalRecorderMultipartUpload(payload);
    const result = await completeLocalRecorderRecordingUpload(payload);
    expect(result.queued).toBe(row.queued);
    expect(await completeLocalRecorderRecordingUpload(payload)).toEqual(result);
    if (!row.importFirst) await expect(manual()).rejects.toMatchObject({ status: 409 });
    const stored = await client.query("select is_primary from local_recordings where meeting_id=$1", [meeting]);
    expect(stored.rowCount).toBe(row.saved ? 1 : 0);
    expect(stored.rows[0].is_primary).toBe(!row.imported);
    const jobs = await client.query(`select r.source, m.status from transcript_jobs j
      join recordings r on r.id=j.recording_id join meetings m on m.id=j.meeting_id where m.id=$1`, [meeting]);
    expect(jobs.rows).toEqual([row.imported ? { source: "upload", status: "ready" } : { source: "local_recorder", status: "processing" }]);
  });

  it("queues a deliberate continuation started after a previous import", async () => {
    const client = state.client!;
    const imported = randomUUID();
    await client.query("update meetings set status='ready' where id=$1", [meeting]);
    await client.query("insert into recordings(id,meeting_id,source,created_at) values($1,$2,'upload',now()-interval '1 day')", [imported, meeting]);
    await client.query(`insert into transcript_jobs(meeting_id, recording_id, provider, status, mode)
      values($1,$2,'elevenlabs','completed','replace')`, [meeting, imported]);
    await client.query("update local_recording_attempts set claimed_at=now() where meeting_id=$1", [meeting]);
    const payload = {
      ...input, manifest: {}, recordingStoppedAt: new Date(+input.recordingStartedAt + 60000),
      assets: { computerAudioAssetId: randomUUID(), microphoneAudioAssetId: randomUUID(), synthesizedAudioAssetId: randomUUID() },
    };
    const result = await completeLocalRecorderRecordingUpload(payload);
    expect(result.queued).toBe(true);
    // A later local part may be nonprimary but still have its own job.
    await client.query("update local_recordings set is_primary=false where id=$1", [result.localRecordingId]);
    expect(await completeLocalRecorderRecordingUpload(payload)).toEqual(result);
    expect((await client.query("select mode from transcript_jobs where recording_id=$1", [result.localRecordingId])).rows).toEqual([{ mode: "append" }]);
  });

  it("does not accept failure reports from a different workspace", async () => {
    await expect(failLocalRecorderIntent({ ...input, now: new Date(), errorMessage: null,
      workspace: { ...input.workspace, teamId: otherTeam } })).resolves.toMatchObject({ failed: false });
    expect((await state.client!.query("select attempt_state from local_recording_attempts where meeting_id=$1", [meeting])).rows[0].attempt_state).toBe("started");
  });

  it.each(capture.failures as [string, [boolean, string]][])(
    "matches Lean failure transition from %s with %j", async (phase, [same, expected]) => {
      const client = state.client!;
      const { rows: [attempt] } = await client.query(
        "update local_recording_attempts set attempt_state=$1 where meeting_id=$2 returning id", [phase, meeting],
      );
      const current = same ? meeting : randomUUID();
      if (!same) {
        await client.query(`insert into meetings(id,team_id,owner_user_id,title,platform,status)
          values($1,$2,$3,'Moved','zoom','recording')`, [current, team, user]);
        await client.query("update local_recording_attempts set meeting_id=$1 where id=$2", [current, attempt.id]);
      }
      const result = await failPendingRecordingAttempt(attempt, "late failure", new Date());
      if (!same) expect((await client.query("select status from meetings where id=$1", [meeting])).rows[0].status).toBe("recording");
      expect(result.failed).toBe(phase !== expected);
      const parent = await client.query("select status from meetings where id=$1", [current]);
      expect(parent.rows[0].status).toBe(phase !== expected ? "failed" : "recording");
      const { rows } = await client.query("select attempt_state from local_recording_attempts where id=$1", [attempt.id]);
      expect(rows[0].attempt_state).toBe(expected);
    },
  );

  it("shows simultaneous capture after an accepted bot callback", async () => {
    const client = state.client!;
    await client.query("update meetings set status='scheduled', recall_bot_id='bot', bot_state='joining' where id=$1", [meeting]);
    await applyRecallMeetingEvent({
      eventType: "bot.in_call_recording", code: "in_call_recording", statusCode: "in_call_recording",
      subCode: null, recordingId: null, botId: "bot", meetingUrl: null, metadata: { meetingId: meeting },
      updatedAt: new Date().toISOString(),
    });
    const { rows: [part] } = await client.query(`
      select m.status, m.bot_state as "botState", m.recall_bot_id is not null as "hasRecallBot",
        jsonb_agg(jsonb_build_object('userId', a.user_id)) as "activeLocalRecorders"
      from meetings m join local_recording_attempts a on a.meeting_id=m.id
      where m.id=$1 and a.attempt_state='started' and a.expires_at>now() group by m.id`, [meeting]);
    expect(getMeetingLiveState([part])).toMatchObject({ source: "bot_and_local" });
  });

  it.each(["recording", "processing"])("clears a stalled %s meeting after a sealed upload expires", async (status) => {
    const client = state.client!;
    await client.query("update meetings set status=$1, updated_at=now()-interval '1 day' where id=$2", [status, meeting]);
    await client.query(`update local_recording_attempts set attempt_state='sealed',
      updated_at=now()-interval '1 day', expires_at=now()-interval '1 day' where meeting_id=$1`, [meeting]);
    await reconcileStaleMeetingJobs();
    expect((await client.query("select status from meetings where id=$1", [meeting])).rows[0].status).toBe("failed");
  });

  it("releases abandoned reservations but still accepts offline uploads", async () => {
    const client = state.client!;
    await client.query(`update meetings set status='scheduled', started_at=now()-interval '2 days',
      updated_at=now()-interval '1 day' where id=$1`, [meeting]);
    const query = new PgDialect().sqlToQuery(recordingImportUnavailableReason);
    const read = async () => (await client.query(
      `select status, ${query.sql} as reason from meetings m where m.id=$1`, [meeting],
    )).rows[0];
    await client.query(`update local_recording_attempts set attempt_state='sealed',
      expires_at=now()-interval '1 day' where meeting_id=$1`, [meeting]);
    await reconcileStaleMeetingJobs();
    expect(await read()).toEqual({ status: "scheduled", reason: "Another recording is using this meeting" });
    await client.query("update local_recording_attempts set updated_at=now()-interval '1 day' where meeting_id=$1", [meeting]);
    await reconcileStaleMeetingJobs();
    expect(await read()).toEqual({ status: "missed", reason: null });
    const recordingStartedAt = new Date(Date.now() - 2 * 86400_000);
    expect((await authorizeLocalRecorderMultipartUpload({ ...input, recordingStartedAt })).meetingId).toBe(meeting);
  });
});
