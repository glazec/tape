import capture from "../formal/capture.json";
import { createHash, randomUUID } from "node:crypto";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { databaseSql, db } = vi.hoisted(() => ({ databaseSql: Object.assign(vi.fn(), { transaction: vi.fn() }), db: { execute: vi.fn(), insert: vi.fn(), select: vi.fn() } }));
vi.mock("@/db/client", () => ({ databaseSql, db }));
vi.mock("@/inngest/client", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/lib/meeting-share-rules", () => ({ reconcileMeetingSharingForMeeting: vi.fn() }));
vi.mock("@/lib/r2", () => ({
  buildMeetingObjectKey: ({ meetingId, assetId, extension }: { meetingId: string; assetId: string; extension: string }) => `${meetingId}/${assetId}.${extension}`,
  createUploadUrl: vi.fn(), getObjectMetadata: vi.fn(async ({ key }: { key: string }) => ({ contentLength: 100, contentType: key.endsWith(".jpg") ? "image/jpeg" : "audio/wav" })), parseR2Env: () => ({ R2_BUCKET: "test" }),
}));
vi.mock("@/lib/provider-usage", () => ({ recordRecallRecordingUsage: vi.fn() }));
vi.mock("@/lib/vendors/recall", () => ({ createRecallDesktopSdkUpload: vi.fn(), getRecallApiBaseUrl: vi.fn(), retrieveRecallBot: vi.fn() }));
import { finalizeMeetingTranscriptGeneration } from "@/lib/transcript-job-failure";
import { createRecallRecordingTranscription } from "@/lib/transcription-records";
import { pendingOrCompletedTranscriptJobExists } from "@/lib/local-recorder-monitoring";
import { authorizeLocalRecorderNotification, pollLocalRecorderAndPrepareFallbacks, getLocalRecorderMonitoringWindowCondition, claimLocalRecorderIntent, completeLocalRecorderRecordingUpload, resolveLocalRecorderSdkMeeting, markLocalRecorderSdkIntentTerminal } from "@/lib/local-recorder-records";
import { finishLocalRecorderRecordingTarget, getLocalRecorderRecordingTargetStatus, listLocalRecorderRecordingMeetings, setLocalRecorderRecordingTarget } from "@/lib/local-recorder-targets";

const dsn = process.env.TAPE_RECORDER_TEST_DATABASE;
const run = promisify(execFile);
const team = "00000000-0000-4000-8000-000000000001";
const user = "00000000-0000-4000-8000-000000000002";
const other = "00000000-0000-4000-8000-000000000003";
const first = "00000000-0000-4000-8000-000000000004";
const second = "00000000-0000-4000-8000-000000000005";
const workspace = { teamId: team, userId: user, domain: "", canCreateMeetings: true };
const input = { workspace, deviceId: "mac", now: new Date(), meetingId: first };
const schema = `recorder_test_${process.pid}`;
const psqlEnv = { ...process.env, PGAPPNAME: schema };

function literal(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  const text = value instanceof Date ? value.toISOString() : String(value);
  return `'${text.replaceAll("'", "''")}'`;
}
function statement(strings: TemplateStringsArray, ...values: unknown[]) {
  return strings.reduce((text, part, i) => text + (i ? literal(values[i - 1]) : "") + part, "");
}
async function sql(query: string) {
  const result = await run("psql", [dsn!, "-X", "-q", "-t", "-A", "-F", "|", "-v", "ON_ERROR_STOP=1", "-c", `set search_path to ${schema}; ${query}`], { env: psqlEnv });
  return result.stdout.trim().split("\n").filter(Boolean);
}
function targetRows(lines: string[]) {
  return lines.map((line) => {
    const [meetingId, meetingTitle, startsAt, endsAt] = line.split("|");
    return { meetingId, meetingTitle, startsAt: startsAt || null, endsAt: endsAt || null };
  });
}

describe.skipIf(!dsn)("recording target PostgreSQL transactions", () => {
  beforeAll(async () => {
    const url = new URL(dsn!);
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/tape_workflow_test") throw new Error("Use the isolated local tape_workflow_test database");
    await sql(`create schema ${schema};
      create table team_memberships (team_id uuid, user_id uuid, role text);
      create table meeting_access (meeting_id uuid, user_id uuid, source text, revoked_at timestamptz);
      create table users (id uuid, email text);
      create table meeting_access_sources (meeting_id uuid, recipient_email text, source text, source_id text, revoked_at timestamptz);
      create table meetings (id uuid primary key default gen_random_uuid(), team_id uuid, owner_user_id uuid, platform text, status text, title text, started_at timestamptz, ended_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now(), recall_bot_id text, recall_recording_id text, meeting_url text);
      create table local_recording_attempts (id uuid primary key default gen_random_uuid(), meeting_id uuid references meetings(id), user_id uuid, device_id_hash text, fallback_intent_id_hash text unique, attempt_state text, claimed_at timestamptz, expires_at timestamptz, notification_state text, updated_at timestamptz default now());
      create unique index local_recording_attempts_primary_active_unique on local_recording_attempts(meeting_id) where attempt_state in ('started', 'uploading', 'uploaded');
      create type meeting_status as enum ('scheduled', 'recording', 'processing', 'ready', 'failed', 'cancelled');
      create type transcript_mode as enum ('replace', 'append');
      create type asset_type as enum ('computer_audio', 'microphone_audio', 'synthesized_audio', 'audio', 'screenshot');
      create table media_assets (id uuid primary key, meeting_id uuid references meetings(id), source text, type asset_type, bucket text, object_key text, mime_type text, file_size_bytes integer, recording_id uuid, timestamp_ms integer, captured_at timestamptz);
      create table local_recordings (id uuid primary key default gen_random_uuid(), local_recording_attempt_id uuid unique references local_recording_attempts(id), meeting_id uuid references meetings(id), is_primary boolean, owner_user_id uuid, client_recording_id text, recording_started_at timestamptz, recording_stopped_at timestamptz, computer_audio_asset_id uuid references media_assets(id), microphone_audio_asset_id uuid references media_assets(id), synthesized_audio_asset_id uuid references media_assets(id), manifest jsonb, synthesis_status text, updated_at timestamptz, unique(owner_user_id, client_recording_id));
      create unique index local_recordings_meeting_primary_unique on local_recordings(meeting_id) where is_primary = true;
      create table recordings (id uuid primary key default gen_random_uuid(), meeting_id uuid references meetings(id), source text, external_id text, external_bot_id text, created_at timestamptz default now(), started_at timestamptz, ended_at timestamptz, duration_ms integer, updated_at timestamptz);
      create unique index recordings_source_external_unique on recordings(source, external_id) where external_id is not null;
      create table transcript_jobs (id uuid primary key default gen_random_uuid(), meeting_id uuid references meetings(id), recording_id uuid references recordings(id), media_asset_id uuid references media_assets(id), provider text, provider_job_id text, status text, mode transcript_mode default 'replace', generation_id uuid, recording_offset_ms integer, created_at timestamptz default now(), updated_at timestamptz);
      create table transcript_segments (id uuid primary key default gen_random_uuid(), job_id uuid references transcript_jobs(id), start_ms integer, end_ms integer, text text, translated_text text);
      create unique index transcript_jobs_recording_unique on transcript_jobs(recording_id) where recording_id is not null;
    `);
    db.execute.mockImplementation(async (statement: SQL) => {
      const query = new PgDialect().sqlToQuery(statement);
      const lines = await sql(query.sql.replace(/\$(\d+)/g, (_, i) => literal(query.params[Number(i) - 1])));
      return { rows: lines.map(status => ({ status })) };
    });
    databaseSql.mockImplementation(async (...args) => {
      const query = statement(...args as [TemplateStringsArray, ...unknown[]]);
      const lines = await sql(query);
      if (query.includes("returning status")) return lines.map((status) => ({ status }));
      if (query.includes("attempt_state as state")) return lines.map((state) => ({ state }));
      if (query.includes('select m.id as "meetingId", m.title')) return lines.map((line) => {
        const [meetingId, title, startsAt, endsAt, status, createdAt, unavailableReason] = line.split("|");
        return { meetingId, title, startsAt: startsAt || null, endsAt: endsAt || null, status, createdAt, unavailableReason: unavailableReason || null };
      });
      if (query.includes("local_recording_id,")) return lines.map((line) => {
        const [local_recording_id, transcript_job_id, meeting_id, media_asset_id] = line.split("|");
        return { local_recording_id, transcript_job_id, meeting_id, media_asset_id };
      });
      if (query.includes("returning meeting_id") && !query.includes('"meetingTitle"')) return lines.map((meeting_id) => ({ meeting_id }));
      return targetRows(lines);
    });
    databaseSql.transaction.mockImplementation(async (build) => {
      const queryFunction = Object.assign(statement, { query: (query: string, values: unknown[]) => query.replace(/\$(\d+)/g, (_, i) => literal(values[Number(i) - 1])) });
      const queries = build(queryFunction);
      const result = await run("psql", [dsn!, "-X", "-q", "-t", "-A", "-F", "|", "-v", "ON_ERROR_STOP=1", "-c", `set search_path to ${schema}`, "-c", "begin", ...queries.flatMap((query: string) => ["-c", query]), "-c", "commit"], { env: psqlEnv });
      const lines = result.stdout.trim().split("\n").filter(Boolean);
      if (queries[1].includes("with frozen")) return [[], targetRows(lines)];
      if (queries[1].includes("update local_recording_attempts a") && queries[1].includes("returning a.id")) {
        return [[], lines.map((id) => ({ id }))];
      }
      if (queries[1].includes("as should_queue")) return [[], lines.map((line) => {
        const [transcript_job_id, recording_id, shouldQueue] = line.split("|");
        return { transcript_job_id, recording_id, should_queue: shouldQueue === "t" };
      }), []];
      if (queries[1].includes("with valid_attempt")) return [[], lines.map((line) => {
        const [local_recording_id, transcript_job_id, meeting_id, media_asset_id] = line.split("|");
        return { local_recording_id, transcript_job_id, meeting_id, media_asset_id };
      })];
      return [[], [], [], targetRows(lines)];
    });
  });
  beforeEach(async () => {
    db.select.mockReset();
    await sql(`truncate users, meeting_access_sources, meeting_access, transcript_segments, transcript_jobs, recordings, local_recordings, media_assets, local_recording_attempts, meetings, team_memberships;
      insert into users values ('${user}', 'recorder@example.com');
      insert into team_memberships values ('${team}', '${user}', 'member');
      insert into meetings(id, team_id, owner_user_id, title, platform, status, started_at) values
      ('${first}', '${team}', '${user}', 'First', 'google_meet', 'ready', '2020-01-01'),
      ('${second}', '${team}', '${user}', 'Second', 'zoom', 'scheduled', now());`);
  });
  afterAll(async () => { await sql(`drop schema ${schema} cascade`); });

  it("checks pending and completed jobs across all generations of the same meeting", async () => {
    const query = new PgDialect().sqlToQuery(pendingOrCompletedTranscriptJobExists());
    const matches = () => sql(`select id from meetings where ${query.sql} order by id`);
    expect(await matches()).toEqual([]);
    await sql(`insert into transcript_jobs (meeting_id, generation_id, status, created_at) values
      ('${first}', gen_random_uuid(), 'completed', now() - interval '1 hour'),
      ('${first}', gen_random_uuid(), 'failed', now()),
      ('${second}', gen_random_uuid(), 'failed', now())`);
    expect(await matches()).toEqual([first]);
    await sql(`update transcript_jobs set status = case when meeting_id = '${first}' then 'running' else 'queued' end`);
    expect(await matches()).toEqual([first, second]);
  });

  it.each(["member", "admin", "owner"])("keeps unrelated colleagues out of automatic suggestions and alerts for a %s", async (role) => {
    await sql(`update team_memberships set role = '${role}';
      update meetings set status = 'scheduled', meeting_url = 'https://meet.google.com/abc-defg-hij',
        started_at = '${input.now.toISOString()}'::timestamptz - interval '1 minute',
        ended_at = '${input.now.toISOString()}'::timestamptz + interval '30 minutes';
      update meetings set owner_user_id = '${other}' where id = '${second}'`);
    const predicates = await automaticMeetingPredicates();
    expect((await listLocalRecorderRecordingMeetings({ workspace })).meetings.map((m) => m.meetingId)).toEqual([first]);
    for (const predicate of predicates) {
      expect(await sql(`select id from meetings where ${predicate} order by id`)).toEqual([first]);
    }
  });

  it.each([
    ["admin", "participant", false, true],
    ["owner", "participant", false, true],
    ["member", "participant", false, false],
    ["admin", "manual", false, false],
    ["admin", "participant", true, false],
  ])("respects %s access to %s grants revoked=%s in automatic monitoring", async (role, source, revoked, included) => {
    await sql(`update team_memberships set role = '${role}';
      update meetings set status = 'scheduled', meeting_url = 'https://meet.google.com/abc-defg-hij',
        started_at = '${input.now.toISOString()}'::timestamptz - interval '1 minute',
        ended_at = '${input.now.toISOString()}'::timestamptz + interval '30 minutes';
      update meetings set owner_user_id = '${other}' where id = '${second}';
      insert into meeting_access values ('${second}', '${user}', 'effective', null);
      insert into meeting_access_sources values ('${second}', 'recorder@example.com', '${source}', 'calendar', ${revoked ? "now()" : "null"})`);
    expect((await listLocalRecorderRecordingMeetings({ workspace })).meetings.map((m) => m.meetingId).sort()).toEqual(included ? [first, second] : [first]);
    for (const predicate of await automaticMeetingPredicates()) {
      expect(await sql(`select id from meetings where ${predicate} order by id`)).toEqual(included ? [first, second] : [first]);
    }
  });

  it.each([
    ["unrelated colleague", "participant", null, null, false, false],
    ["calendar participant", "participant", null, null, true, true],
    ["revoked participant", "participant", "now()", null, true, false],
    ["revoked effective grant", "participant", null, "now()", true, false],
    ["manual share", "manual", null, null, true, false],
    ["another workspace", "participant", null, null, true, false],
  ])("rechecks queued alerts for %s", async (name, source, revokedSource, revokedAccess, grant, allowed) => {
    await sql(`update team_memberships set role = 'admin';
      update meetings set owner_user_id = '${other}' where id = '${second}';
      ${name === "another workspace" ? `update meetings set team_id = '${other}' where id = '${second}';` : ""}
      ${grant ? `insert into meeting_access values ('${second}', '${user}', 'effective', ${revokedAccess ?? "null"});
        insert into meeting_access_sources values ('${second}', 'recorder@example.com', '${source}', 'calendar', ${revokedSource ?? "null"});` : ""}
      insert into local_recording_attempts(meeting_id, user_id, device_id_hash, fallback_intent_id_hash, attempt_state, expires_at)
        values ('${second}', '${user}', '${createHash("sha256").update("mac").digest("base64url")}',
          '${createHash("sha256").update("queued").digest("base64url")}', 'notified', now() + interval '1 hour')`);
    let predicate = "";
    const chain = {
      from: () => chain, innerJoin: () => chain,
      where: (condition: SQL) => {
        const query = new PgDialect().sqlToQuery(condition);
        predicate = query.sql.replace(/\$(\d+)/g, (_, i) => literal(query.params[Number(i) - 1]));
        return chain;
      },
      limit: async () => [],
    };
    db.select.mockReturnValue(chain);
    await authorizeLocalRecorderNotification({ ...input, fallbackIntentId: "queued" });
    expect(predicate).not.toBe("");
    expect(await sql(`select meetings.id from meetings join local_recording_attempts on local_recording_attempts.meeting_id = meetings.id where ${predicate}`)).toEqual(allowed ? [second] : []);
  });

  async function automaticMeetingPredicates() {
    const predicates: string[] = [];
    db.insert.mockReturnValue({ values: () => ({ onConflictDoUpdate: async () => undefined }) });
    db.select.mockImplementation(() => {
      const chain = {
        from: () => chain,
        where: (condition: SQL) => {
          const query = new PgDialect().sqlToQuery(condition);
          predicates.push(query.sql.replace(/\$(\d+)/g, (_, i) => literal(query.params[Number(i) - 1])));
          return chain;
        },
        orderBy: () => chain,
        limit: async () => [],
      };
      return chain;
    });
    await pollLocalRecorderAndPrepareFallbacks(input);
    expect(predicates).toHaveLength(2);
    return predicates;
  }

  it("excludes an old recording with no end from idle suggestions while retaining the upcoming event", async () => {
    await sql(`update meetings set status = 'recording', started_at = '${input.now.toISOString()}'::timestamptz - interval '1 day', ended_at = null where id = '${first}';
      update meetings set started_at = '${input.now.toISOString()}'::timestamptz + interval '10 minutes' where id = '${second}'`);
    const query = new PgDialect().sqlToQuery(getLocalRecorderMonitoringWindowCondition(input.now)!);
    const predicate = query.sql.replace(/\$(\d+)/g, (_, i) => literal(query.params[Number(i) - 1]));
    expect(await sql(`select id from meetings where ${predicate} order by started_at`)).toEqual([second]);
  });

  it("ignores a stale cloud replace decision after a local generation commits", async () => {
    await sql(`insert into recordings(id, meeting_id, source, started_at, duration_ms) values ('${first}', '${first}', 'local_recorder', now(), 1000);
      insert into transcript_jobs(meeting_id, recording_id, mode, status) values ('${first}', '${first}', 'replace', 'completed');`);
    await createRecallRecordingTranscription({ meetingId: first, externalRecordingId: "stale-cloud-mode", mode: "replace", durationMs: 1000, startedAt: new Date(input.now.getTime() + 2000) });
    expect(await sql("select mode from transcript_jobs order by created_at")).toEqual(["replace", "append"]);
  });

  it("recovers a lost start response with a stable client request without reassigning", async () => {
    const clientRequestId = randomUUID();
    const initial = await setLocalRecorderRecordingTarget({ ...input, clientRequestId });
    const replay = await setLocalRecorderRecordingTarget({ ...input, clientRequestId });
    expect(replay).toEqual(initial);
    expect(await sql("select count(*) from local_recording_attempts")).toEqual(["1"]);
    await expect(setLocalRecorderRecordingTarget({ ...input, clientRequestId, meetingId: second })).rejects.toThrow("unavailable");
    await finishLocalRecorderRecordingTarget({ ...input, fallbackIntentId: initial.fallbackIntentId });
    await expect(setLocalRecorderRecordingTarget({ ...input, clientRequestId })).rejects.toThrow("unavailable");
  });

  it("replays new meeting creation without another placeholder and seals expired unknown starts", async () => {
    const request = { ...input, meetingId: undefined, title: "Created once", clientRequestId: randomUUID() };
    const initial = await setLocalRecorderRecordingTarget(request);
    expect(await setLocalRecorderRecordingTarget(request)).toEqual(initial);
    expect(await sql("select count(*) from meetings")).toEqual(["3"]);
    await sql("update local_recording_attempts set expires_at = now() - interval '1 day'");
    const recovered = await setLocalRecorderRecordingTarget({ ...input, now: new Date() });
    expect(recovered.fallbackIntentId).not.toBe(initial.fallbackIntentId);
    expect(await getLocalRecorderRecordingTargetStatus({ ...input, fallbackIntentId: initial.fallbackIntentId })).toEqual({ state: "sealed" });
  });

  it("creates, switches repeatedly with the same token and preserves old meeting dates and data", async () => {
    const original = await sql(`select row_to_json(m) from meetings m where id = '${first}'`);
    const started = await setLocalRecorderRecordingTarget(input);
    const switched = await setLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId, meetingId: second });
    const repeated = await setLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId, meetingId: second });
    expect(switched.fallbackIntentId).toBe(started.fallbackIntentId);
    expect(repeated).toEqual(switched);
    expect(await sql(`select row_to_json(m) from meetings m where id = '${first}'`)).toEqual(original);
    const created = await setLocalRecorderRecordingTarget({ ...input, meetingId: undefined, fallbackIntentId: started.fallbackIntentId, title: "New meeting" });
    expect(created.meetingTitle).toBe("New meeting");
    expect(created.startsAt).toBeNull();
    expect(await sql("select count(*) from local_recording_attempts")).toEqual(["1"]);
  });

  it("freezes assignment, allows immediate resume and rejects a late switch", async () => {
    const started = await setLocalRecorderRecordingTarget(input);
    await finishLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId });
    await finishLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId });
    const resumed = await setLocalRecorderRecordingTarget(input);
    expect(resumed.fallbackIntentId).not.toBe(started.fallbackIntentId);
    await expect(setLocalRecorderRecordingTarget({ ...input, meetingId: second, fallbackIntentId: started.fallbackIntentId })).rejects.toThrow("unavailable");
    expect(await sql("select attempt_state from local_recording_attempts order by attempt_state")).toEqual(["sealed", "started"]);
  });

  it("allows exactly one concurrent start and rolls back losing new meeting creation", async () => {
    const results = await Promise.allSettled([
      setLocalRecorderRecordingTarget({ ...input, meetingId: undefined, title: "A" }),
      setLocalRecorderRecordingTarget({ ...input, meetingId: undefined, title: "B" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await sql("select count(*) from meetings")).toEqual(["3"]);
  });

  it("serializes switch versus finish to one frozen destination", async () => {
    const started = await setLocalRecorderRecordingTarget(input);
    const [switchResult, finishResult] = await Promise.allSettled([
      setLocalRecorderRecordingTarget({ ...input, meetingId: second, fallbackIntentId: started.fallbackIntentId }),
      finishLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId }),
    ]);
    expect(finishResult.status).toBe("fulfilled");
    if (finishResult.status === "fulfilled") {
      expect(finishResult.value.meetingId).toBe(switchResult.status === "fulfilled" ? second : first);
      expect(await sql("select meeting_id from local_recording_attempts")).toEqual([finishResult.value.meetingId]);
    }
  });

  it("finishes with a fresh destination after waiting for an uncommitted switch", async () => {
    const started = await setLocalRecorderRecordingTarget(input);
    const deviceHash = createHash("sha256").update(input.deviceId).digest("base64url");
    const switching = spawn("psql", [dsn!, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"], {
      env: { ...psqlEnv, PGAPPNAME: `${schema}_switch` },
    });
    let output = "";
    switching.stdout.on("data", (chunk) => { output += String(chunk); });
    const closed = new Promise<void>((resolve) => { switching.once("close", () => resolve()); });
    let finishing: Promise<unknown> | undefined;
    try {
      // Hold both locks used by a destination switch until finish is demonstrably waiting.
      switching.stdin.write(`set search_path to ${schema};
        begin;
        select pg_advisory_xact_lock(hashtextextended('${user}:${deviceHash}', 0));
        update local_recording_attempts set meeting_id = '${second}' where meeting_id = '${first}';
        \\echo switch-ready
      `);
      await vi.waitFor(() => {
        expect(switching.exitCode).toBeNull();
        expect(output).toContain("switch-ready");
      }, { timeout: 3000, interval: 10 });
      finishing = finishLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId })
        .then((target) => ({ target }), (error: unknown) => ({ error }));
      await vi.waitFor(async () => {
        expect(await sql(`select count(*) from pg_stat_activity
          where application_name = '${schema}' and cardinality(pg_blocking_pids(pid)) > 0`)).toEqual(["1"]);
      }, { timeout: 3000, interval: 10 });
      switching.stdin.end("commit;\n");
      await closed;
      expect(switching.exitCode).toBe(0);
      expect(await finishing).toMatchObject({ target: { meetingId: second } });
      expect(await sql("select meeting_id, attempt_state from local_recording_attempts")).toEqual([`${second}|sealed`]);
    } finally {
      if (switching.exitCode === null) {
        switching.stdin.end("rollback;\n");
        await closed;
      }
      await finishing;
    }
  }, 10000);

  const complete = async (fallbackIntentId: string, observedTarget?: string) => {
    const tokenHash = createHash("sha256").update(fallbackIntentId).digest("base64url");
    const [line] = await sql(`select id, meeting_id, attempt_state, expires_at, claimed_at from local_recording_attempts where fallback_intent_id_hash = '${tokenHash}'`);
    const [id, meetingId, attemptState, expiresAt, claimedAt] = line.split("|");
    const recordingStartedAt = new Date(claimedAt);
    const rows = (data: unknown[]) => {
      const chain = { from: () => chain, innerJoin: () => chain, where: () => chain, limit: async () => data };
      return chain;
    };
    db.select.mockReturnValueOnce(rows([])).mockReturnValueOnce(rows([{ id, meetingId: observedTarget ?? meetingId, attemptState: observedTarget ? "started" : attemptState, expiresAt: new Date(expiresAt) }]));
    return completeLocalRecorderRecordingUpload({ ...input, fallbackIntentId, clientRecordingId: randomUUID(), manifest: {}, recordingStartedAt, recordingStoppedAt: new Date(recordingStartedAt.getTime() + 1000), assets: { computerAudioAssetId: randomUUID(), microphoneAudioAssetId: randomUUID(), synthesizedAudioAssetId: randomUUID(), screenshots: [{ assetId: randomUUID(), timestampMs: 250 }] } });
  };

  it.each(capture.writes)("matches Lean destination and commit guards from $phase", async row => {
    const { fallbackIntentId } = await setLocalRecorderRecordingTarget(input);
    const reset = () => sql(`update local_recording_attempts set attempt_state='${row.phase}', meeting_id='${first}'`);
    const read = () => sql("select attempt_state, meeting_id from local_recording_attempts");
    await reset();
    const moving = setLocalRecorderRecordingTarget({ ...input, fallbackIntentId, meetingId: second });
    if (row.move) await expect(moving).resolves.toMatchObject({ meetingId: second });
    else await expect(moving).rejects.toThrow("unavailable");
    expect(await read()).toEqual([`${row.phase}|${row.move ? second : first}`]);

    await reset();
    const finishing = finishLocalRecorderRecordingTarget({ ...input, fallbackIntentId });
    if (["failed", "notified"].includes(row.phase)) await expect(finishing).rejects.toThrow("unavailable");
    else await expect(finishing).resolves.toMatchObject({ meetingId: first });
    expect(await read()).toEqual([`${row.finish}|${first}`]);

    // Simulate a pre-read of started. Only the transaction sees the current phase and target.
    await reset();
    await expect(complete(fallbackIntentId, second)).rejects.toThrow("no longer available");
    expect(await read()).toEqual([`${row.staleCommit}|${first}`]);
    expect(await sql("select count(*) from media_assets")).toEqual(["0"]);
    const committing = complete(fallbackIntentId, first);
    const accepted = row.phase !== row.commit;
    if (accepted) await expect(committing).resolves.toMatchObject({ meetingId: first });
    else await expect(committing).rejects.toThrow("no longer available");
    expect(await read()).toEqual([`${row.commit}|${first}`]);
    expect(await sql("select meeting_id from local_recordings")).toEqual(accepted ? [first] : []);
  });

  it.each([false, true])("retains capture chronology and media with reversed completion %s", async (reversed) => {
    const a = await setLocalRecorderRecordingTarget(input);
    await finishLocalRecorderRecordingTarget({ ...input, fallbackIntentId: a.fallbackIntentId });
    const b = await setLocalRecorderRecordingTarget({ ...input, now: new Date(input.now.getTime() + 1000) });
    expect(await sql("select count(*) from local_recording_attempts where attempt_state = 'started'")).toEqual(["1"]);
    await finishLocalRecorderRecordingTarget({ ...input, fallbackIntentId: b.fallbackIntentId });
    const completionOrder = reversed ? [b, a] : [a, b];
    const firstCompleted = await complete(completionOrder[0].fallbackIntentId);
    expect(await finalizeMeetingTranscriptGeneration(first, new Date())).toBe(false);
    expect(await sql(`select status from meetings where id = '${first}'`)).toEqual(["processing"]);
    if (reversed) await sql(`
      update transcript_jobs set recording_offset_ms = 0, status = 'completed';
      insert into transcript_segments(job_id, start_ms, end_ms, text, translated_text)
      select id, 50, 100, 'B edited', 'B translated' from transcript_jobs;
    `);
    const secondCompleted = await complete(completionOrder[1].fallbackIntentId);
    if (reversed) {
      expect(await sql("select start_ms, text, translated_text from transcript_segments")).toEqual(["1050|B edited|B translated"]);
      await sql(`update transcript_jobs set status = 'failed' where recording_id = '${secondCompleted.localRecordingId}'`);
      expect(await sql("select start_ms from transcript_segments")).toEqual(["1050"]);
    }
    expect(await sql("select id from recordings order by started_at")).toEqual(reversed
      ? [secondCompleted.localRecordingId, firstCompleted.localRecordingId]
      : [firstCompleted.localRecordingId, secondCompleted.localRecordingId]);
    expect(await sql("select count(*) from media_assets")).toEqual(["8"]);
    expect(await sql("select count(*) from media_assets image join recordings recording on recording.id = image.recording_id where image.type = 'screenshot' and image.timestamp_ms = 250 and image.captured_at = recording.started_at + interval '250 milliseconds'")).toEqual(["2"]);
    expect(await sql("select count(*) from recordings")).toEqual(["2"]);
    expect(await sql("select count(*) from local_recordings where is_primary")).toEqual(["1"]);
    expect(await sql("select mode from transcript_jobs order by created_at")).toEqual(["replace", "append"]);
    await sql("update transcript_jobs set status = 'completed'");
    expect(await finalizeMeetingTranscriptGeneration(first, new Date())).toBe(true);
  });

  it("rebases completed SDK transcript when an earlier SDK capture is queued, preserving generation and retries", async () => {
    const later = await createRecallRecordingTranscription({ meetingId: first, externalRecordingId: "sdk-b", mode: "append", startedAt: new Date("2026-10-30T12:10:00Z"), durationMs: 20000 });
    await sql(`update transcript_jobs set status = 'completed', recording_offset_ms = 0;
      insert into transcript_segments(job_id, start_ms, end_ms, text, translated_text) values ('${later.transcriptJobId}', 50, 100, 'SDK B edited', 'SDK B translated');`);
    const earlier = await createRecallRecordingTranscription({ meetingId: first, externalRecordingId: "sdk-a", mode: "append", startedAt: new Date("2026-10-30T12:00:00Z"), durationMs: 600000 });
    expect(await sql("select start_ms, text, translated_text from transcript_segments")).toEqual(["600050|SDK B edited|SDK B translated"]);
    expect(await sql("select mode, status from transcript_jobs order by created_at")).toEqual(["replace|completed", "append|queued"]);
    await sql(`update meetings set status = 'processing' where id = '${first}'`);
    expect(await finalizeMeetingTranscriptGeneration(first, new Date())).toBe(false);
    await sql(`update transcript_jobs set status = 'failed' where id = '${earlier.transcriptJobId}'`);
    const replay = await createRecallRecordingTranscription({ meetingId: first, externalRecordingId: "sdk-b", mode: "append" });
    expect(replay).toMatchObject({ transcriptJobId: later.transcriptJobId, shouldQueue: false });
    expect(await sql("select start_ms from transcript_segments")).toEqual(["600050"]);
    expect(await finalizeMeetingTranscriptGeneration(first, new Date())).toBe(false);
    expect(await sql(`select status from meetings where id = '${first}'`)).toEqual(["failed"]);
    expect(await sql("select count(*) from recordings")).toEqual(["2"]);
  });

  it("resolves SDK completion through the reassigned attempt and freezes it", async () => {
    const started = await setLocalRecorderRecordingTarget(input);
    await setLocalRecorderRecordingTarget({ ...input, meetingId: second, fallbackIntentId: started.fallbackIntentId });
    expect(await resolveLocalRecorderSdkMeeting(started.fallbackIntentId)).toBe(second);
    expect(await resolveLocalRecorderSdkMeeting(started.fallbackIntentId)).toBe(second);
    await expect(setLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId })).rejects.toThrow("unavailable");
    expect(await sql("select attempt_state from local_recording_attempts")).toEqual(["sealed"]);
  });

  it.each(capture.sdk)("matches Lean SDK writes from $phase with fallback=$fallback", async row => {
    const { fallbackIntentId } = await setLocalRecorderRecordingTarget(input);
    const reset = () => sql(`update local_recording_attempts set attempt_state='${row.phase}',
      notification_state='${row.fallback ? "recall_sdk_fallback" : "manual"}'`);
    const phase = () => sql("select attempt_state from local_recording_attempts");
    await reset();
    await resolveLocalRecorderSdkMeeting(fallbackIntentId);
    expect(await phase()).toEqual([row.seal]);
    for (const result of ["completed", "failed"] as const) {
      await reset();
      await markLocalRecorderSdkIntentTerminal(fallbackIntentId, result);
      expect(await phase()).toEqual([result === "completed" ? row.success : row.failure]);
    }
  });

  it("reports monotonic SDK upload state only within the paired identity", async () => {
    const started = await setLocalRecorderRecordingTarget(input);
    const statusInput = { ...input, fallbackIntentId: started.fallbackIntentId };
    await resolveLocalRecorderSdkMeeting(started.fallbackIntentId);
    expect(await getLocalRecorderRecordingTargetStatus(statusInput)).toEqual({ state: "sealed" });
    await markLocalRecorderSdkIntentTerminal(started.fallbackIntentId, "completed");
    await markLocalRecorderSdkIntentTerminal(started.fallbackIntentId, "failed");
    expect(await resolveLocalRecorderSdkMeeting(started.fallbackIntentId)).toBe(first);
    expect(await getLocalRecorderRecordingTargetStatus(statusInput)).toEqual({ state: "completed" });
    await expect(getLocalRecorderRecordingTargetStatus({ ...statusInput, deviceId: "another" })).rejects.toThrow("unavailable");
    await expect(getLocalRecorderRecordingTargetStatus({ ...statusInput, workspace: { ...workspace, userId: other } })).rejects.toThrow("unavailable");
    await expect(getLocalRecorderRecordingTargetStatus({ ...statusInput, workspace: { ...workspace, teamId: other } })).rejects.toThrow("unavailable");
  });

  it.each(["sealed", "completed"])("cannot reopen %s through a claim that read the old active state", async (state) => {
    const started = await setLocalRecorderRecordingTarget(input);
    const [id] = await sql("select id from local_recording_attempts");
    await finishLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId });
    if (state === "completed") await sql("update local_recording_attempts set attempt_state = 'completed'");
    const rows = (data: unknown[]) => {
      const chain = { from: () => chain, innerJoin: () => chain, where: () => chain, limit: async () => data };
      return chain;
    };
    db.select.mockReturnValueOnce(rows([{
      id, meetingId: first, attemptState: "started", hasPendingOrCompletedTranscriptJob: false,
      expiresAt: new Date(input.now.getTime() + 60_000), startedAt: new Date(input.now.getTime() - 5 * 60_000), endedAt: null,
      meetingUrl: "https://meet.google.com/abc-defg-hij", recallAudioAsset: false, recallRecordingId: null, status: "scheduled", title: "First",
    }])).mockReturnValueOnce(rows([]));
    await expect(claimLocalRecorderIntent({ ...input, fallbackIntentId: started.fallbackIntentId })).resolves.toEqual({ claimed: false, reason: "expired_or_missing" });
    expect(await sql("select attempt_state from local_recording_attempts")).toEqual([state]);
    await expect(setLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId, meetingId: second })).rejects.toThrow("unavailable");
  });

  it("identifies undated records and explains recording conflicts in the picker", async () => {
    await sql(`update meetings set started_at = null, created_at = '2026-10-29T14:30:00Z' where id = '${first}';
      update meetings set status = 'recording', recall_bot_id = 'bot' where id = '${second}'`);
    const started = await setLocalRecorderRecordingTarget(input);
    let inventory = await listLocalRecorderRecordingMeetings({ workspace });
    expect(inventory.meetings.find((item) => item.meetingId === first)).toMatchObject({
      startsAt: null, createdAt: expect.stringContaining("2026-10-29"), unavailableReason: "Another recording is using this meeting",
    });
    expect(inventory.meetings.find((item) => item.meetingId === second)?.unavailableReason).toBe("Meeting bot is recording");
    await finishLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId });
    inventory = await listLocalRecorderRecordingMeetings({ workspace });
    expect(inventory.meetings.find((item) => item.meetingId === first)?.unavailableReason).toBeNull();
  });

  it("does not grant write access to another member and rejects foreign device, cancelled and completed attempts", async () => {
    await sql(`update meetings set owner_user_id = '${other}' where id = '${second}'`);
    const inventory = await listLocalRecorderRecordingMeetings({ workspace, query: "" });
    expect(inventory.meetings.map((item) => item.meetingId)).toEqual([first]);
    await expect(setLocalRecorderRecordingTarget({ ...input, meetingId: second })).rejects.toThrow("unavailable");
    const started = await setLocalRecorderRecordingTarget(input);
    await expect(setLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId, deviceId: "other" })).rejects.toThrow("unavailable");
    await sql(`update local_recording_attempts set attempt_state = 'completed'`);
    await expect(setLocalRecorderRecordingTarget({ ...input, fallbackIntentId: started.fallbackIntentId })).rejects.toThrow("unavailable");
    await sql(`update meetings set status = 'cancelled' where id = '${first}'`);
    await expect(setLocalRecorderRecordingTarget(input)).rejects.toThrow("unavailable");
  });
});
