import { sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db/client";
import { createReadUrl } from "@/lib/r2";

export function archiveKey(id: string, kind: string) {
  return `recall/${z.uuid().parse(id)}/${kind}`;
}

// Only sign files indexed against the authorized meeting and exact recording part.
export async function archivedRecordingUrls(meetingId: string, id?: string | null) {
  if (!id || !z.uuid().safeParse(id).success) return null;
  const video = archiveKey(id, "video_mixed");
  const events = archiveKey(id, "participant_events");
  const { rows } = await db.execute<{ object_key: string; captured_at: string }>(sql`
    select object_key, captured_at from media_assets
    where meeting_id = ${meetingId}::uuid and source = 'recall' and type = 'recall_archive'
      and object_key in (${video}, ${events})
  `);
  const recording = rows.find(row => row.object_key === video);
  if (!recording) return null;
  return {
    recordingStartedAt: recording.captured_at,
    videoUrl: await createReadUrl({ key: video }),
    participantEventsUrl: rows.some(row => row.object_key === events)
      ? await createReadUrl({ key: events }) : null,
  };
}
