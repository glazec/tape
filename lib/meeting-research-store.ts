import { sql } from "drizzle-orm";
import { db } from "@/db/client";

export async function queueResearch(meetingId: string, sourceHash: string, question: string, requestId: string) {
  const { rows } = await db.execute(sql`
    insert into app_private.meeting_research as r (meeting_id, source_hash, question, request_id, status)
    values (${meetingId}, ${sourceHash}, ${question}, ${requestId}, 'queued')
    on conflict (request_id) do update set checked_at = now()
    where r.status = 'queued'
    returning request_id
  `);
  return rows.length > 0;
}

export async function recordResearchThread(requestId: string, threadId: string) {
  await db.execute(sql`
    update app_private.meeting_research set thread_id = ${threadId}, status = 'working', checked_at = now()
    where request_id = ${requestId} and status = 'queued'
  `);
}

export async function pendingResearch() {
  const { rows } = await db.execute<{ request_id: string; thread_id: string | null; expired: boolean }>(sql`
    with due as (
      select request_id from app_private.meeting_research
      where (status in ('working','waiting') and checked_at < now() - interval '15 seconds')
         or (status = 'queued' and checked_at < now() - interval '15 minutes')
      order by checked_at limit 12 for update skip locked
    )
    update app_private.meeting_research r set checked_at = now()
    from due where r.request_id = due.request_id
    returning r.request_id, r.thread_id, r.thread_id is null or r.started_at < now() - interval '24 hours' as expired
  `);
  return rows;
}

export async function saveResearch(requestId: string, result: {
  status: "working" | "waiting" | "completed" | "failed" | "incomplete";
  answer?: string;
  report?: string;
}) {
  await db.execute(sql`
    update app_private.meeting_research set status = ${result.status}, checked_at = now(),
      pending_folder_id = ${result.status === "completed" && result.report ? process.env.CAPY_RESEARCH_FOLDER_ID || null : null},
      answer = ${result.answer ?? null}, report = ${result.report ?? null}
    where request_id = ${requestId} and status in ('working','waiting','queued')
  `);
}

export async function pendingResearchFiling(folderId: string) {
  const { rows } = await db.execute<{ thread_id: string }>(sql`
    with due as (
      select request_id from app_private.meeting_research
      where pending_folder_id = ${folderId} and thread_id is not null and status = 'completed'
      order by checked_at limit 12 for update skip locked
    )
    update app_private.meeting_research r set checked_at = now()
    from due where r.request_id = due.request_id
    returning r.thread_id
  `);
  return rows.map(row => row.thread_id);
}

export async function confirmResearchFiling(folderId: string, threadIds: string[]) {
  await db.execute(sql`
    update app_private.meeting_research set pending_folder_id = null
    where pending_folder_id = ${folderId} and thread_id in ${threadIds}
  `);
}
