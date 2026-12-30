import { checkWritingReview, writingMarker } from "@/lib/tape-writing";
import { confirmResearchFiling, pendingResearch, pendingResearchFiling, saveResearch } from "@/lib/meeting-research-store";

export function parseResearchReport(text: string) {
  const incomplete = /^\[INCOMPLETE\]/i.test(text.trim());
  const report = text.trim().replace(/^\[INCOMPLETE\]\s*/i, "");
  const [summary, ...sections] = report.split(/^---[ \t]*\r?$/m);
  const lead = summary.replace(/^#+ .*$/gm, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  const sentences = Array.from(new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(lead));
  const answer = sentences.slice(0, 2).map(s => s.segment).join("").trim();
  const status = incomplete || sentences.length < 2 || !sections.join("").trim()
    ? "incomplete" as const : "completed" as const;
  return { status, answer, report };
}

async function capyRequest(path: string, body?: { threadIds: string[] }) {
  const response = await fetch(`https://api.capy.ai/api/v1/${path}`, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.CAPY_API_KEY}` },
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Capy research request failed (HTTP ${response.status})`);
  return response.json();
}

export async function readResearchResult(threadId: string) {
  const id = encodeURIComponent(threadId);
  const thread = await capyRequest(`threads/${id}`);
  if (thread.visibility !== "private" || thread.authorId !== process.env.CAPY_AUTHOR_ID ||
      thread.projectId !== process.env.CAPY_RESEARCH_PROJECT_ID) return { status: "failed" as const };
  if (thread.status === "waiting") return { status: "waiting" as const };
  if (thread.status === "working" || (thread.status === "idle" && thread.queuedAt)) return { status: "working" as const };
  if (thread.status !== "idle") return { status: "failed" as const };

  // Never include later private conversation in the meeting's report.
  let cursor = "";
  let started = false;
  let reply = "";
  let reviewRequired = false;
  let delegations = 0;
  const parseReply = () => parseResearchReport(reviewRequired ? checkWritingReview(reply, delegations) : reply);
  do {
    const page = await capyRequest(`threads/${id}/messages?limit=200${cursor ? "&after=" + encodeURIComponent(cursor) : ""}`);
    for (const message of page.items) {
      if (message.source === "user") {
        if (started) return reply ? parseReply() : { status: "failed" as const };
        reviewRequired = message.text?.includes(writingMarker) === true;
        started = true;
      }
      if (started && message.source === "tool") {
        if (message.tool === "subagent_create") delegations++;
        else delegations += message.calls?.filter((call: { tool: string }) => call.tool === "subagent_create").length ?? 0;
      }
      if (started && message.source === "assistant" && message.text?.trim()) reply = message.text;
    }
    // Capy repeats the cursor while newer messages are still being committed.
    if (page.cursor && (page.cursor === cursor || !page.items.length)) return { status: "working" as const };
    cursor = page.cursor;
  } while (cursor);
  return reply ? parseReply() : { status: "working" as const };
}

async function fileCompletedResearch() {
  const folderId = process.env.CAPY_RESEARCH_FOLDER_ID;
  if (!folderId) return;
  const threadIds = await pendingResearchFiling(folderId);
  if (!threadIds.length) return;

  const { items } = await capyRequest("folders");
  const folder = items.find((item: { id: string }) => item.id === folderId);
  if (folder?.visibility !== "private" || folder.kind !== "custom" || folder.section !== "threads") {
    throw new Error("Capy research requires a private thread folder");
  }

  const { outcomes } = await capyRequest(`folders/${encodeURIComponent(folderId)}/threads`, { threadIds });
  const filed = threadIds.filter(id => outcomes.some((item: { threadId: string; outcome: string }) =>
    item.threadId === id && item.outcome === "ok"));
  if (filed.length) await confirmResearchFiling(folderId, filed);
  if (filed.length !== threadIds.length) throw new Error("Capy could not file all completed research");
}

export async function syncMeetingResearch() {
  if (!process.env.CAPY_API_KEY || !process.env.CAPY_AUTHOR_ID || !process.env.CAPY_RESEARCH_PROJECT_ID) return;
  const rows = await pendingResearch();
  const results = await Promise.allSettled(rows.map(async row => {
    if (row.expired) return saveResearch(row.request_id, { status: "failed" });
    if (row.thread_id) await saveResearch(row.request_id, await readResearchResult(row.thread_id));
  }));
  await fileCompletedResearch();
  const failed = results.find(r => r.status === "rejected");
  if (failed) throw failed.reason;
}
