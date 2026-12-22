import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db/client";
import { archiveKey } from "@/lib/recording-archive";
import { createR2Client, parseR2Env } from "@/lib/r2";
import { retrieveRecallRecording } from "@/lib/vendors/recall";

const kinds = {
  video_mixed: "video/mp4",
  audio_mixed: "application/octet-stream",
  participants: "application/json",
  meeting_metadata: "application/json",
  participant_events: "application/json",
  speaker_timeline: "application/json",
} as const;
type Kind = keyof typeof kinds;

const recordingSchema = z.object({
  id: z.uuid(),
  started_at: z.iso.datetime({ offset: true }),
  status: z.object({ code: z.string() }),
  media_shortcuts: z.record(z.string(), z.object({
    data: z.record(z.string(), z.unknown()).nullish(),
  }).nullish()),
});

export function recordingFiles(input: unknown, id: string) {
  const recording = recordingSchema.parse(input);
  if (recording.id !== id || recording.status.code !== "done") {
    throw new Error("Recording is not complete");
  }
  const media = recording.media_shortcuts;
  const files = (Object.keys(kinds) as Kind[]).flatMap(kind => {
    if (kind === "meeting_metadata") return [];
    const value = kind === "video_mixed" || kind === "audio_mixed"
      ? media[kind]?.data?.download_url
      : media.participant_events?.data?.[`${kind}_download_url`];
    if (!value) return [];
    const url = new URL(z.string().parse(value));
    if (url.protocol !== "https:" || url.username || url.password ||
        !(url.hostname.endsWith(".recall.ai") ||
          /^(?:[a-z0-9-]+-)?recallai-production-bot-data\.s3\.amazonaws\.com$/.test(url.hostname))) {
      throw new Error("Unexpected recording source");
    }
    return [{ kind, url }];
  });
  if (!files.some(file => file.kind === "video_mixed") ||
      !files.some(file => file.kind === "participant_events")) {
    throw new Error("Recording media is incomplete");
  }
  return { files, startedAt: recording.started_at, metadata: media.meeting_metadata?.data };
}

export type VerifiedFile = { kind: Kind; size: number; hash: string };

// Keep large recordings off the JS heap. A retry verifies any preexisting object
// against the original before it can become visible to the meeting.
async function copyFile(id: string, kind: Kind, input: URL | Response): Promise<VerifiedFile> {
  const client = createR2Client();
  const params = { Bucket: parseR2Env(process.env).R2_BUCKET, Key: archiveKey(id, kind) };
  const dir = await mkdtemp(join(tmpdir(), "tape-archive-"));
  const path = join(dir, "media");
  try {
    const source = input instanceof Response ? input : await fetch(input, { redirect: "error", signal: AbortSignal.timeout(600_000) });
    if (source.status !== 200 || !source.body) throw new Error("Recording download failed");
    const sha = createHash("sha256");
    const md5 = createHash("md5");
    let size = 0;
    const reader = source.body.getReader();
    await pipeline(async function* () {
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        size += chunk.length;
        sha.update(chunk);
        md5.update(chunk);
        yield chunk;
      }
    }, createWriteStream(path, { mode: 0o600 }));
    const length = source.headers.get("content-length");
    if (!size || (length && !source.headers.has("content-encoding") && size !== Number(length))) {
      throw new Error("Incomplete recording download");
    }
    const hash = sha.digest("hex");
    try {
      await client.send(new PutObjectCommand({
        ...params, Body: createReadStream(path), ContentLength: size,
        ContentType: kinds[kind], ContentMD5: md5.digest("base64"),
        Metadata: { sha256: hash }, IfNoneMatch: "*",
      }));
    } catch (error) {
      if (!(error instanceof Error && error.name === "PreconditionFailed")) throw error;
    }
    const stored = await client.send(new GetObjectCommand(params));
    if (!(stored.Body instanceof Readable)) throw new Error("Missing archived recording");
    const check = createHash("sha256");
    for await (const chunk of stored.Body) check.update(chunk);
    if (stored.ContentLength !== size || check.digest("hex") !== hash) {
      throw new Error("Archived recording checksum mismatch");
    }
    return { kind, size, hash };
  } finally {
    client.destroy();
    await rm(dir, { recursive: true, force: true });
  }
}

