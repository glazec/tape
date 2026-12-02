import { createHash } from "node:crypto";
import { z } from "zod";
import { buildRecentPeopleBatches } from "./search-batches";
import { INTEL_SEARCH_PARALLEL_BATCHES } from "./limits";
import type { WorkspaceContext } from "@/lib/workspace";
import { assertWorkspaceHasProviderCredit } from "@/lib/provider-credit";
import { scoreIntelBatch } from "./scoring";
import { JevRequestTooLargeError } from "./tokens";
import { buildCatalog, buildMatchingContext, segmentPersonId, validateMatches } from "./provenance";
import { isRecordingBot, isSubstantive } from "./evidence";
import { loadIntelMeetings, resolveInputLabel } from "./store";
import { IntelInputError, resolveIntelContent } from "./content";
import { type IntelMeeting, type Match, type SearchInput } from "./types";

// Only emit the stage and a bounded failure category. Provider and validation
// errors may contain private search text or transcript passages.
async function searchStage<T>(stage: string, perform: () => Promise<T>) {
  try { return await perform(); }
  catch (error) {
    const message = error instanceof Error ? error.message : "";
    const kind = /token limit/i.test(message) ? "token_limit" : /timeout|timed out/i.test(message) ? "timeout"
      : error instanceof z.ZodError || error instanceof SyntaxError ? "invalid_response" : "failed";
    const { emitTelemetryLog } = await import("@/lib/telemetry/server");
    emitTelemetryLog({ eventName: "intel.search.failure", severity: "ERROR",
      error: new Error(`Intel search ${stage}: ${kind}`), attributes: { "operation.name": stage } });
    throw error;
  }
}

// The person searching is never a useful recipient of their own idea. Identify
// them by a speaker linked to their email, an unlinked speaker with exactly their
// full name, or an unlinked speaker with exactly their given name when that name
// is also their email's local part (yiping@ for "Yiping"). Other same-name
// identities stay separate as before.
type IntelContact = { email?: string | null; name?: string | null };
export type IntelViewer = IntelContact & { colleagues?: IntelContact[]; organizationDomains?: string[] };
function viewerIdentities(corpus: IntelMeeting[], viewer?: IntelViewer | null) {
  const ids = new Set<string>();
  const email = viewer?.email?.trim().toLowerCase();
  const name = viewer?.name?.trim().replace(/\s+/g, " ").toLowerCase();
  const letters = (value: string) => value.replace(/[^\p{L}]/gu, "");
  const given = name?.split(" ")[0];
  const handle = given && email && letters(email.split("@")[0]) === letters(given) ? given : null;
  if (email) ids.add(`email:${email}`);
  for (const meeting of corpus) for (const segment of meeting.segments) {
    const label = segment.speaker?.trim().replace(/\s+/g, " ").toLowerCase();
    const linked = email && segment.participantEmail?.trim().toLowerCase() === email;
    const named = !segment.personId && label && ((name && name.includes(" ") && label === name) || (handle && label === handle));
    if (linked || named || meeting.viewerIsNoteSubject) ids.add(segmentPersonId(meeting.id, segment));
  }
  return ids;
}

function colleagueIdentities(corpus: IntelMeeting[], colleagues: IntelContact[], domains: string[]) {
  const normalize = (value?: string | null) => value?.trim().replace(/\s+/g, " ").toLowerCase() ?? "";
  const emails = new Set(colleagues.map(member => normalize(member.email)).filter(Boolean));
  const names = new Set(colleagues.map(member => normalize(member.name)).filter(Boolean));
  const firstNames = new Map<string, number>();
  for (const name of names) {
    const first = name.split(" ")[0];
    firstNames.set(first, (firstNames.get(first) ?? 0) + 1);
  }
  const organizationLabels = new Set(domains.flatMap(domain => {
    const org = normalize(domain).split(".")[0];
    return org ? [org, normalize(domain), `${org} workspace`, `${org} ventures`] : [];
  }));
  return new Set(corpus.flatMap(meeting => meeting.segments.flatMap(segment => {
    const label = normalize(segment.speaker);
    const email = normalize(segment.participantEmail) || (label.includes("@") ? label : "");
    const internal = email ? emails.has(email) : names.has(label) || firstNames.get(label) === 1 || organizationLabels.has(label);
    return internal ? [segmentPersonId(meeting.id, segment)] : [];
  })));
}

