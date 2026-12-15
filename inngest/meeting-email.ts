import { createHash } from "node:crypto";
import { NonRetriableError, RetryAfterError } from "inngest";
import { z } from "zod";

import { inngest } from "@/inngest/client";
import { buildMeetingEmail, formatEmailTranscript, splitTranscriptForNotes, type MeetingEmail } from "@/lib/meeting-email";
import { beginMeetingEmailDelivery, listPendingMeetingEmails, loadMeetingEmailSnapshot, markMeetingEmailRecipientSent, markMeetingEmailsQueued, markMeetingEmailSent, prepareMeetingEmail } from "@/lib/meeting-email-records";
import { assertMeetingHasProviderCredit } from "@/lib/provider-credit";
import { StepError } from "inngest";
import { captureProcessingOutcome } from "@/lib/telemetry/processing-outcomes";
import { generateMeetingNotes } from "@/lib/vendors/openrouter";
import { ResendRateLimitError, sendResendEmail } from "@/lib/vendors/resend";

const dataSchema = z.object({ meetingId: z.uuid(), transcriptJobId: z.uuid().optional(), sendCompletionEmail: z.boolean().optional() });

async function deliver(email: MeetingEmail, key: string) {
  try {
    return await sendResendEmail(email, key);
  } catch (error) {
    if (error instanceof ResendRateLimitError && error.retryAfterMs) {
      throw new RetryAfterError(error.message, error.retryAfterMs);
    }
    throw error;
  }
}