// Serialize each short database write with meeting deletion, never the transfer.
function recordingOwner(id: string) {
  return sql`
    with owners as (
      select meeting_id from recordings where source = 'recall' and external_id = ${id}
      union select id from meetings where recall_recording_id = ${id}
    )
    select m.id from meetings m join owners o on o.meeting_id = m.id
    where (select count(*) from owners) = 1 for key share of m
  `;
}

export async function indexRecordingFiles(id: string, startedAt: string, files: VerifiedFile[]) {
  const bucket = parseR2Env(process.env).R2_BUCKET;
  const assets = files.map(({ kind, size, hash }) => ({
    key: archiveKey(id, kind), mime: kinds[kind], size: size <= 2147483647 ? size : null, hash,
  }));
  // Move verified keys out of the private manifest and into the deletion
  // trigger's normal media index in the same transaction.
  const result = await db.execute(sql`
    with target as (${recordingOwner(id)}), files as (
      select * from jsonb_to_recordset(${JSON.stringify(assets)}::jsonb)
        as f(key text, mime text, size integer, hash text)
    ), cleared as (
      delete from app_private.pending_archive_files p using target m, files f
      where p.meeting_id = m.id and p.bucket = ${bucket} and p.object_key = f.key
    )
    insert into media_assets (meeting_id, recording_id, source, type, bucket, object_key,
                              mime_type, file_size_bytes, checksum, captured_at)
    select m.id, r.id, 'recall', 'recall_archive', ${bucket}, f.key, f.mime, f.size, f.hash, ${startedAt}::timestamptz
    from target m
    left join recordings r on r.meeting_id = m.id and r.source = 'recall' and r.external_id = ${id}
    cross join files f
    on conflict (bucket, object_key) do nothing returning id
  `);
  return result.rows.length;
}

export async function archiveRecording(id: string) {
  const { files, startedAt, metadata } = recordingFiles(await retrieveRecallRecording(id), id);
  const inputs: { kind: Kind; url: URL | Response }[] = files;
  if (metadata) inputs.push({ kind: "meeting_metadata", url: Response.json(metadata) });
  const keys = inputs.map(file => archiveKey(id, file.kind));
  const { rows } = await db.execute(sql`
    with target as (${recordingOwner(id)}), staged as (
      insert into app_private.pending_archive_files (meeting_id, bucket, object_key)
      select id, ${parseR2Env(process.env).R2_BUCKET}, key from target
      cross join jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) as keys(key)
      on conflict do nothing
    )
    select id from target
  `);
  if (!rows.length) return 0;
  const verified = [];
  for (const file of inputs) verified.push(await copyFile(id, file.kind, file.url));
  return indexRecordingFiles(id, startedAt, verified);
}

export async function pendingRecordingArchives() {
  // This single-concurrency scan runs after earlier transfers have stopped.
  // Replace the lease so a previous cleanup cannot acknowledge the new keys.
  await db.execute(sql`
    with abandoned as (
      delete from app_private.pending_archive_files p
      where not exists (select 1 from meetings m where m.id = p.meeting_id)
      returning meeting_id, bucket, object_key
    )
    insert into app_private.meeting_outbox as task (meeting_id, kind, assets)
    select meeting_id, 'delete_media',
      jsonb_agg(jsonb_build_object('bucket', bucket, 'objectKey', object_key))
    from abandoned group by meeting_id
    on conflict (meeting_id, kind) do update set
      id = gen_random_uuid(), assets = task.assets || excluded.assets, due_at = now(), attempts = 0
  `);
  const { rows } = await db.execute<{ id: string }>(sql`
    with recent as (
      select external_id as id from recordings
      where source = 'recall' and created_at > now() - interval '8 days'
      union select recall_recording_id from meetings
      where updated_at > now() - interval '8 days' and status <> 'recording'
    )
    select id from recent where id is not null and not exists (
      select 1 from media_assets a where a.type = 'recall_archive'
        and a.object_key = 'recall/' || recent.id || '/video_mixed'
    )
  `);
  return rows;
}