export async function prepareIntelSearch(input: SearchInput, corpus: IntelMeeting[], linkSource?: { text: string; url: string }, viewer?: IntelViewer | null) {
  const catalog = buildCatalog(corpus);
  const label = resolveInputLabel(input, corpus, catalog);
  if (!label) throw new IntelInputError("This selection is no longer available. Choose it again.");
  const source = input.kind === "content" ? linkSource ?? await resolveIntelContent(input.text) : { text: label };
  const since = new Date();
  const day = since.getUTCDate();
  since.setUTCDate(1); since.setUTCMonth(since.getUTCMonth() - 3);
  const lastDay = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth() + 1, 0)).getUTCDate();
  since.setUTCDate(Math.min(day, lastDay)); since.setUTCHours(0, 0, 0, 0);
  const recent = corpus.filter(m => m.personNote || (new Date(m.date) >= since && new Date(m.date) <= new Date()));
  const recentCatalog = buildCatalog(recent);
  // Keep selected older source material as input, never as an extra candidate.
  const required = input.kind === "person" ? catalog.people.filter(p => input.ids.includes(p.id)).flatMap(p => p.meetingIds)
    : input.kind === "intel" ? catalog.intel.find(i => i.id === input.id)?.evidence.map(e => e.meetingId) ?? [] : [];
  const context = corpus.filter(m => recent.includes(m) || required.includes(m.id));
  const selected = new Set(input.kind === "person" ? input.ids : []);
  const self = viewerIdentities(corpus, viewer);
  const colleagues = colleagueIdentities(corpus, viewer?.colleagues ?? [], viewer?.organizationDomains ?? []);
  // Only people who said something substantive can show interest; recording bots
  // are not people. Neither is offered to the model.
  const substantive = new Set(recent.flatMap(m => m.segments.filter(s => s.personNote || isSubstantive(s.text)).map(s => s.id)));
  let bots = 0, brief = 0, internal = 0;
  const eligible = (p: (typeof recentCatalog.people)[number]) => {
    if (selected.has(p.id)) return true;
    if (self.has(p.id)) return false;
    if (colleagues.has(p.id)) { internal++; return false; }
    if (isRecordingBot(p.name)) { bots++; return false; }
    if (p.kind === "participant" && !p.segmentIds.some(id => substantive.has(id))) { brief++; return false; }
    return true;
  };
  const candidateCatalog = { ...recentCatalog, intel: catalog.intel,
    people: [...recentCatalog.people.filter(eligible),
      ...catalog.people.filter(p => selected.has(p.id) && !recentCatalog.people.some(r => r.id === p.id))] };
  const report = { trimmed: [] as string[], skipped: [] as string[] };
  const batches = buildRecentPeopleBatches(context, candidateCatalog, input, source, undefined, report);
  const count = batches.reduce((n, b) => n + b.people.length, 0);
  const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
  const limits = [
    report.trimmed.length ? `For ${people(report.trimmed.length)} with very long histories, only their own statements from their most recent meetings were read.` : "",
    report.skipped.length ? `${people(report.skipped.length)} could not be ranked because a single recent meeting was too long.` : "",
    brief ? `${people(brief)} with only brief replies such as "OK" were not ranked.` : "",
    bots ? `${bots} recording ${bots === 1 ? "bot was" : "bots were"} excluded.` : "",
    internal ? `${people(internal)} identified as workspace colleagues were excluded.` : "",
  ].filter(Boolean).join(" ");
  const coverage = `Ranked ${count} participant identities from ${recent.filter(m => !m.personNote).length} accessible meetings in the past three months${recent.some(m => m.personNote) ? " and shared person notes" : ""}. Full meeting notes and transcript background; no keyword filtering or acceptance cutoff. Unconfirmed same-name identities remain separate.${limits ? ` ${limits}` : ""}`;
  return { catalog, coverage, batches, source };
}

type UsageScope = { meetingId: string; searchId?: string; workspace?: WorkspaceContext };
type Batch = Awaited<ReturnType<typeof prepareIntelSearch>>["batches"][number];

// Fingerprint of the people and transcript evidence a search reads. Intel ids
// are content hashes, so a changed intel record already gets a new id.
export function corpusSnapshot(corpus: IntelMeeting[]) {
  const catalog = buildCatalog(corpus);
  return createHash("sha256").update(JSON.stringify([catalog.people, buildMatchingContext(corpus, catalog.people), corpus.map(m => [m.id, m.notes ?? null, m.aiFollowup])])).digest("hex");
}

// Keep only the meetings these people, and the selected input, need.
function narrowBatch(batch: Batch, people: Batch["people"]): Batch {
  const ids = new Set([...people, ...batch.selectedPeople].flatMap(p => p.meetingIds));
  for (const item of batch.intel) for (const e of item.evidence) ids.add(e.meetingId);
  return { ...batch, people, meetings: batch.meetings.filter(m => ids.has(m.id)) };
}

