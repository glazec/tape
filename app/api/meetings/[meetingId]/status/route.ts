import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { getMeetingRefreshStatus } from "@/lib/meeting-queries";
import { getOrCreateWorkspaceForSessionUser } from "@/lib/workspace";

export const runtime = "nodejs";

export async function GET(
  _request: Request,
  context: { params: Promise<{ meetingId: string }> },
) {
  const user = await getCurrentUser();
  if (!user) return new Response(null, { status: 401 });
  const { meetingId } = await context.params;
  if (!z.uuid().safeParse(meetingId).success)
    return new Response(null, { status: 404 });
  const workspace = await getOrCreateWorkspaceForSessionUser(user, {
    meetingId,
  });
  const status = await getMeetingRefreshStatus(workspace, meetingId);
  if (!status) return new Response(null, { status: 404 });
  return Response.json(status, {
    headers: { "Cache-Control": "private, no-store" },
  });
}
