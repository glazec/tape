import { and, desc, eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { z } from "zod";

import { db } from "@/db/client";
import { meetings, transcriptJobs } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { getReadableMeetingsCondition } from "@/lib/meeting-access-policy";
import {
  assertCanManageMeeting,
  completeManualTranscriptUpload,
  MeetingRecoveryUploadError,
  retryManualTranscriptSpeakerInference,
  SPEAKER_INFERENCE_TIMEOUT_SECONDS,
} from "@/lib/meeting-recovery-uploads";
import {
  assertRequestRateLimit,
  requestRateLimitErrorResponse,
  requestRateLimitPolicies,
} from "@/lib/request-rate-limit";
import { getOrCreateWorkspaceForSessionUser } from "@/lib/workspace";

export const runtime = "nodejs";
export const maxDuration = 60;
const MAX_MANUAL_TRANSCRIPT_BYTES = 10_000_000;

export async function GET(
  _request: Request,
  context: { params: Promise<{ meetingId: string }> },
) {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { meetingId } = await context.params;
  if (!z.uuid().safeParse(meetingId).success) return Response.json({ error: "Meeting not found" }, { status: 404 });
  const workspace = await getOrCreateWorkspaceForSessionUser(user, { meetingId });
  const [row] = await db.select({
    status: sql<typeof transcriptJobs.$inferSelect.speakerInferenceStatus>`case
      when ${transcriptJobs.provider} <> 'manual' then null
      when ${transcriptJobs.speakerInferenceStatus} = 'recognizing'
        and ${transcriptJobs.updatedAt} < now() - make_interval(secs => ${SPEAKER_INFERENCE_TIMEOUT_SECONDS}) then 'failed'
      else ${transcriptJobs.speakerInferenceStatus} end`,
  }).from(meetings)
    .leftJoin(transcriptJobs, and(eq(transcriptJobs.meetingId, meetings.id), eq(transcriptJobs.mode, "replace")))
    .where(and(eq(meetings.id, meetingId), getReadableMeetingsCondition(workspace)))
    .orderBy(desc(transcriptJobs.createdAt), desc(transcriptJobs.id))
    .limit(1);
  if (!row) return Response.json({ error: "Meeting not found" }, { status: 404 });

  return Response.json({ speakerInferenceStatus: row.status }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function PATCH(_request: Request, context: { params: Promise<{ meetingId: string }> }) {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const { meetingId } = await context.params;
  if (!z.uuid().safeParse(meetingId).success) return Response.json({ error: "Meeting not found" }, { status: 404 });
  try {
    const workspace = await getOrCreateWorkspaceForSessionUser(user, { meetingId });
    await assertCanManageMeeting(workspace, meetingId);
    await assertRequestRateLimit({
      ...requestRateLimitPolicies.recoveryTranscriptUpload,
      subject: `${workspace.teamId}:${workspace.userId}`,
    });
    const inferSpeakers = await retryManualTranscriptSpeakerInference({ meetingId, workspace });
    if (!inferSpeakers) return Response.json({ error: "Speaker recognition is unavailable for this transcript" }, { status: 409 });

    after(async () => {
      if (await inferSpeakers()) revalidatePath(`/meetings/${meetingId}`);
    });
    return Response.json({ speakerInferenceStatus: "recognizing" }, { status: 202 });
  } catch (error) {
    const rateLimitResponse = requestRateLimitErrorResponse(error);
    if (rateLimitResponse) return rateLimitResponse;
    if (error instanceof MeetingRecoveryUploadError) {
      return Response.json({ error: error.message }, { status: 403 });
    }
    return Response.json({ error: "Speaker recognition unavailable" }, { status: 500 });
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ meetingId: string }> },
) {
  const user = await getCurrentUser();

  if (!user) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { meetingId } = await context.params;
    const workspace = await getOrCreateWorkspaceForSessionUser(user, { meetingId });
    await assertCanManageMeeting(workspace, meetingId);
    await assertRequestRateLimit({
      ...requestRateLimitPolicies.recoveryTranscriptUpload,
      subject: `${workspace.teamId}:${workspace.userId}`,
    });
    const contentLength = Number(request.headers.get("content-length"));

    if (
      Number.isFinite(contentLength) &&
      contentLength > MAX_MANUAL_TRANSCRIPT_BYTES + 100_000
    ) {
      return Response.json(
        { error: "Transcript file must be 10 MB or smaller" },
        { status: 413 },
      );
    }

    const formData = await request.formData().catch(() => null);
    const transcriptText = await getTranscriptText(formData);

    if (!transcriptText) {
      return Response.json(
        { error: "Transcript text is required" },
        { status: 400 },
      );
    }

    const result = await completeManualTranscriptUpload({
      meetingId,
      transcriptText,
      workspace,
    });

    if (result.inferSpeakers) {
      const inferSpeakers = result.inferSpeakers;
      after(async () => {
        if (await inferSpeakers()) revalidatePath(`/meetings/${meetingId}`);
      });
    }

    revalidatePath("/dashboard");
    revalidatePath(`/meetings/${meetingId}`);

    return Response.json(
      {
        meetingId,
        ready: true,
        segmentCount: result.segmentCount,
      },
      { status: 202 },
    );
  } catch (error) {
    const rateLimitResponse = requestRateLimitErrorResponse(error);

    if (rateLimitResponse) {
      return rateLimitResponse;
    }

    if (error instanceof MeetingRecoveryUploadError) {
      return Response.json({ error: error.message }, { status: 403 });
    }

    return Response.json(
      { error: "Transcript upload unavailable" },
      { status: 500 },
    );
  }
}

async function getTranscriptText(formData: FormData | null) {
  const transcriptText = formData?.get("transcriptText");

  if (typeof transcriptText === "string" && transcriptText.trim()) {
    const normalized = transcriptText.trim();

    return Buffer.byteLength(normalized) <= MAX_MANUAL_TRANSCRIPT_BYTES
      ? normalized
      : null;
  }

  const transcriptFile = formData?.get("transcript-file");

  if (
    !(transcriptFile instanceof File) ||
    transcriptFile.size === 0 ||
    transcriptFile.size > MAX_MANUAL_TRANSCRIPT_BYTES
  ) {
    return null;
  }

  return (await transcriptFile.text()).trim() || null;
}