// Batches are sized from an estimate. If Jev still refuses one for its size,
// score halves; a single person keeps their newest meetings. A person who cannot
// fit even then is skipped and reported, so one oversized request never fails
// the whole search.
async function scoreWithinLimits(batch: Batch, scope: UsageScope): Promise<{ matches: Awaited<ReturnType<typeof scoreIntelBatch>>["matches"]; skipped: string[] }> {
  try { return { ...(await scoreIntelBatch(batch, scope)), skipped: [] }; }
  catch (error) {
    if (!(error instanceof JevRequestTooLargeError)) throw error;
    if (batch.people.length > 1) {
      const half = Math.ceil(batch.people.length / 2);
      const parts = await Promise.all([batch.people.slice(0, half), batch.people.slice(half)]
        .map(people => scoreWithinLimits(narrowBatch(batch, people), scope)));
      return { matches: parts.flatMap(p => p.matches), skipped: parts.flatMap(p => p.skipped) };
    }
    const required = new Set(narrowBatch(batch, []).meetings.map(m => m.id));
    const own = batch.meetings.filter(m => !required.has(m.id)).sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
    if (own.length > 1) {
      const keep = new Set(own.slice(0, Math.ceil(own.length / 2)).map(m => m.id));
      return scoreWithinLimits({ ...batch, meetings: batch.meetings.filter(m => required.has(m.id) || keep.has(m.id)) }, scope);
    }
    const { emitTelemetryLog } = await import("@/lib/telemetry/server");
    emitTelemetryLog({ eventName: "intel.search.candidate_skipped", severity: "WARN",
      error: new Error("Intel candidate exceeds the Jev request limit"), attributes: { "operation.name": "matching" } });
    return { matches: [], skipped: batch.people.map(p => p.id) };
  }
}

export async function matchBatch(input: SearchInput, batch: Batch, corpus: IntelMeeting[], scope: UsageScope): Promise<Match[]> {
  const matches: Match[] = [];
  let remaining = batch.people;
  const batchMeetings = new Set(batch.meetings.map(m => m.id));
  const batchCorpus = corpus.filter(m => batchMeetings.has(m.id));
  for (let attempt = 0; attempt < 2 && remaining.length; attempt++) {
    const expected = new Set(remaining.map(p => p.id));
    const parsed = await searchStage("matching", () => scoreWithinLimits({ ...batch, people: remaining }, scope));
    if (new Set(parsed.matches.map(m => m.id)).size !== parsed.matches.length
      || parsed.matches.some(m => m.type !== "person" || !expected.has(m.id)))
      throw new Error("Invalid candidate scores. Please retry the search.");
    matches.push(...validateMatches({ matches: parsed.matches }, input, batchCorpus));
    const scored = new Set(matches.map(m => m.id));
    remaining = remaining.filter(p => !scored.has(p.id) && !parsed.skipped.includes(p.id));
  }
  if (remaining.length) throw new Error("Incomplete candidate scores. Please retry the search.");
  return matches;
}

export async function finalizeIntelSearch(workspace: WorkspaceContext, input: SearchInput, source: { text: string; url?: string }, candidates: Match[][], snapshot: string, freshCorpus?: IntelMeeting[]) {
  const ranked = [...new Map(candidates.flat().map(m => [m.id, m])).values()]
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.id.localeCompare(b.id));
  const parsed = { matches: ranked.map(({ id, type, score, relevance, reason, caveat, segmentIds, counterEvidenceIds }) =>
    ({ id, type, score, relevance, reason, caveat, segmentIds, counterEvidenceIds })) };
  // Recheck access, replacement transcripts and identities after the provider calls.
  const fresh = freshCorpus ?? await loadIntelMeetings(workspace);
  const freshCatalog = buildCatalog(fresh);
  const referenced = ranked.filter(match => match.type === "intel").map(match => match.id);
  if (corpusSnapshot(fresh) !== snapshot || (input.kind === "intel" && !freshCatalog.intel.some(i => i.id === input.id))
    || referenced.some(id => !freshCatalog.intel.some(i => i.id === id))) {
    throw new IntelInputError("Meeting or person note access or content changed during this search. Please try again.");
  }
  return { matches: validateMatches(parsed, input, fresh), catalog: freshCatalog };
}

export async function searchIntel(workspace: WorkspaceContext, input: SearchInput, corpus: IntelMeeting[], onProgress?: (completed: number, total: number) => Promise<void>, plan?: Awaited<ReturnType<typeof prepareIntelSearch>>, searchId?: string) {
  const { catalog, coverage, batches, source } = plan ?? await prepareIntelSearch(input, corpus);
  if (!batches.length) return { matches: [], source, coverage, catalog };
  const snapshot = corpusSnapshot(corpus);
  const anchor = corpus.find(meeting => !meeting.personNote);
  const scope = anchor ? { meetingId: anchor.id, searchId } : { meetingId: "", searchId, workspace };
  await assertWorkspaceHasProviderCredit(workspace);
  const candidates: Match[][] = new Array(batches.length);
  let completed = 0;
  const totalSteps = batches.length;
  await onProgress?.(0, totalSteps);
  let nextBatch = 0;
  let failed = false;
  async function worker() {
    while (!failed && nextBatch < batches.length) {
      const index = nextBatch++;
      const validated = await matchBatch(input, batches[index], corpus, scope);
      await onProgress?.(++completed, totalSteps);
      candidates[index] = validated;
    }
  }
  await Promise.all(Array.from({ length: Math.min(INTEL_SEARCH_PARALLEL_BATCHES, batches.length) }, () => worker().catch(error => { failed = true; throw error; })));
  const { matches, catalog: freshCatalog } = await finalizeIntelSearch(workspace, input, source, candidates, snapshot);
  return { matches, source, coverage, catalog: freshCatalog };
}
