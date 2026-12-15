import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { db } from "@/db/client";
import { meetings, transcriptJobs, transcriptSegments, users } from "@/db/schema";
import { attachSpeakerIdentities } from "@/lib/speaker-identity";
import { currentGenerationJobIdsSubquery } from "@/lib/current-transcript-job";
import type { MeetingEmail, MeetingEmailSegment } from "@/lib/meeting-email";
import { listEligibleMeetingParticipantEmails } from "@/lib/meeting-participant-access";

export type PreparedMeetingEmail = NonNullable<typeof transcriptJobs.$inferSelect.completionEmailPayload> & { preparedAt: string };
export type MeetingEmailSnapshot = {
  action: "ready";
  meetingId: string;
  anchorId: string;
  jobIds: string[];
  title: string;
  recipientEmail: string;
  ownerInternal: boolean;
  recipientEmails: string[];
  segments: MeetingEmailSegment[];
  delivery: PreparedMeetingEmail | null;
};

export async function loadMeetingEmailSnapshot(input: {
  meetingId: string;
  transcriptJobId?: string;
  eventTimestamp?: number;
}): Promise<MeetingEmailSnapshot | { action: "waiting" } | { action: "skipped"; reason: string }> {
  const [meeting] = await db.select({
    title: meetings.title, recipientEmail: users.email, teamId: meetings.teamId, userId: meetings.ownerUserId,
    ownerInternal: sql<boolean>`exists (
      select 1 from team_memberships member
      join allowed_domains domain on domain.team_id = member.team_id
      where member.team_id = ${meetings.teamId} and member.user_id = ${meetings.ownerUserId}
        and member.role <> 'external' and lower(trim(domain.domain)) = split_part(lower(trim(${users.email})), '@', 2)
    )`,
  })
    .from(meetings).innerJoin(users, eq(meetings.ownerUserId, users.id))
    .where(eq(meetings.id, input.meetingId)).limit(1);
  if (!meeting) return { action: "skipped", reason: "meeting_deleted" };

  const jobs = await db.select({
    id: transcriptJobs.id, status: transcriptJobs.status, mode: transcriptJobs.mode,
    createdAt: transcriptJobs.createdAt,
    payload: transcriptJobs.completionEmailPayload,
    preparedAt: transcriptJobs.completionEmailPreparedAt,
    sentAt: transcriptJobs.completionEmailSentAt,
  }).from(transcriptJobs).where(and(
    eq(transcriptJobs.meetingId, input.meetingId),
    inArray(transcriptJobs.id, currentGenerationJobIdsSubquery(input.meetingId)),
  )).orderBy(asc(transcriptJobs.createdAt), asc(transcriptJobs.id));
  const anchor = jobs[0];
  if (!anchor || (input.transcriptJobId && !jobs.some((job) => job.id === input.transcriptJobId)) ||
    (!input.transcriptJobId && input.eventTimestamp && jobs.some((job) => job.mode === "replace" && job.createdAt.getTime() > input.eventTimestamp!))) {
    return { action: "skipped", reason: "transcript_superseded" };
  }
  if (anchor.sentAt) return { action: "skipped", reason: "already_sent" };
  if (jobs.some((job) => job.status === "failed")) return { action: "skipped", reason: "transcription_failed" };
  if (jobs.some((job) => job.status !== "completed")) return { action: "waiting" };

  const jobIds = jobs.map((job) => job.id);
  const segments = await db.select({
    id: transcriptSegments.id, meetingSpeakerId: transcriptSegments.meetingSpeakerId,
    startMs: transcriptSegments.startMs, speaker: transcriptSegments.speaker, text: transcriptSegments.text,
  }).from(transcriptSegments).where(and(
    eq(transcriptSegments.meetingId, input.meetingId), inArray(transcriptSegments.jobId, jobIds),
  )).orderBy(asc(transcriptSegments.startMs), asc(transcriptSegments.endMs), asc(transcriptSegments.id));
  if (segments.length === 0) return { action: "skipped", reason: "empty_transcript" };
  const participantEmails = await listEligibleMeetingParticipantEmails({
    meetingId: input.meetingId,
    teamId: meeting.teamId,
    ownerEmail: meeting.recipientEmail,
    includeCalendar: true,
  });
  return {
    action: "ready", meetingId: input.meetingId, anchorId: anchor.id, jobIds,
    title: meeting.title, recipientEmail: meeting.recipientEmail, ownerInternal: meeting.ownerInternal,
    recipientEmails: [meeting.recipientEmail, ...participantEmails.sort()],
    segments: (await attachSpeakerIdentities(input.meetingId, segments, { workspace: meeting })).map(({ startMs, speaker, text }) => ({ startMs, speaker, text })),
    delivery: anchor.payload && anchor.preparedAt
      ? { ...anchor.payload, preparedAt: anchor.preparedAt.toISOString() } : null,
  };
}

export async function isMeetingEmailCurrent(snapshot: MeetingEmailSnapshot) {
  const current = await loadMeetingEmailSnapshot({ meetingId: snapshot.meetingId, transcriptJobId: snapshot.anchorId });
  return current.action === "ready" && current.recipientEmail === snapshot.recipientEmail &&
    current.jobIds.join(",") === snapshot.jobIds.join(",");
}

