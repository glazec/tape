import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowUpRight } from "kubai-icons-react/line";
import { AppShell } from "@/components/app-shell";
import { readMeetingResearch, researchMeetingIds } from "@/db/client";
import { requireCurrentUser } from "@/lib/auth-guards";
import { getComposedMeetingForFollowup } from "@/lib/meeting-composition";
import { getCurrentMeetingFollowup, getFollowupSourceHash } from "@/lib/meeting-followup-source";
import { getOrCreateWorkspaceForSessionUser, type WorkspaceContext } from "@/lib/workspace";

const statusNames: Record<string, string> = {
  queued: "Queued", working: "Researching", waiting: "Waiting", failed: "Research failed", incomplete: "Needs more information",
};

async function meetingGroup(workspace: WorkspaceContext, id: string) {
  const meeting = await getComposedMeetingForFollowup(workspace, id);
  if (!meeting) return null;
  const current = getCurrentMeetingFollowup(meeting);
  if (!current) return null;
  const rows = await readMeetingResearch(id, getFollowupSourceHash(meeting));
  const entries = rows.flatMap(row => {
    const index = current.research.findIndex(item => item.question === row.question);
    return index < 0 ? [] : [{ ...row, index }];
  }).sort((a, b) => a.index - b.index);
  if (!entries.length) return null;
  return (
    <section key={id} className="space-y-4">
      <header>
        <Link href={`/meetings/${id}#research`} className="group inline-flex items-baseline gap-2">
          <h2 className="text-base font-semibold tracking-tight group-hover:underline">{meeting.title}</h2>
          <ArrowUpRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        </Link>
        <p className="mt-1 text-xs text-muted-foreground">
          {meeting.startedAt && new Date(meeting.startedAt).toLocaleDateString("en-US", { dateStyle: "medium" })}
        </p>
      </header>
      <ul className="space-y-4">
        {entries.map(({ question, index, answer, status, report }) => (
          <li key={index}>
            <Link className="group block rounded-xl -mx-3 px-3 py-2 hover:bg-muted/60" href={`/meetings/${id}#research-${index}`}>
              <h3 className="text-sm font-semibold leading-6 [overflow-wrap:anywhere]">
                {status === "completed" && report?.match(/^---[ \t]*\r?\n\s*# +([^\n]+)/m)?.[1] || question}
              </h3>
              <p className="mt-1 text-sm leading-6 text-foreground/75 [overflow-wrap:anywhere]">
                {status === "completed" ? answer : statusNames[status]}
              </p>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default async function ResearchPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const workspace = await getOrCreateWorkspaceForSessionUser(await requireCurrentUser());
  if (workspace.canCreateMeetings === false) notFound();
  const page = Number((await searchParams).page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) notFound();
  const ids = await researchMeetingIds(workspace, (page - 1) * 10);
  const groups = await Promise.all(ids.slice(0, 10).map(id => meetingGroup(workspace, id)));
  return (
    <AppShell activeHref="/research" amplitudeTeamId={workspace.teamId} oneSignalExternalId={workspace.userId}>
      <div className="max-w-2xl space-y-10">
        <header>
          <h1 className="text-2xl font-semibold tracking-[-0.015em]">Research</h1>
          <p className="mt-1 text-sm text-muted-foreground">From meetings you can access in {workspace.teamName || "your workspace"}.</p>
        </header>
        {groups.some(Boolean) ? groups : <p className="text-sm text-muted-foreground">No current research on this page.</p>}
        <nav aria-label="Research pages" className="flex gap-6 text-sm">
          {page > 1 && <Link href={`/research?page=${page - 1}`}>Newer meetings</Link>}
          {ids.length > 10 && <Link href={`/research?page=${page + 1}`}>Older meetings</Link>}
        </nav>
      </div>
    </AppShell>
  );
}
