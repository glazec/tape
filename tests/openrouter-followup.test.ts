import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenRouterChatCompletion, generateMeetingFollowup } from "@/lib/vendors/openrouter";

const { recordUsage } = vi.hoisted(() => ({ recordUsage: vi.fn() }));
vi.mock("@/lib/provider-usage", () => ({
  recordOpenRouterCompletionUsage: recordUsage,
}));

const source = {
  title: "Meeting",
  startedAt: null,
  segments: [
    { id: "s1", speaker: "Alex", startMs: 0, text: "I will send the deck." },
  ],
};
const output = {
  todos: [
    {
      person: "Alex",
      text: "Alex will send the deck.",
      timing: null,
      evidence: [{ segmentId: "s1", quote: "I will send the deck." }],
    },
  ],
  dynamics: [], research: [],
};
const completion = (result: unknown) =>
  Response.json({
    id: "generation",
    model: "openai/gpt-6-luna",
    choices: [
      { finish_reason: "stop", message: { content: JSON.stringify(result) } },
    ],
    usage: { cost: 0.01 },
  });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function setup() {
  vi.stubEnv("AI_GATEWAY_API_KEY", "");
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.stubEnv("OPENROUTER_MODEL", "assistant-model");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("followup provider", () => {
  it("restores the original segment for each question citing the same research passage", async () => {
    const segment = { ...source.segments[0], id: "original-id", text: "Compare pricing and reliability." };
    const research = ["What does it cost?", "How reliable is it?"].map(question => ({
      question,
      context: segment.text,
      evidenceToCollect: "Compare providers.",
      evidence: [{ segmentId: "R1", quote: "@source" }],
    }));
    setup().mockResolvedValueOnce(completion({ todos: [], dynamics: [], research }));
    const result = await generateMeetingFollowup({ ...source, segments: [segment] });
    expect(result.research).toEqual(research.map(item => ({
      ...item,
      evidence: [{ segmentId: segment.id, quote: segment.text }],
    })));
  });

  const gatewayResponse = (content: string, status = "completed") => Response.json({
    status, model: "gpt-6-luna",
    output: [{ type: "message", content: [{ type: "output_text", text: content }] }],
    usage: { input_tokens: 100, output_tokens: 50 },
  });

  it("uses the gateway first without recording a fabricated OpenRouter charge", async () => {
    const fetch = setup().mockResolvedValue(gatewayResponse(JSON.stringify(output)));
    vi.stubEnv("AI_GATEWAY_API_KEY", "gateway-test-key");
    expect(await generateMeetingFollowup(source, "meeting-id")).toEqual(output);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe("https://aigateway.inevitable.tech/v1/responses");
    const request = JSON.parse(fetch.mock.calls[0][1].body);
    expect(request.model).toBe("cx/gpt-6-luna-low");
    expect(request.reasoning).toEqual({ effort: "low" });
    expect(request.store).toBe(false);
    expect(request.text.format.schema.properties.connections.items.required).toContain("mutual");
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it("keeps the long meeting research pass when the other followup sections need a retry", async () => {
    const segments = Array.from({ length: 20 }, (_, i) => ({ ...source.segments[0], id: `s${i}` }));
    segments[15].text = "Which operator has the lowest failure rate?";
    const item = { question: segments[15].text, context: "Alex needs failure data.",
      evidenceToCollect: "Compare failure rates." };
    const fetch = setup()
      .mockResolvedValueOnce(completion({ research: [{...item, refs: ["P16"]}] }))
      .mockResolvedValueOnce(completion({
        ...output,
        todos: output.todos.map(todo => ({
          ...todo, evidence: todo.evidence.map(ref => ({ ...ref, segmentId: "s999" })),
        })),
      }))
      .mockResolvedValueOnce(completion({ todos: [], dynamics: [], research: [] }));
    const result = await generateMeetingFollowup({ ...source, segments });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result.research).toEqual([{ ...item, evidence: [{ segmentId: "s15", quote: segments[15].text }] }]);
  });

  it("logs the gateway status without including the provider response", async () => {
    setup()
      .mockResolvedValueOnce(new Response("private provider response", { status: 503 }))
      .mockResolvedValueOnce(completion(output));
    vi.stubEnv("AI_GATEWAY_API_KEY", "gateway-test-key");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await generateMeetingFollowup(source, "meeting-id")).toEqual(output);
    expect(warn).toHaveBeenCalledExactlyOnceWith("meeting_followup_gateway_fallback", {
      meetingId: "meeting-id", reason: "http_error", status: 503,
    });
  });

  it.each(["timeout", "http", "empty", "incomplete", "invalid_json", "invalid_evidence"])(
    "falls back to OpenRouter when the gateway returns %s", async (failure) => {
      const fetch = setup();
      vi.stubEnv("AI_GATEWAY_API_KEY", "gateway-test-key");
      const timeout = vi.spyOn(AbortSignal, "timeout");
      if (failure === "timeout") fetch.mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
      else if (failure === "http") fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
      else if (failure === "empty") fetch.mockResolvedValueOnce(gatewayResponse(""));
      else if (failure === "incomplete") fetch.mockResolvedValueOnce(gatewayResponse(JSON.stringify(output), "incomplete"));
      else if (failure === "invalid_json") fetch.mockResolvedValueOnce(gatewayResponse("not JSON"));
      else fetch.mockResolvedValueOnce(gatewayResponse(JSON.stringify({ ...output, todos: [{ ...output.todos[0], evidence: [{ segmentId: "missing", quote: "invented" }] }] })));
      fetch.mockResolvedValueOnce(completion(output));
      expect(await generateMeetingFollowup(source, "meeting-id")).toEqual(output);
      expect(timeout).toHaveBeenNthCalledWith(1, 30_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer test-key");
      expect(JSON.parse(fetch.mock.calls[1][1].body).model).toBe("openai/gpt-6-luna");
      expect(recordUsage).toHaveBeenCalledOnce();
      timeout.mockRestore();
    },
  );

  it("sends explicit extraction reasoning instead of the assistant default", async () => {
    const fetch = setup().mockResolvedValue(completion({ items: [] }));
    await createOpenRouterChatCompletion({
      model: "z-ai/glm-5.3-flash", reasoningEffort: "max",
      messages: [{ role: "user", content: "Extract claims" }], maxTokens: 10000, temperature: 0,
    });
    expect(JSON.parse(fetch.mock.calls[0][1].body).reasoning).toEqual({ effort: "max" });
  });

  it("uses the tested model and full transcript with strict output and usage accounting", async () => {
    const fetch = setup().mockResolvedValue(completion(output));
    expect(await generateMeetingFollowup(source, "meeting-id")).toEqual(output);
    const request = JSON.parse(fetch.mock.calls[0][1].body);
    expect(request.model).toBe("openai/gpt-6-luna");
    expect(request.temperature).toBeUndefined();
    expect(request.reasoning).toEqual({ effort: "low" });
    expect(request.messages[0].content).toContain("Example 1: Do not infer a relationship from reported speech.");
    expect(request.messages[0].content).toContain("For each research item, choose evidence FIRST.");
    expect(request.response_format.json_schema.strict).toBe(true);
    expect(request.response_format.json_schema.schema.required).toContain("research");
    expect(request.response_format.json_schema.schema.required).toContain("ongoingProjects");
    expect(request.response_format.json_schema.schema.required).toContain("connections");
    expect(request.response_format.json_schema.schema.properties.connections.maxItems).toBeUndefined();
    expect(request.messages[0].content).toContain("debt financing, private credit sales");
    expect(request.messages[0].content).toContain("talked to, reviewed or invested in");
    expect(request.response_format.json_schema.schema.properties.research.items.required).toEqual(
      expect.arrayContaining(["question", "context", "evidenceToCollect", "evidence"]),
    );
    expect(request.messages[0].content).toContain(
      "Replace ALL personal and possessive pronouns",
    );
    expect(JSON.parse(request.messages[1].content)).toEqual({ transcript: { ...source, segments: source.segments.map((segment, index) => ({ ...segment, researchRef: `R${index + 1}` })) }, recentCompanyHints: [] });
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingId: "meeting-id",
        category: "assistant",
      }),
    );
  });

  it("retries invalid prose, then drops repeated pronoun items instead of saving them", async () => {
    const invalid = {
      ...output,
      todos: [
        { ...output.todos[0], text: "Alex says they will send the deck." },
      ],
    };
    const fetch = setup().mockImplementation(() => completion(invalid));
    await expect(generateMeetingFollowup(source)).resolves.toEqual({
      todos: [],
      dynamics: [], research: [],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(
      JSON.parse(fetch.mock.calls[1][1].body).messages[0].content,
    ).toContain("validation failure");
  });

  it("includes the naming turn alongside an indirect introduction in the review excerpts", async () => {
    const fetch = setup().mockResolvedValue(completion(output));
    const segments = [...source.segments,
      { id: "fund", speaker: "Alex", startMs: 1000, text: "North Sound would be a good fit." },
      { id: "offer", speaker: "Alex", startMs: 2000, text: "I can introduce you to a partner there." }];
    await generateMeetingFollowup({ ...source, segments });
    const input = JSON.parse(JSON.parse(fetch.mock.calls[0][1].body).messages[1].content);
    expect(input.introReview).toEqual(segments.slice(1).map((turn, i) => ({
      id: `s${i + 2}`, speaker: turn.speaker, text: turn.text,
    })));
  });

  it("restores source IDs for connections, actions and ongoing projects", async () => {
    const lead = { kind: "person", name: null, company: null, title: null, relationship: "met",
      context: "A contact from the meeting.", speakerSegmentId: "s1", evidence: [{ segmentId: "s1" }] };
    const project = { topic: "Pilot", update: "Alex is running a pilot.",
      evidence: [{ segmentId: "s1", quote: "I am running a pilot." }] };
    setup().mockResolvedValue(completion({ ...output, connections: [lead], ongoingProjects: [project] }));
    const segment = { ...source.segments[0], id: "original-segment-id", text: "I will send the deck. I am running a pilot." };
    const result = await generateMeetingFollowup({ ...source, segments: [segment] });
    expect(result.connections?.[0]).toMatchObject({ speakerSegmentId: segment.id, evidence: [{ segmentId: segment.id }] });
    expect(result.todos[0].evidence[0].segmentId).toBe(segment.id);
    expect(result.ongoingProjects?.[0].evidence[0].segmentId).toBe(segment.id);
  });

  it("only requests trust guidance with eligible attendees and restores its source IDs", async () => {
    const trust = { observation: "Alex described a rushed pitch.", suggestion: "Send context ahead of the meeting.", evidence: [{ segmentId: "s1" }] };
    const fetch = setup().mockResolvedValueOnce(completion(output)).mockResolvedValueOnce(completion({ ...output, trust: [trust] }));
    await generateMeetingFollowup(source);
    const segment = { ...source.segments[0], id: "original", trustEligible: true };
    expect((await generateMeetingFollowup({ ...source, segments: [segment] })).trust).toEqual([
      { ...trust, evidence: [{ segmentId: "original" }] },
    ]);
    const requestedKeys = fetch.mock.calls.map(([, init]) => JSON.parse(init.body).response_format.json_schema.schema.required);
    expect(requestedKeys[0]).not.toContain("trust");
    expect(requestedKeys[1]).toContain("trust");
  });

  it("recovers from a wrong evidence citation", async () => {
    const fetch = setup()
      .mockResolvedValueOnce(
        completion({
          ...output,
          todos: [
            {
              ...output.todos[0],
              evidence: [{ segmentId: "bad", quote: "invented" }],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(completion(output));
    expect(await generateMeetingFollowup(source)).toEqual(output);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps grounded items when one item still fails after the retry", async () => {
    const mixed = {
      todos: [
        output.todos[0],
        { ...output.todos[0], text: "Alex will send the deck to them." },
      ],
      dynamics: [], research: [],
    };
    setup().mockImplementation(() => completion(mixed));
    await expect(generateMeetingFollowup(source)).resolves.toEqual(output);
  });

  it("still fails when the provider never returns valid JSON", async () => {
    setup().mockImplementation(() =>
      Response.json({ choices: [{ finish_reason: "stop", message: { content: "not json" } }] }),
    );
    await expect(generateMeetingFollowup(source)).rejects.toThrow("explicit names");
  });

  it("sends a 900,000 character transcript in one request with its final segment intact", async () => {
    const fetch = setup().mockResolvedValue(completion(output));
    await generateMeetingFollowup({ ...source, segments: [...source.segments,
      { id: "long", speaker: "Alex", startMs: 1000, text: "x".repeat(900000) },
      { id: "last", speaker: "Alex", startMs: 2000, text: "Closing remark." }] });
    expect(fetch).toHaveBeenCalledTimes(1);
    const input = JSON.parse(JSON.parse(fetch.mock.calls[0][1].body).messages[1].content);
    expect(input.transcript.segments.at(-1).text).toBe("Closing remark.");
  });

  it("keeps multiple segments in chronological order after a provider context rejection", async () => {
    const fetch = setup().mockResolvedValueOnce(Response.json({
      error: { code: "context_length_exceeded" },
    }, { status: 400 })).mockImplementation(() => completion(output));
    await generateMeetingFollowup({ ...source, segments: [...source.segments,
      { id: "next", speaker: "Alex", startMs: 1000, text: "Thank you." }] });
    const requests = fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(requests.every(request => request.transforms.length === 0)).toBe(true);
    expect(requests.map(request => JSON.parse(request.messages[1].content).transcript.segments.map((s: { id: string }) => s.id)))
      .toEqual([["s1", "s2"], ["s1"], ["s2"]]);
  });

  it("propagates unrelated provider errors without splitting the transcript", async () => {
    const fetch = setup().mockResolvedValue(Response.json({ error: { message: "Invalid schema" } }, { status: 400 }));
    await expect(generateMeetingFollowup(source)).rejects.toThrow("400");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects citations to unseen text in a later part of the same segment", async () => {
    const fetch = setup().mockImplementation(() => completion(output));
    fetch.mockResolvedValueOnce(Response.json({ error: { message: "Maximum context length exceeded" } }, { status: 400 }));
    const text = "x".repeat(600001) + source.segments[0].text;
    await expect(generateMeetingFollowup({
      ...source, segments: [{ ...source.segments[0], text }],
    })).resolves.toEqual(output);
    const inputs = fetch.mock.calls.map(([, init]) => JSON.parse(JSON.parse(init.body).messages[1].content));
    const continuations = inputs.filter(input => input.previousFollowup);
    expect(continuations.length).toBeGreaterThan(0);
    expect(continuations.every(input => input.previousFollowup.todos.length === 0)).toBe(true);
  });

  it("reads every part of an oversized segment and carries earlier citations forward", async () => {
    const text = source.segments[0].text + "📝".repeat(310000) + " I will call Sam.";
    const updated = { ...output, todos: [...output.todos, {
      person: "Alex", text: "Alex will call Sam.", timing: null,
      evidence: [{ segmentId: "s1", quote: "I will call Sam." }],
    }] };
    const fetch = setup().mockImplementation((_url, init) => {
      const input = JSON.parse(JSON.parse(init.body).messages[1].content);
      const last = input.transcript.segments[0].text.endsWith("I will call Sam.");
      return completion(last ? updated : output);
    });
    fetch.mockResolvedValueOnce(new Response(null, { status: 413 }));
    const result = await generateMeetingFollowup({
      ...source, segments: [{ ...source.segments[0], text }],
    });
    expect(result).toEqual(updated);
    const inputs = fetch.mock.calls.map(([, init]) => JSON.parse(JSON.parse(init.body).messages[1].content));
    expect(inputs.length).toBeGreaterThan(1);
    expect(inputs.slice(2).every(input => input.previousFollowup.todos[0].evidence[0].segmentId === "s1")).toBe(true);
    expect(inputs.slice(1).map(input => input.transcript.segments[0].text).join("")).toBe(text);
    expect(inputs).toHaveLength(3);
  });
});