// Check the whole generation at the write, including newly queued parts.
function unchangedRecording(snapshot: MeetingEmailSnapshot) {
  return and(
    eq(transcriptJobs.id, snapshot.anchorId),
    isNull(transcriptJobs.completionEmailSentAt),
    sql`(select jsonb_agg(part.id order by part.created_at, part.id)
        from transcript_jobs part
        where part.id in ${currentGenerationJobIdsSubquery(snapshot.meetingId)}
        having bool_and(part.status = 'completed')
      ) = ${JSON.stringify(snapshot.jobIds)}::jsonb`,
  );
}

export async function prepareMeetingEmail(snapshot: MeetingEmailSnapshot, payload: MeetingEmail): Promise<PreparedMeetingEmail | null> {
  if (!await isMeetingEmailCurrent(snapshot)) return null;
  const stored = transcriptJobs.completionEmailPayload;
  const previousRecipients = snapshot.delivery?.recipientEmails;
  const recipientEmails = previousRecipients
    ? snapshot.recipientEmails.filter(email => previousRecipients.includes(email))
    : snapshot.recipientEmails;
  const fresh = { payload, jobIds: snapshot.jobIds, recipientEmails, grouped: true, dispatchState: "prepared" };
  // Absence of a receipt is not proof of non-delivery. Only replace a payload
  // we know has never crossed the provider boundary, even on a concurrent retry.
  const replaceable = sql`(
    ${stored}->>'dispatchState' = 'prepared'
    and ${stored}->'jobIds' <> ${JSON.stringify(snapshot.jobIds)}::jsonb
    and not (${stored} ? 'providerIds')
  )`;
  const [delivery] = await db.update(transcriptJobs).set({
    completionEmailPayload: sql`case
      when ${stored} is null or ${replaceable} then ${JSON.stringify(fresh)}::jsonb
      when not (${stored} ? 'recipientEmails') then ${stored} || jsonb_build_object('recipientEmails', ${JSON.stringify(recipientEmails)}::jsonb)
      else ${stored}
    end`,
    completionEmailPreparedAt: sql`case when ${replaceable} then now()
      else coalesce(${transcriptJobs.completionEmailPreparedAt}, now()) end`,
  }).where(unchangedRecording(snapshot))
    .returning({ payload: transcriptJobs.completionEmailPayload, preparedAt: transcriptJobs.completionEmailPreparedAt });
  return delivery?.payload && delivery.preparedAt
    ? { ...delivery.payload, preparedAt: delivery.preparedAt.toISOString() } : null;
}

export async function beginMeetingEmailDelivery(snapshot: MeetingEmailSnapshot) {
  const stored = transcriptJobs.completionEmailPayload;
  const [claimed] = await db.update(transcriptJobs).set({
    completionEmailPayload: sql`jsonb_set(${stored}, '{dispatchState}', '"sending"'::jsonb)`,
  }).where(and(
    unchangedRecording(snapshot),
    sql`${stored}->'jobIds' = ${JSON.stringify(snapshot.jobIds)}::jsonb`,
    sql`${stored}->>'dispatchState' = 'prepared'`,
  )).returning({ id: transcriptJobs.id });
  return Boolean(claimed);
}

export async function markMeetingEmailRecipientSent(anchorId: string, email: string, providerId: string) {
  const stored = transcriptJobs.completionEmailPayload;
  await db.update(transcriptJobs).set({
    completionEmailPayload: sql`jsonb_set(${stored}, '{providerIds}',
      coalesce(${stored}->'providerIds', '{}'::jsonb) || jsonb_build_object(${email}::text, ${providerId}::text))`,
  }).where(and(eq(transcriptJobs.id, anchorId), isNull(transcriptJobs.completionEmailSentAt)));
}

export async function markMeetingEmailSent(anchorId: string, providerId: string) {
  await db.update(transcriptJobs).set({
    completionEmailSentAt: new Date(), completionEmailId: providerId,
    // Keep a durable receipt without retaining a second copy of the private transcript.
    completionEmailPayload: null,
  }).where(eq(transcriptJobs.id, anchorId));
}

export async function listPendingMeetingEmails() {
  const emailJobs = alias(transcriptJobs, "email_jobs");
  return db.select({ meetingId: emailJobs.meetingId, transcriptJobId: emailJobs.id })
    .from(emailJobs).where(and(
      eq(emailJobs.mode, "replace"),
      eq(emailJobs.status, "completed"),
      isNotNull(emailJobs.completionEmailReadyAt),
      sql`${emailJobs.completionEmailReadyAt} <= now()`,
      isNull(emailJobs.completionEmailSentAt),
      sql`(${emailJobs.completionEmailPreparedAt} is null or ${emailJobs.completionEmailPreparedAt} > now() - interval '23 hours')`,
      inArray(emailJobs.id, currentGenerationJobIdsSubquery(emailJobs.meetingId)),
      sql`not exists (
        select 1 from transcript_jobs pending_part
        where pending_part.id in ${currentGenerationJobIdsSubquery(emailJobs.meetingId)}
          and pending_part.status <> 'completed'
      )`,
    )).orderBy(asc(emailJobs.completionEmailReadyAt)).limit(50);
}

export async function markMeetingEmailsQueued(jobIds: string[]) {
  // Rotate dispatched rows behind other pending meetings, including when a provider keeps failing.
  await db.update(transcriptJobs).set({ completionEmailReadyAt: new Date() })
    .where(and(inArray(transcriptJobs.id, jobIds), isNull(transcriptJobs.completionEmailSentAt)));
}
