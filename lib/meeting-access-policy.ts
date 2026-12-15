import { eq, isNull, or, sql, type SQL } from "drizzle-orm";

import {
  meetingAccess,
  meetings,
} from "@/db/schema";
import { getMeetingManagerCondition } from "@/lib/meeting-write-policy";
import type { WorkspaceContext } from "@/lib/workspace";

export function getPersonalReadableMeetingsCondition(
  workspace: WorkspaceContext,
): SQL {
  return or(
    eq(meetings.ownerUserId, workspace.userId),
    getActiveGrantCondition(workspace),
  )!;
}

export function getReadableMeetingsCondition(
  workspace: Pick<WorkspaceContext, "userId"> | WorkspaceContext,
): SQL {
  return or(
    getMeetingManagerCondition(workspace),
    getActiveGrantCondition(workspace),
  )!;
}

export function getMeetingAccessScope(canManage: boolean) {
  return canManage ? "workspace" : "shared";
}

function getActiveGrantCondition(workspace: Pick<WorkspaceContext, "userId">): SQL {
  return sql`exists (
    select 1
    from ${meetingAccess}
    where ${meetingAccess.meetingId} = ${meetings.id}
      and ${meetingAccess.userId} = ${workspace.userId}
      and ${isNull(meetingAccess.revokedAt)}
  )`;
}
