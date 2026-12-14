"use server";

import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { meetings } from "@/db/schema";
import { inngest } from "@/inngest/client";
import { requireCurrentUser } from "@/lib/auth-guards";
import { buildEmptyTranscriptRecoveryEvent } from "@/lib/empty-transcript-recovery";
import { getManageableMeetingCondition } from "@/lib/meeting-write-policy";
import { silentTranscriptJobId } from "@/lib/silent-transcription";
import { getOrCreateWorkspaceForSessionUser } from "@/lib/workspace";
import { assertMeetingHasProviderCredit } from "@/lib/provider-credit";

export async function startTranscription(meetingId: string, jobId: string) {
  if (!z.uuid().safeParse(meetingId).success || !z.uuid().safeParse(jobId).success) return false;
  const user = await requireCurrentUser();
  const workspace = await getOrCreateWorkspaceForSessionUser(user, { meetingId });
  const [meeting] = await db.select({ id: meetings.id }).from(meetings)
    .where(and(
      getManageableMeetingCondition(workspace, meetingId),
      eq(silentTranscriptJobId(meetings.id), jobId),
    ));
  if (!meeting) return false;
  await assertMeetingHasProviderCredit(meetingId);
  await inngest.send(buildEmptyTranscriptRecoveryEvent({ meetingId, transcriptJobId: jobId }));
  return true;
}
