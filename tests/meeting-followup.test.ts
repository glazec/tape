import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";

import {
  getTrustEligibleSegments,
  parseMeetingFollowup,
  type FollowupSource,
} from "@/lib/meeting-followup";
import {
  getConnectionsSourceHash,
  getCurrentMeetingFollowup,
  getFollowupSourceHash,
  upgradeFollowupHashesForRename,
} from "@/lib/meeting-followup-source";
import { FOLLOWUP_PROMPT_VERSION } from "@/lib/meeting-followup";

const source: FollowupSource = {
  title: "Discussion",
  startedAt: "2026-10-22T14:00:00Z",
  segments: [
    {
      id: "one",
      speaker: "Momir Amidzic",
      startMs: 120000,
      text: "We will discuss at IC tomorrow.",
    },
  ],
};
const result = {
  todos: [
    {
      person: "Momir Amidzic",
      text: "Momir Amidzic's team will discuss at IC.",
      timing: "tomorrow",
      evidence: [
        { segmentId: "one", quote: "We will discuss at IC tomorrow." },
      ],
    },
  ],
  dynamics: [], research: [],
};

it("limits trust guidance to named attendees in meetings of up to five people", () => {
  const segment = (speaker: string, participantEmail: string | null = null) => ({
    id: speaker, speaker, sourceSpeaker: speaker, personId: null, participantEmail,
  });
  const owner = { name: "Yiping Lu", email: "yiping@example.com" };
  const five = [
    segment("yiping", owner.email), segment("Ayman", "ayman@example.com"), segment("Maya"), segment("Speaker 4"), segment("IOSG Ventures"),
  ];
  expect([...getTrustEligibleSegments(five, owner)]).toEqual(["Ayman", "Maya"]);
  expect(getTrustEligibleSegments([...five, segment("Priya")], owner).size).toBe(0);
});

it("rejects trust guidance anchored to an ineligible speaker", () => {
  const trust = { observation: "Follows up in writing.", suggestion: "Send a short agenda.", evidence: [{ segmentId: "one" }] };
  const content = JSON.stringify({ ...result, trust: [trust] });
  expect(() => parseMeetingFollowup(content, source, { validateTrustEligibility: true })).toThrow("eligible attendee");
  expect(parseMeetingFollowup(content, source, { validateTrustEligibility: true, lenient: true }).trust).toEqual([]);
  expect(parseMeetingFollowup(content, {
    ...source, segments: [{ ...source.segments[0], trustEligible: true }],
  }, { validateTrustEligibility: true }).trust).toEqual([trust]);
});