export const sendMeetingEmail = inngest.createFunction({
  id: "send-meeting-email",
  retries: 4,
  concurrency: { limit: 1, key: "event.data.meetingId" },
  triggers: [{ event: "meeting/enrich.transcript" }, { event: "meeting/send.completion-email" }],
}, async ({ event, step }) => {
  if (!process.env.RESEND_API_KEY?.trim()) return { action: "skipped", reason: "email_disabled" };
  const data = dataSchema.parse(event.data);
  if (!data.sendCompletionEmail) return { action: "skipped", reason: "not_transcript_completion" };
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const snapshot = await step.run(`load-team-meeting-email-${attempt}`, () => loadMeetingEmailSnapshot({
      ...data, eventTimestamp: event.ts,
    }));
    if (snapshot.action === "waiting") {
      await step.sleep(`wait-for-transcripts-${attempt}`, "1m");
      continue;
    }
    if (snapshot.action === "skipped") return snapshot;

    let delivery = snapshot.delivery;
    if (delivery && delivery.jobIds.join(",") !== snapshot.jobIds.join(",")) {
      if (delivery.dispatchState !== "prepared" || delivery.providerIds ||
          delivery.payload.to[0] !== snapshot.recipientEmail) {
        return { action: "skipped", reason: "recording_changed_after_preparation" };
      }
      delivery = null;
    }
    if (!delivery) {
      await step.run("check-notes-credit", () => assertMeetingHasProviderCredit(data.meetingId));
      const chunks = splitTranscriptForNotes(formatEmailTranscript(snapshot.segments));
      const notes: string[] = [];
      for (const [index, transcript] of chunks.entries()) {
        notes.push(await step.run(`generate-meeting-notes-${index}`, () => generateMeetingNotes({
          meetingId: data.meetingId, title: snapshot.title, transcript,
        })));
      }
      delivery = await step.run("prepare-team-meeting-email", () => prepareMeetingEmail(snapshot, buildMeetingEmail({
        title: snapshot.title, recipientEmail: snapshot.recipientEmail,
        from: process.env.MEETING_EMAIL_FROM?.trim() || "Tape <tape@inevitable.tech>",
        notes: notes.join("\n\n"), segments: snapshot.segments,
      })));
    } else if (!delivery.recipientEmails) {
      const payload = delivery.payload;
      delivery = await step.run("prepare-team-meeting-email", () => prepareMeetingEmail(snapshot, payload));
    }
    if (!delivery) return { action: "skipped", reason: "transcript_changed" };
    if (delivery.jobIds.join(",") !== snapshot.jobIds.join(",")) {
      return { action: "skipped", reason: "recording_changed_after_preparation" };
    }
    const result = await step.run("send-team-meeting-email", async () => {
      const current = await loadMeetingEmailSnapshot({ meetingId: data.meetingId, transcriptJobId: snapshot.anchorId });
      if (current.action !== "ready") return { action: "skipped", reason: "transcript_changed" };
      const prepared = current.delivery;
      if (!prepared?.recipientEmails || prepared.jobIds.join(",") !== current.jobIds.join(",")) {
        return { action: "skipped", reason: "recording_changed_after_preparation" };
      }
      if (prepared.payload.to[0] !== current.recipientEmail) return { action: "skipped", reason: "recipient_changed" };
      // A retry may replay earlier steps long after the original provider request.
      if (Date.now() - new Date(prepared.preparedAt).getTime() >= 23 * 3600000) {
        throw new NonRetriableError("Meeting email delivery review required before retrying an expired idempotency key");
      }
      if (prepared.dispatchState === "prepared" && !await beginMeetingEmailDelivery(current)) {
        return { action: "skipped", reason: "recording_changed_after_preparation" };
      }
      const allowed = new Set(current.recipientEmails);
      const providerIds = { ...prepared.providerIds };
      const ownerKey = `meeting-email/${snapshot.anchorId}`;
      if (prepared.grouped) {
        const participants = prepared.recipientEmails.filter(email =>
          email !== current.recipientEmail && allowed.has(email));
        const message = { ...prepared.payload };
        if (participants.length) {
          if (current.ownerInternal) message.cc = participants;
          else message.bcc = participants;
        }
        const providerId = await deliver(message, ownerKey);
        await markMeetingEmailSent(snapshot.anchorId, providerId);
        return { action: "sent", recipientCount: 1 + participants.length };
      }

      let sendError: Error | undefined;
      for (const email of prepared.recipientEmails) {
        if (!allowed.has(email) || providerIds[email]) continue;
        const key = email === current.recipientEmail
          ? ownerKey
          : `${ownerKey}/${createHash("sha256").update(email).digest("hex")}`;
        let providerId: string;
        try {
          providerId = await deliver({ ...prepared.payload, to: [email] }, key);
        } catch (error) {
          if (error instanceof ResendRateLimitError || error instanceof RetryAfterError) throw error;
          sendError ??= error instanceof Error ? error : new Error("Meeting email send failed");
          continue;
        }
        await markMeetingEmailRecipientSent(snapshot.anchorId, email, providerId);
        providerIds[email] = providerId;
      }
      if (sendError) throw sendError;
      const ownerProviderId = providerIds[current.recipientEmail];
      await markMeetingEmailSent(snapshot.anchorId, ownerProviderId);
      return { action: "sent", recipientCount: Object.keys(providerIds).length };
    }).catch((error: unknown) => {
      if (error instanceof StepError) {
        captureProcessingOutcome("meeting_email", snapshot.anchorId, "failure", error);
      }
      throw error;
    });
    if (result.action === "sent") {
      captureProcessingOutcome("meeting_email", snapshot.anchorId, "success");
    }
    return result;
  }
  throw new NonRetriableError("Meeting email timed out waiting for all audio parts to finish");
});

export const reconcileMeetingEmails = inngest.createFunction({
  id: "reconcile-meeting-emails",
  triggers: [{ cron: "*/5 * * * *" }],
}, async ({ step }) => {
  if (!process.env.RESEND_API_KEY?.trim()) return { queued: 0 };
  const pending = await step.run("load-pending-meeting-emails", listPendingMeetingEmails);
  if (pending.length === 0) return { queued: 0 };
  await step.sendEvent("dispatch-pending-meeting-emails", pending.map((data) => ({
    name: "meeting/send.completion-email",
    data: { ...data, sendCompletionEmail: true },
  })));
  await step.run("rotate-dispatched-meeting-emails", () => markMeetingEmailsQueued(pending.map((data) => data.transcriptJobId)));
  return { queued: pending.length };
});
