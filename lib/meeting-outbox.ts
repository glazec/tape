import { sql } from "drizzle-orm";

import { db } from "@/db/client";
import { inngest } from "@/inngest/client";
import { getActiveTranscriptText } from "@/lib/active-transcript-text";
import { deleteMeetingMediaObjects, type StoredAsset } from "@/lib/meeting-media-cleanup";
import { markMeetingTranslationCompleted, markMeetingTranslationQueued } from "@/lib/meeting-translation-jobs";
import { shouldAutoTranslateTranscript, type TranslationLanguage } from "@/lib/meeting-translation-language";
import { getMeetingTranslationLanguage } from "@/lib/team-configuration";
import { deleteScheduledRecallBot } from "@/lib/vendors/recall";

type Task = { id: string; meeting_id: string; attempts: number } & (
  | { kind: "retire_bot"; bot_id: string }
  | { kind: "delete_media"; assets: StoredAsset[] }
  | { kind: "enrich_transcript"; job_id: string; translation_plan: {
      translationLanguage: TranslationLanguage; translateTranscript: boolean;
    } | null }
);

async function deliver(task: Task) {
  const meetingId = task.meeting_id;
  if (task.kind === "delete_media") {
    return deleteMeetingMediaObjects(meetingId, task.assets);
  }
  if (task.kind === "retire_bot") {
    const { rows } = await db.execute(sql`
      select 1 from meetings where recall_bot_id = ${task.bot_id} limit 1
    `);
    if (!rows.length) await deleteScheduledRecallBot({ botId: task.bot_id });
    return;
  }

  const transcriptJobId = task.job_id;
  const { rows } = await db.execute(sql`
    select 1 from meetings m where m.id = ${meetingId}::uuid and m.status = 'ready'
      and ${transcriptJobId}::uuid in (select app_private.speaker_current_jobs(m.id))
  `);
  if (!rows.length) return; // Superseded, failed or removed.
  // If the provider acknowledged a send but the response was lost, repeat
  // the identical event without moving an already translated meeting to queued.
  let plan = task.translation_plan;
  if (!plan) {
    const [translationLanguage, text] = await Promise.all([
      getMeetingTranslationLanguage(meetingId), getActiveTranscriptText(meetingId),
    ]);
    const translateTranscript = shouldAutoTranslateTranscript(text, translationLanguage);
    if (translateTranscript) {
      await markMeetingTranslationQueued(meetingId, transcriptJobId);
    } else {
      await markMeetingTranslationCompleted(meetingId, translationLanguage, transcriptJobId);
    }
    plan = { translateTranscript, translationLanguage };
    const saved = await db.execute(sql`
      update app_private.meeting_outbox set translation_plan = ${JSON.stringify(plan)}::jsonb
      where id = ${task.id}::uuid and attempts = ${task.attempts} returning id
    `);
    if (!saved.rows.length) return;
  }
  await inngest.send({
    id: `transcript-enrichment:${transcriptJobId}`,
    name: "meeting/enrich.transcript",
    data: { meetingId, transcriptJobId, sendCompletionEmail: true, ...plan },
  });
}

// Claim in a single statement. Never hold a transaction across provider calls.
// The attempt number fences a worker that resumes after its lease expired.
export async function deliverMeetingTasks(scope?: { meetingId: string; transcriptJobId?: string }) {
  const { rows } = await db.execute<Task>(sql`
    with pending as (
      select o.id from app_private.meeting_outbox o
      where o.due_at <= now()
        ${scope ? sql`and o.meeting_id = ${scope.meetingId}::uuid
          and o.job_id is not distinct from ${scope.transcriptJobId ?? null}::uuid` : sql``}
        and (o.job_id is null or not exists (
          select 1 from meetings m where m.id = o.meeting_id and m.status = 'processing'
        ))
      order by o.due_at, o.id limit 10 for update skip locked
    )
    update app_private.meeting_outbox o
    set due_at = now() + interval '5 minutes', attempts = attempts + 1
    from pending where o.id = pending.id returning o.*
  `);
  let deferred = 0;
  await Promise.all(rows.map(async (task) => {
    const currentAttemptCondition = sql`id = ${task.id}::uuid and attempts = ${task.attempts}`;
    try {
      await deliver(task);
      await db.execute(sql`delete from app_private.meeting_outbox where ${currentAttemptCondition}`);
    } catch (error) {
      deferred++;
      console.error("Meeting delivery deferred", task.kind, task.id, task.attempts,
        error instanceof Error ? error.name : "unknown");
      await db.execute(sql`
        update app_private.meeting_outbox
        set due_at = now() + interval '30 seconds' * (1 << least(attempts - 1, 6))
        where ${currentAttemptCondition}
      `);
    }
  }));
  return { claimed: rows.length, deferred };
}
