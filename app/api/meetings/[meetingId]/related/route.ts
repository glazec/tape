import { z } from "zod";

import { getCurrentUser } from "@/lib/auth";
import { listMeetingDetailRelatedMeetingsForWorkspace } from "@/lib/meeting-queries";
import {
  addMeetingToRelatedGroup,
  bridgeSeriesToRelatedGroup,
  canEditMeetingRelations,
  kickMeetingFromRelatedGroup,
  listRelatedMeetingPickerOptions,
  MeetingRelationError,
} from "@/lib/meeting-relations";
import { getOrCreateWorkspaceForSessionUser } from "@/lib/workspace";

export const runtime = "nodejs";

type Context = { params: Promise<{ meetingId: string }> };

const addBodySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("meeting"),
    targetMeetingId: z.uuid(),
  }),
  z.strictObject({
    kind: z.literal("series"),
    representativeMeetingId: z.uuid(),
  }),
]);

const deleteBodySchema = z.strictObject({
  targetMeetingId: z.uuid(),
});

async function resolveContext(context: Context) {
  const user = await getCurrentUser();
  if (!user) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { meetingId } = await context.params;
  if (!z.uuid().safeParse(meetingId).success) {
    return Response.json({ error: "Meeting not found" }, { status: 404 });
  }

  const workspace = await getOrCreateWorkspaceForSessionUser(user, {
    meetingId,
  });
  const canEdit = await canEditMeetingRelations(
    workspace,
    meetingId,
  );
  if (!canEdit) {
    return Response.json(
      { error: "Only workspace meeting managers and participants can edit related meetings" },
      { status: 403 },
    );
  }

  return { meetingId, workspace };
}

export async function GET(request: Request, context: Context) {
  const resolved = await resolveContext(context);
  if (resolved instanceof Response) return resolved;

  const query = (new URL(request.url).searchParams.get("query") ?? "").slice(
    0,
    200,
  );
  const options = await listRelatedMeetingPickerOptions(
    resolved.workspace,
    resolved.meetingId,
    query,
  );

  return Response.json(options, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

export async function POST(request: Request, context: Context) {
  const resolved = await resolveContext(context);
  if (resolved instanceof Response) return resolved;

  const parsed = addBodySchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success) {
    return Response.json(
      { error: "Choose a meeting or series to add" },
      { status: 400 },
    );
  }

  try {
    if (parsed.data.kind === "meeting") {
      await addMeetingToRelatedGroup(
        resolved.workspace,
        resolved.meetingId,
        parsed.data.targetMeetingId,
      );
    } else {
      await bridgeSeriesToRelatedGroup(
        resolved.workspace,
        resolved.meetingId,
        parsed.data.representativeMeetingId,
      );
    }

    const relatedMeetings = await listMeetingDetailRelatedMeetingsForWorkspace(
      resolved.workspace,
      resolved.meetingId,
    );

    return Response.json({ updated: true, relatedMeetings });
  } catch (error) {
    if (error instanceof MeetingRelationError) {
      return Response.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }
}

export async function DELETE(request: Request, context: Context) {
  const resolved = await resolveContext(context);
  if (resolved instanceof Response) return resolved;

  const parsed = deleteBodySchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success) {
    return Response.json(
      { error: "Choose a related meeting to remove" },
      { status: 400 },
    );
  }

  try {
    await kickMeetingFromRelatedGroup(
      resolved.workspace,
      resolved.meetingId,
      parsed.data.targetMeetingId,
    );

    const relatedMeetings = await listMeetingDetailRelatedMeetingsForWorkspace(
      resolved.workspace,
      resolved.meetingId,
    );

    return Response.json({ updated: true, relatedMeetings });
  } catch (error) {
    if (error instanceof MeetingRelationError) {
      return Response.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }
}