describe("compact followup grounding", () => {
  const research = {
    question: "Does the optimization reduce cost per successful task?",
    context: "Momir requested evidence of actual customer savings.",
    evidenceToCollect: "Obtain task benchmarks with costs, quality and retries.",
    evidence: [{ segmentId: "research", quote: "We need evidence of actual customer savings." }],
  };
  const researchSource = {
    ...source,
    segments: [...source.segments, { id: "research", speaker: "Momir Amidzic", startMs: 180000, text: research.evidence[0].quote }],
  };

  it("accepts research questions without assigning a speaker as an owner", () => {
    const output = { ...result, research: [research] };
    expect(parseMeetingFollowup(JSON.stringify(output), researchSource)).toEqual(output);
  });

  it("rejects invented research quotes and drops only bad research in lenient mode", () => {
    const bad = { ...research, evidence: [{ segmentId: "research", quote: "Costs fell by 48%." }] };
    const output = { ...result, research: [research, bad] };
    expect(() => parseMeetingFollowup(JSON.stringify(output), researchSource)).toThrow("exactly");
    expect(parseMeetingFollowup(JSON.stringify(output), researchSource, { lenient: true })).toEqual({ ...result, research: [research] });
  });

  it("requires context for every research question", () => {
    expect(() => parseMeetingFollowup(JSON.stringify({ ...result, research: [{ ...research, context: "" }] }), researchSource)).toThrow();
  });

  it("keeps more than five grounded research items and resolves exact passage references", () => {
    const segments = Array.from({length: 7}, (_, i) => ({
      id: `segment-${i}`, speaker: "Momir", startMs: i, text: `What explains the outcome for cohort ${i}?`,
    }));
    const passages = new Map(segments.map((segment, i) =>
      [`R${i + 1}`, { segmentId: segment.id, quote: segment.text }]));
    const researchItems = segments.map((segment, i) => ({
      ...research, question: segment.text, evidence: [{segmentId: `R${i + 1}`, quote: "@source"}],
    }));
    const content = JSON.stringify({ todos: [], dynamics: [], research: researchItems });
    const parsed = parseMeetingFollowup(content, {...source, segments}, {researchPassages: passages});
    expect(parsed.research.map(item => item.evidence[0])).toEqual([...passages.values()]);
    expect(() => parseMeetingFollowup(content, {...source, segments})).toThrow();
  });

  it("preserves legacy summaries without fabricating research and still invalidates changed sources", () => {
    const legacy = { todos: result.todos, dynamics: result.dynamics };
    const meeting = {
      ...source, status: "ready", transcriptJobStatus: "completed",
      aiFollowup: { sourceHash: createHash("sha256").update(JSON.stringify([1, source])).digest("hex"), result: legacy },
    };
    expect(getCurrentMeetingFollowup(meeting)).toEqual({ ...legacy, research: [] });
    expect(getCurrentMeetingFollowup({ ...meeting, title: "Changed" })).toBeNull();
    expect(getCurrentMeetingFollowup({ ...meeting, aiFollowup: { ...meeting.aiFollowup, result: { ...legacy, research: [research] } } })).toBeNull();
  });

  it("preserves deployed version 2 actions and research after the connections prompt upgrade", () => {
    const storedResult = { ...result, research: [research] };
    const meeting = {
      ...researchSource, status: "ready", transcriptJobStatus: "completed",
      aiFollowup: { sourceHash: createHash("sha256").update(JSON.stringify([2, researchSource])).digest("hex"), result: storedResult },
    };
    expect(getCurrentMeetingFollowup(meeting)).toEqual(storedResult);
    expect(getCurrentMeetingFollowup({ ...meeting, title: "Changed" })).toBeNull();
  });

  it("matches quotes despite curly apostrophes and spacing", () => {
    const curly = {
      ...source,
      segments: [{ ...source.segments[0], text: "We’ll  discuss at IC tomorrow." }],
    };
    const item = {
      ...result.todos[0],
      evidence: [{ segmentId: "one", quote: "We'll discuss at IC tomorrow." }],
    };
    expect(
      parseMeetingFollowup(JSON.stringify({ ...result, todos: [item] }), curly).todos,
    ).toHaveLength(1);
  });

  it("drops only ungrounded items in lenient mode", () => {
    const bad = { ...result.todos[0], person: "Someone Else", text: "Someone Else will follow up." };
    expect(
      parseMeetingFollowup(
        JSON.stringify({ ...result, todos: [result.todos[0], bad] }),
        source,
        { lenient: true },
      ),
    ).toEqual(result);
  });

  it("accepts named team ownership while preserving pronouns in source quotes", () => {
    expect(parseMeetingFollowup(JSON.stringify(result), source)).toEqual(
      result,
    );
  });

  it.each([
    "he",
    "she",
    "they",
    "them",
    "their",
    "his",
    "her",
    "its",
    "we",
    "our",
    "you",
  ])("rejects generated %s references", (pronoun) => {
    const item = {
      ...result.todos[0],
      text: `Momir Amidzic says ${pronoun} will follow up.`,
    };
    expect(() =>
      parseMeetingFollowup(
        JSON.stringify({ todos: [item], dynamics: [], research: [] }),
        source,
      ),
    ).toThrow("pronouns");
  });

  it("rejects pronouns in timing too", () => {
    expect(() =>
      parseMeetingFollowup(
        JSON.stringify({
          ...result,
          todos: [{ ...result.todos[0], timing: "after their IC" }],
        }),
        source,
      ),
    ).toThrow("pronouns");
  });

  it("does not reject a real name containing He or You", () => {
    const named = {
      ...source,
      segments: [{ ...source.segments[0], speaker: "He You" }],
    };
    const item = {
      ...result.todos[0],
      person: "He You",
      text: "He You will discuss at IC.",
    };
    expect(
      parseMeetingFollowup(
        JSON.stringify({ todos: [item], dynamics: [], research: [] }),
        named,
      ).todos,
    ).toHaveLength(1);
  });

  it("distinguishes US and IT acronyms from personal pronouns", () => {
    const item = {
      ...result.todos[0],
      text: "Momir Amidzic will contact US IT teams.",
    };
    expect(
      parseMeetingFollowup(
        JSON.stringify({ todos: [item], dynamics: [], research: [] }),
        source,
      ).todos,
    ).toHaveLength(1);
  });

  it.each([
    { person: "Invented Person" },
    { text: "Their team will discuss at IC." },
    { text: "Momir Amidzicson will discuss at IC." },
    {
      evidence: [
        { segmentId: "old-segment", quote: "We will discuss at IC tomorrow." },
      ],
    },
    { evidence: [{ segmentId: "one", quote: "We will send a term sheet." }] },
    { evidence: [] },
  ])("rejects unsupported identity or evidence %j", (change) => {
    expect(() =>
      parseMeetingFollowup(
        JSON.stringify({
          ...result,
          todos: [{ ...result.todos[0], ...change }],
        }),
        source,
      ),
    ).toThrow();
  });

  it("allows no commitments without manufacturing tasks", () => {
    expect(parseMeetingFollowup('{"todos":[],"dynamics":[],"research":[]}', source)).toEqual({
      todos: [],
      dynamics: [], research: [],
    });
  });

  it("shares a saved followup across different display titles and team aliases", () => {
    const meeting = {
      ...source,
      status: "ready",
      transcriptJobStatus: "completed",
      followupSource: source,
      aiFollowup: { sourceHash: getFollowupSourceHash(source), result },
    };
    const readerView = {
      ...meeting,
      title: "A different workspace title",
      segments: [{ ...source.segments[0], speaker: "Momir" }],
    };
    expect(getCurrentMeetingFollowup(readerView)).toEqual(result);
    expect(getFollowupSourceHash(readerView)).toBe(
      getFollowupSourceHash(meeting),
    );
    expect(
      getCurrentMeetingFollowup({
        ...readerView,
        followupSource: {
          ...source,
          segments: [{ ...source.segments[0], text: "Corrected source" }],
        },
      }),
    ).toBeNull();
  });

  it("invalidates saved content after replacement, correction, name or date changes", () => {
    const meeting = {
      ...source,
      status: "ready",
      transcriptJobStatus: "completed",
      aiFollowup: { sourceHash: getFollowupSourceHash(source), result },
    };
    expect(getCurrentMeetingFollowup(meeting)).toEqual(result);
    for (const segmentChange of [
      { id: "new-generation" },
      { speaker: "Corrected Name" },
      { text: "Corrected transcript" },
      { startMs: 200000 },
    ]) {
      expect(
        getCurrentMeetingFollowup({
          ...meeting,
          segments: [{ ...source.segments[0], ...segmentChange }],
        }),
      ).toBeNull();
    }
    expect(
      getCurrentMeetingFollowup({ ...meeting, title: "Renamed" }),
    ).toEqual(result);
    expect(
      getCurrentMeetingFollowup({ ...meeting, startedAt: null }),
    ).toBeNull();
    expect(
      getCurrentMeetingFollowup({ ...meeting, status: "processing" }),
    ).toBeNull();
    expect(
      getCurrentMeetingFollowup({ ...meeting, transcriptJobStatus: "running" }),
    ).toBeNull();
    expect(
      getCurrentMeetingFollowup({ ...meeting, aiFollowup: { result } }),
    ).toBeNull();
  });

  it("uses version 8 for new followups while preserving version 7 saved results", () => {
    expect(FOLLOWUP_PROMPT_VERSION).toBe(8);
    for (const savedResult of [result, { ...result, connections: [] }]) {
      const sourceHash = createHash("sha256")
        .update(JSON.stringify(["untitled", 7, { startedAt: source.startedAt, segments: source.segments }]))
        .digest("hex");
      expect(getCurrentMeetingFollowup({
        ...source, status: "ready", transcriptJobStatus: "completed",
        aiFollowup: { sourceHash, result: savedResult },
      })).toEqual(savedResult);
      expect(getFollowupSourceHash(source)).not.toBe(sourceHash);
    }
  });

  it("keeps followups saved with the old title-bound hash until a rename upgrades them", () => {
    const titledHash = createHash("sha256")
      .update(JSON.stringify([FOLLOWUP_PROMPT_VERSION, source]))
      .digest("hex");
    const meeting = {
      ...source,
      status: "ready",
      transcriptJobStatus: "completed",
      aiFollowup: { sourceHash: titledHash, result },
    };
    expect(getCurrentMeetingFollowup(meeting)).toEqual(result);

    const upgraded = upgradeFollowupHashesForRename(meeting);
    expect(upgraded?.sourceHash).toBe(getFollowupSourceHash(source));
    expect(
      getCurrentMeetingFollowup({ ...meeting, title: "Renamed", aiFollowup: upgraded }),
    ).toEqual(result);
    expect(
      upgradeFollowupHashesForRename({ ...meeting, aiFollowup: upgraded }),
    ).toBeNull();
    expect(getConnectionsSourceHash({ ...source, title: "Renamed" })).toBe(
      getConnectionsSourceHash(source),
    );
  });
});
