import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db/client";
import { meetings, transcriptSegments } from "@/db/schema";
import { inngest } from "@/inngest/client";
import { getCurrentUser } from "@/lib/auth";
import { completedCurrentGenerationJobIdsSubquery } from "@/lib/current-transcript-job";
import { getReadableMeetingsCondition } from "@/lib/meeting-access-policy";

import { getUserLanguage } from "@/lib/user-language";
import { getTeamConfiguration } from "@/lib/team-configuration";
import {
  assertWorkspaceHasProviderCredit,
  providerCreditErrorResponse,
} from "@/lib/provider-credit";
import { getOrCreateWorkspaceForSessionUser } from "@/lib/workspace";

export const runtime = "nodejs";

const meetingIdSchema = z.uuid();

export async function POST(
  _request: Request,
  context: { params: Promise<{ meetingId: string }> },
) {
  const user = await getCurrentUser();

  if (!user) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { meetingId } = await context.params;
  const parsedMeetingId = meetingIdSchema.safeParse(meetingId);

  if (!parsedMeetingId.success) {
    return Response.json({ error: "Meeting not found" }, { status: 404 });
  }

  const workspace = await getOrCreateWorkspaceForSessionUser(user, { meetingId });
  const meetingRows = await db
    .select({ id: meetings.id })
    .from(meetings)
    .where(and(eq(meetings.id, parsedMeetingId.data), getReadableMeetingsCondition(workspace)))
    .limit(1);

  if (!meetingRows[0]) {
    return Response.json({ error: "Meeting not found" }, { status: 404 });
  }

  const segmentRows = await db
    .select({ id: transcriptSegments.id, jobId: transcriptSegments.jobId })
    .from(transcriptSegments)
    .where(
      and(
        eq(transcriptSegments.meetingId, parsedMeetingId.data),
        inArray(
          transcriptSegments.jobId,
          completedCurrentGenerationJobIdsSubquery(parsedMeetingId.data),
        ),
      ),
    )
    .limit(1);

  if (!segmentRows[0]) {
    return Response.json(
      { error: "Transcript is not ready yet" },
      { status: 409 },
    );
  }

  try {
    await assertWorkspaceHasProviderCredit(workspace);
  } catch (error) {
    const creditResponse = providerCreditErrorResponse(error);

    if (creditResponse) {
      return creditResponse;
    }

    throw error;
  }

  const team = await getTeamConfiguration(workspace.teamId);
  const translationLanguage = await getUserLanguage(workspace.userId, team.translationLanguage);

  await inngest.send({
    name: "meeting/enrich.transcript",
    data: {
      meetingId: parsedMeetingId.data,
      transcriptJobId: segmentRows[0].jobId,
      translateTranscript: true,
      translationLanguage,
    },
  });

  return Response.json({
    queued: true,
    meetingId: parsedMeetingId.data,
  });
}
