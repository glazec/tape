import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { meetingAccessSources, teamMemberships, users } from "@/db/schema";
import type { WorkspaceContext } from "@/lib/workspace";

export type ShareRecipient = {
  organization?: string | null;
  email: string;
  name: string | null;
};

export type MeetingAccessPerson = {
  email: string;
  name: string | null;
};

export async function listMeetingAccessPeople(
  meetingId: string,
  ownerUserId: string,
): Promise<MeetingAccessPerson[]> {
  const rows = await db
    .select({
      email: meetingAccessSources.recipientEmail,
      id: users.id,
      name: users.name,
    })
    .from(meetingAccessSources)
    .leftJoin(
      users,
      sql`lower(${users.email}) = ${meetingAccessSources.recipientEmail}`,
    )
    .where(
      and(
        eq(meetingAccessSources.meetingId, meetingId),
        isNull(meetingAccessSources.revokedAt),
      ),
    )
    .orderBy(asc(meetingAccessSources.recipientEmail));

  return Array.from(
    new Map(
      rows
        .filter(({ id }) => id !== ownerUserId)
        .map(({ email, name }) => [email, { email, name }]),
    ).values(),
  );
}

export async function listWorkspaceShareRecipients(
  workspace: WorkspaceContext,
): Promise<ShareRecipient[]> {
  return db
    .select({
      email: users.email,
      name: users.name,
    })
    .from(teamMemberships)
    .innerJoin(users, eq(teamMemberships.userId, users.id))
    .where(
      and(
        eq(teamMemberships.teamId, workspace.teamId),
        ne(teamMemberships.userId, workspace.userId),
        ne(teamMemberships.role, "external"),
      ),
    )
    .orderBy(asc(users.email))
    .limit(100);
}
