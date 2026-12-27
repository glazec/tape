import assert from "node:assert/strict";
import * as hegel from "@hegeldev/hegel";
import * as g from "@hegeldev/hegel/generators";
import { test, vi } from "vitest";
import { buildTeamMeetingKey } from "@/lib/calendar-event-matching";
import { validateExtraction, buildCatalog } from "@/lib/intel/provenance";
import { parseMeetingFollowup } from "@/lib/meeting-followup";
import { getFollowupSourceHash } from "@/lib/meeting-followup-source";
import { classifyMeetingAttendeeEmails } from "@/lib/meeting-participant-access";
import { parseTranslationResponse } from "@/lib/meeting-translation";
import { prorateHourlyCostUsdMicros } from "@/lib/provider-usage";
import { buildTranscriptFullTextSearchQuery } from "@/lib/search";
import { applySpeakerAliasesToSegments } from "@/lib/speaker-alias-normalization";
import { mergeElevenLabsChunkTranscripts, planTranscriptChunks } from "@/lib/transcript-chunking";
import { isUploadMediaSizeAllowed, MAX_UPLOAD_MEDIA_BYTES } from "@/lib/upload-media";

vi.mock("@/db/client", () => ({ db: {} }));

function property(name: string, check: (tc: hegel.TestCase) => void) {
  test(name, () => hegel.test(check, {
    testCases: process.env.TAPE_EXPLORATION === "1" ? 10_000 : 100,
  }), 60_000);
}

const positive = g.integers({ minValue: 1, maxValue: 86_400_000 });

property("chunk ownership covers the recording and overlap words survive once", tc => {
  const duration = tc.draw(positive) + 3_600_000;
  const plans = planTranscriptChunks(duration);
  assert.equal(plans[0].ownershipStartMs, 0);
  assert.equal(plans.at(-1)?.ownershipEndMs, duration);
  const at = plans[0].ownershipEndMs + tc.draw(g.integers({ minValue: -4999, maxValue: 4999 }));
  const chunks = plans.map((plan, i) => {
    assert.ok(plan.endMs - plan.startMs <= 3_600_000);
    if (i) assert.equal(plan.ownershipStartMs, plans[i - 1].ownershipEndMs);
    const start = (at - plan.startMs) / 1000;
    return { plan, transcript: { words: i < 2 ? [{ start, end: start, text: "word" }] : [] } };
  });
  const { words } = mergeElevenLabsChunkTranscripts(chunks.reverse());
  assert.deepEqual(words.map(w => w.start), [at / 1000]);
});

property("automatic access excludes lookalike domains and duplicate recipients", tc => {
  const ids = tc.draw(g.arrays(g.integers({ minValue: 0, maxValue: 12 }), { maxSize: 24 }));
  const emails = ids.map(i => `user${i}@team.invalid`);
  const rows = emails.flatMap(email => [email.toUpperCase(), " " + email, email + ".outside"]);
  const result = classifyMeetingAttendeeEmails(rows, ["team.invalid"]);
  assert.deepEqual(result.internalEmails, [...new Set(emails)]);
});

property("calendar retries share a key only for the same workspace and occurrence", tc => {
  const time = tc.draw(positive);
  const input = { teamId: "one", startsAt: new Date(time), meetingUrl: "https://meet.google.com/abc-defg-hij" };
  const key = buildTeamMeetingKey(input);
  assert.equal(key, buildTeamMeetingKey({ ...input, startsAt: new Date(time) }));
  assert.notEqual(key, buildTeamMeetingKey({ ...input, teamId: "two" }));
  assert.notEqual(key, buildTeamMeetingKey({ ...input, startsAt: new Date(time + tc.draw(positive)) }));
});

property("upload size limits and metered duration respect their units", tc => {
  const delta = tc.draw(g.integers({ minValue: -1000, maxValue: 1000 }));
  assert.equal(isUploadMediaSizeAllowed(MAX_UPLOAD_MEDIA_BYTES + delta), delta <= 0);
  assert.equal(isUploadMediaSizeAllowed(delta), delta > 0);
  const duration = tc.draw(positive);
  const rate = tc.draw(positive);
  assert.ok(Math.abs(prorateHourlyCostUsdMicros(duration, rate) - duration * rate / 3600000) <= 0.500001);
});

property("search keeps Unicode tokens in the bound parameter", tc => {
  const query = tc.draw(g.text({ maxSize: 60 }));
  const result = buildTranscriptFullTextSearchQuery(query);
  const tokens = query.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!tokens) return assert.equal(result, null);
  assert.equal(result?.sql, buildTranscriptFullTextSearchQuery("example")?.sql);
  assert.deepEqual(result?.params, [tokens.join(" ")]);
});

property("translations follow source IDs and reject repeated IDs", tc => {
  const segments = Array.from({ length: tc.draw(g.integers({ minValue: 2, maxValue: 12 })) },
    (_, i) => ({ id: String(i), text: "Original " + i }));
  const translations = segments.map(s => ({ id: s.id, text: "译文 " + s.id }));
  const shuffled = tc.draw(g.permutations(translations));
  const parse = () => parseTranslationResponse({ segments, content: JSON.stringify({ translations: shuffled }) });
  assert.deepEqual(parse(), translations);
  shuffled[1] = shuffled[0];
  assert.throws(parse);
});

property("speaker corrections preserve evidence and invalidate previous followup sources", tc => {
  const id = String(tc.draw(positive));
  const segment = { id, text: "Call Alex", speaker: "old@example.invalid", startMs: tc.draw(positive) };
  const segments = applySpeakerAliasesToSegments([segment], [{ alias: segment.speaker, canonicalName: "Alex Chen" }]);
  assert.deepEqual(segments, [{ ...segment, speaker: "Alex Chen" }]);
  const source = { title: "Demo", startedAt: null, segments };
  const parse = (segmentId: string) => parseMeetingFollowup(JSON.stringify({
    todos: [{ person: "Alex Chen", text: "Alex Chen will call Alex.", timing: null, evidence: [{ segmentId, quote: segment.text }] }],
    dynamics: [], research: [],
  }), source);
  assert.equal(parse(id).todos[0].evidence[0].segmentId, id);
  assert.throws(() => parse("missing" + id));
  assert.notEqual(getFollowupSourceHash(source), getFollowupSourceHash({ ...source, segments: [segment] }));
});

property("Intel rejects foreign evidence and separates names across meetings", tc => {
  const id = String(tc.draw(positive));
  const meeting = { id, title: "Demo", startedAt: null, date: new Date(0).toISOString(),
    status: "ready" as const, transcriptJobStatus: null, aiIntel: null, aiFollowup: null,
    segments: [{ id, text: "Call Alex", speaker: "Alex", startMs: tc.draw(positive) }] };
  const foreign = "other" + id;
  const other = { ...meeting, id: foreign, segments: [{ ...meeting.segments[0], id: foreign }] };
  assert.equal(buildCatalog([meeting, other]).people.length, 2);
  const item = { kind: "plan", text: "Call Alex", importance: "high", speakerSegmentId: id, segmentIds: [id] };
  validateExtraction({ items: [item] }, meeting);
  assert.throws(() => validateExtraction({ items: [{ ...item, segmentIds: [id, foreign] }] }, meeting));
});
