import { sql } from "drizzle-orm";
import { db, readMeetingResearch } from "@/db/client";
import { getComposedMeetingForFollowup } from "@/lib/meeting-composition";
import { getCurrentMeetingFollowup, getFollowupSourceHash } from "@/lib/meeting-followup-source";
import { getMeetingOwnerWorkspace } from "@/lib/meeting-followup-generation";
import { listEligibleMeetingParticipantEmails } from "@/lib/meeting-participant-access";
import { sendResendEmail } from "@/lib/vendors/resend";

async function deliverResearch(meetingId: string, sourceHash: string) {
  const owner = await getMeetingOwnerWorkspace(meetingId);
  if (!owner || owner.userId !== process.env.CAPY_RESEARCH_OWNER_ID) return "skipped";
  const meeting = await getComposedMeetingForFollowup(owner, meetingId);
  if (!meeting || getFollowupSourceHash(meeting) !== sourceHash) return "skipped";
  const current = getCurrentMeetingFollowup(meeting);
  if (!current) return "skipped";
  const rows = await readMeetingResearch(meetingId, sourceHash);
  const questions = [...new Set(current.research.map(item => item.question))].slice(0, 3)
    .filter(question => !rows.some(row => row.question === question && row.manual));
  if (!questions.length) return "skipped";
  const items = questions.map(question => rows.find(row => row.question === question));
  if (items.some(row => !row || !["completed", "incomplete", "failed"].includes(row.status))) return;

  const { rows: [account] } = await db.execute<{ email: string }>(sql`
    select lower(trim(email)) as email from users where id = ${owner.userId}
  `);
  if (!account) return "skipped";
  const ownerEmail = account.email;
  const participants = await listEligibleMeetingParticipantEmails({
    meetingId, teamId: owner.teamId, ownerEmail, includeCalendar: true,
  });
  const candidates = [...new Set([ownerEmail, ...participants])].sort();
  const { rows: members } = await db.execute<{ id: string; email: string }>(sql`
    select distinct u.id, lower(trim(u.email)) as email from users u
    join team_memberships m on m.user_id = u.id
    join allowed_domains d on d.team_id = m.team_id
      and lower(trim(d.domain)) = split_part(lower(trim(u.email)), '@', 2)
    where m.team_id = ${owner.teamId} and m.role <> 'external'
      and lower(trim(u.email)) in ${candidates}
    order by email
  `);
  if (!members.some(m => m.id === owner.userId && m.email === ownerEmail)) return "skipped";
  const bcc: string[] = [];
  for (const member of members) {
    if (member.id === owner.userId) continue;
    const reader = await getComposedMeetingForFollowup({
      userId: member.id, teamId: owner.teamId, domain: member.email.split("@")[1],
    }, meetingId);
    if (reader && getFollowupSourceHash(reader) === sourceHash && getCurrentMeetingFollowup(reader)) {
      bcc.push(member.email);
    }
  }

  const url = new URL(`/meetings/${meetingId}#research`, process.env.NEXT_PUBLIC_APP_URL);
  const text = items.map((item, i) => {
    const answer = item?.status === "completed" ? item.answer
      : item?.status === "incomplete" ? "Needs more information" : "Research failed";
    return `${i + 1}. ${questions[i]}\n${answer}`;
  }).join("\n\n");
  return sendResendEmail({
    from: process.env.MEETING_EMAIL_FROM?.trim() || "Tape <tape@inevitable.tech>",
    to: [ownerEmail], ...(bcc.length ? { bcc } : {}),
    subject: `Research · ${meeting.title.replace(/[\r\n]/g, " ")}`,
    text: `${text}\n\nView full reports in Tape\n${url}`,
    attachments: [],
  }, `meeting-research/${meetingId}/${sourceHash}`);
}

export async function sendReadyResearchEmails() {
  if (!process.env.RESEND_API_KEY || !process.env.CAPY_RESEARCH_OWNER_ID || !process.env.NEXT_PUBLIC_APP_URL) return;
  // One cron worker. Stop automatic retries before the provider's 24 hour deduplication window ends.
  const { rows } = await db.execute<{ meeting_id: string; source_hash: string }>(sql`
    select meeting_id, source_hash from app_private.meeting_research
    where email_result is null
    group by meeting_id, source_hash
    having bool_and(status in ('completed','incomplete','failed'))
      and coalesce(min(email_started_at), now()) > now() - interval '23 hours'
    order by max(checked_at) limit 5
  `);
  for (const row of rows) {
    await db.execute(sql`
      update app_private.meeting_research set email_started_at = now()
      where meeting_id = ${row.meeting_id} and source_hash = ${row.source_hash} and email_result is null and email_started_at is null
    `);
    const result = await deliverResearch(row.meeting_id, row.source_hash);
    if (result) await db.execute(sql`
      update app_private.meeting_research set email_result = ${result}
      where meeting_id = ${row.meeting_id} and source_hash = ${row.source_hash} and email_result is null
    `);
  }
}
