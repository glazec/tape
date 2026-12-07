import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { getOrCreateWorkspaceForSessionUser } from "@/lib/workspace";
import {
  listMergeCandidates,
  mergeMeetings,
  reorderMeetingParts,
  unmergeMeeting,
  MeetingCompositionError,
} from "@/lib/meeting-composition";
export const runtime = "nodejs";
type Context = { params: Promise<{ meetingId: string }> };
const postBodySchema = z.strictObject({
  sourceMeetingId: z.uuid(),
  orderedMeetingIds: z.array(z.uuid()).min(2).max(21).optional(),
});
const patchBodySchema = z.strictObject({
  orderedMeetingIds: z.array(z.uuid()).min(2).max(21),
});
const deleteBodySchema = z.strictObject({ sourceMeetingId: z.uuid() });
async function handle(
  request: Request,
  context: Context,
  operation: "GET" | "POST" | "PATCH" | "DELETE",
) {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { meetingId } = await context.params;
  if (!z.uuid().safeParse(meetingId).success)
    return Response.json({ error: "Meeting not found" }, { status: 404 });
  const workspace = await getOrCreateWorkspaceForSessionUser(user, {
    meetingId,
  });
  try {
    if (operation === "GET")
      return Response.json(
        await listMergeCandidates(
          workspace,
          meetingId,
          (new URL(request.url).searchParams.get("query") ?? "").slice(0, 200),
        ),
        { headers: { "Cache-Control": "private, no-store" } },
      );
    const rawBody = await request.json().catch(() => null);
    if (operation === "POST") {
      const body = postBodySchema.safeParse(rawBody);
      if (!body.success)
        return Response.json({ error: "Choose a meeting" }, { status: 400 });
      await mergeMeetings(
        workspace,
        meetingId,
        body.data.sourceMeetingId,
        body.data.orderedMeetingIds,
      );
      return Response.json({ updated: true });
    }
    if (operation === "PATCH") {
      const body = patchBodySchema.safeParse(rawBody);
      if (!body.success)
        return Response.json(
          { error: "Choose a valid merge order." },
          { status: 400 },
        );
      await reorderMeetingParts(
        workspace,
        meetingId,
        body.data.orderedMeetingIds,
      );
      return Response.json({ updated: true });
    }
    const body = deleteBodySchema.safeParse(rawBody);
    if (!body.success)
      return Response.json({ error: "Choose a meeting" }, { status: 400 });
    await unmergeMeeting(workspace, meetingId, body.data.sourceMeetingId);
    return Response.json({ updated: true });
  } catch (error) {
    if (error instanceof MeetingCompositionError)
      return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
export const GET = (request: Request, context: Context) =>
  handle(request, context, "GET");
export const POST = (request: Request, context: Context) =>
  handle(request, context, "POST");
export const PATCH = (request: Request, context: Context) =>
  handle(request, context, "PATCH");
export const DELETE = (request: Request, context: Context) =>
  handle(request, context, "DELETE");
