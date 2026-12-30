import { z } from "zod";
import { readMeetingResearch } from "@/db/client";
import { getCurrentUser } from "@/lib/auth";
import { getComposedMeetingForFollowup } from "@/lib/meeting-composition";
import { getCurrentMeetingFollowup, getFollowupSourceHash } from "@/lib/meeting-followup-source";
import { getOrCreateWorkspaceForSessionUser } from "@/lib/workspace";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ meetingId: string }> }) {
  const user = await getCurrentUser();
  if (!user) return new Response(null, { status: 401 });
  const { meetingId } = await context.params;
  if (!z.uuid().safeParse(meetingId).success) return new Response(null, { status: 404 });
  const workspace = await getOrCreateWorkspaceForSessionUser(user, { meetingId });
  const meeting = await getComposedMeetingForFollowup(workspace, meetingId);
  if (!meeting) return new Response(null, { status: 404 });
  const sourceHash = getFollowupSourceHash(meeting);
  if (sourceHash !== new URL(request.url).searchParams.get("sourceHash")) return new Response(null, { status: 409 });
  const current = getCurrentMeetingFollowup(meeting);
  if (!current) return new Response(null, { status: 409 });
  const rows = await readMeetingResearch(meetingId, sourceHash);
  // Translated copies preserve the source order, but not the question text.
  const items = current.research.map(({ question }) => {
    const row = rows.find(r => r.question === question);
    return row ? { status: row.status, answer: row.answer, report: row.report } : null;
  });
  return Response.json(items, { headers: { "Cache-Control": "private, no-store" } });
}
