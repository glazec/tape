import { researchConfigured, startSelectedResearch } from "@/lib/capy-research";
import { z } from "zod";
import { canStartMeetingResearch, readMeetingResearch } from "@/db/client";
import { getCurrentUser } from "@/lib/auth";
import { getComposedMeetingForFollowup } from "@/lib/meeting-composition";
import { getCurrentMeetingFollowup, getFollowupSourceHash } from "@/lib/meeting-followup-source";
import { getOrCreateWorkspaceForSessionUser } from "@/lib/workspace";

export const runtime = "nodejs";

async function handle(request: Request, context: { params: Promise<{ meetingId: string }> }) {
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
  const canStart = researchConfigured() && await canStartMeetingResearch(workspace, meetingId);
  if (request.method === "POST") {
    if (!canStart) return new Response(null, { status: 403 });
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return new Response(null, { status: 415 });
    const body = z.strictObject({ index: z.number().int().nonnegative() }).safeParse(await request.json().catch(() => null));
    if (!body.success || !current.research[body.data.index]) return new Response(null, { status: 400 });
    try {
      const started = await startSelectedResearch(meetingId, sourceHash, current.research[body.data.index]);
      if (!started.length) return new Response(null, { status: 409 });
      return new Response(null, { status: 202 });
    } catch {
      return new Response(null, { status: 502 });
    }
  }
  const rows = await readMeetingResearch(meetingId, sourceHash);
  // Translated copies preserve the source order, but not the question text.
  const items = current.research.map(({ question }) => {
    const row = rows.find(r => r.question === question);
    return row ? { status: row.status, answer: row.answer, report: row.report } : null;
  });
  return Response.json(items, { headers: { "Cache-Control": "private, no-store", "X-Research-Start": canStart ? "yes" : "no" } });
}

export { handle as GET, handle as POST };
