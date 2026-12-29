import { afterEach, describe, expect, it, vi } from "vitest";

const webhook = {
  webhook_id: "tape-hook",
  webhook_url: "https://app.example.com/api/elevenlabs/webhook",
  auth_type: "hmac",
  is_disabled: false,
  is_auto_disabled: false,
  usage: [{ usage_type: "Speech to Text" }],
};

describe("ElevenLabs vendor", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("looks up the saved transcript by transcription ID without uploading audio again", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "test-key");
    const saved = { text: "Done", words: [{ type: "word", text: "Done", start: 0, end: 1 }] };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(saved));
    vi.stubGlobal("fetch", fetchMock);
    const { getSavedElevenLabsTranscript } = await import("@/lib/vendors/elevenlabs");
    await expect(getSavedElevenLabsTranscript("request", "result_1")).resolves.toMatchObject(saved);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "https://api.elevenlabs.io/v1/speech-to-text/transcripts/result_1",
      expect.objectContaining({ method: "GET", headers: { "xi-api-key": "test-key" },
        redirect: "error", cache: "no-store", signal: expect.any(AbortSignal) }),
    );
  });

  it.each([
    { transcription_id: "other" }, { request_id: "other" }, { status: "processing" },
    { text: "" }, { words: [] }, { words: [{ type: "word", text: "missing timestamps" }] },
  ])("rejects mismatched or incomplete saved transcripts (%j)", async override => {
    vi.stubEnv("ELEVENLABS_API_KEY", "test-key");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      text: "Done", words: [{ type: "word", text: "Done", start: 0, end: 1 }], ...override,
    })));
    const { getSavedElevenLabsTranscript } = await import("@/lib/vendors/elevenlabs");
    await expect(getSavedElevenLabsTranscript("request", "result")).resolves.toBeNull();
  });

  it("targets only this app in a workspace with multiple transcription webhooks", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "eleven-key\n");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ webhooks: [
        { ...webhook, webhook_id: "other-hook", webhook_url: webhook.webhook_url + "/other" },
        { ...webhook, webhook_id: "retired", is_disabled: true },
        webhook,
      ] }))
      .mockResolvedValueOnce(Response.json({ request_id: "req_1" }));
    vi.stubGlobal("fetch", fetchMock);
    const { createElevenLabsTranscriptJob } = await import("@/lib/vendors/elevenlabs");
    await createElevenLabsTranscriptJob({
      audioUrl: "https://audio.example.com/recording.mp3",
      webhookUrl: webhook.webhook_url,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.elevenlabs.io/v1/workspace/webhooks?include_usages=true");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      headers: { "xi-api-key": "eleven-key" }, cache: "no-store", redirect: "error",
    });
    expect(fetchMock.mock.calls[0][1].body).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
    expect(init.body.getAll("webhook_id")).toEqual(["tape-hook"]);
  });

  it.each([
    ["no match", [{ ...webhook, webhook_url: "https://other.example.com/api/elevenlabs/webhook" }]],
    ["duplicate", [webhook, { ...webhook, webhook_id: "second-hook" }]],
    ["disabled", [{ ...webhook, is_disabled: true }]],
    ["automatically disabled", [{ ...webhook, is_auto_disabled: true }]],
    ["wrong usage", [{ ...webhook, usage: [{ usage_type: "ConvAI Settings" }] }]],
    ["wrong authentication", [{ ...webhook, auth_type: "none" }]],
    ["empty id", [{ ...webhook, webhook_id: " " }]],
  ])("does not submit audio when webhook selection fails (%s)", async (_, webhooks) => {
    vi.stubEnv("ELEVENLABS_API_KEY", "eleven-key");
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ webhooks }));
    vi.stubGlobal("fetch", fetchMock);
    const { createElevenLabsTranscriptJob } = await import("@/lib/vendors/elevenlabs");
    await expect(createElevenLabsTranscriptJob({
      audioUrl: "https://audio.example.com/private.mp3", webhookUrl: webhook.webhook_url,
    })).rejects.toThrow(/transcription webhook/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].body).toBeUndefined();
  });

  it("never falls back to workspace broadcast if the webhook directory is unavailable", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "eleven-key");
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("private provider details", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const { createElevenLabsTranscriptJob } = await import("@/lib/vendors/elevenlabs");
    await expect(createElevenLabsTranscriptJob({
      audioUrl: "https://audio.example.com/private.mp3", webhookUrl: webhook.webhook_url,
    })).rejects.toThrow("ElevenLabs webhook lookup failed with 503");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].body).toBeUndefined();
  });

  it("passes meeting vocabulary and relevant entity types into Scribe v3", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "eleven-key\n");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ webhooks: [webhook] }))
      .mockResolvedValueOnce(Response.json({ request_id: "req_123" }));
    vi.stubGlobal("fetch", fetchMock);

    const { createElevenLabsTranscriptJob } = await import(
      "@/lib/vendors/elevenlabs"
    );

    await createElevenLabsTranscriptJob({
      audioUrl: "https://audio.example.com/recording.mp3",
      webhookUrl: "https://app.example.com/api/elevenlabs/webhook",
      keyterms: ["IOSG", "TCG platform"],
      metadata: { meetingId: "meeting_123" },
    });

    const [, init] = fetchMock.mock.calls[1];
    const body = init.body as FormData;

    expect(body.get("model_id")).toBe("scribe_v3");
    expect(body.getAll("entity_detection")).toEqual([
      "organization", "name", "money", "product_or_service",
    ]);
    expect(body.get("detect_entities")).toBeNull();
    expect(body.getAll("keyterms")).toEqual(["IOSG", "TCG platform"]);
    expect(JSON.parse(String(body.get("webhook_metadata")))).toMatchObject({
      keytermsUsed: true,
      meetingId: "meeting_123",
      transcriptionModel: "scribe_v3",
    });
  });

  it("keeps keyterms inside provider limits before sending them", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "eleven-key");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ webhooks: [webhook] }))
      .mockResolvedValueOnce(Response.json({ request_id: "req_123" }));
    vi.stubGlobal("fetch", fetchMock);

    const { createElevenLabsTranscriptJob } = await import(
      "@/lib/vendors/elevenlabs"
    );

    await createElevenLabsTranscriptJob({
      audioUrl: "https://audio.example.com/recording.mp3",
      webhookUrl: "https://app.example.com/api/elevenlabs/webhook",
      keyterms: [" IOSG ", "iosg", "a".repeat(51), "Ledger"],
    });

    const [, init] = fetchMock.mock.calls[1];
    const body = init.body as FormData;

    expect(body.getAll("keyterms")).toEqual(["IOSG", "Ledger"]);
  });

  it("includes the ElevenLabs response body when job creation fails", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "eleven-key");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(Response.json({ webhooks: [webhook] })).mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            detail: {
              message: "source_url could not be fetched",
            },
          }),
          {
            status: 400,
            statusText: "Bad Request",
            headers: { "content-type": "application/json" },
          },
        ),
      ),
    );

    const { createElevenLabsTranscriptJob } = await import(
      "@/lib/vendors/elevenlabs"
    );

    await expect(
      createElevenLabsTranscriptJob({
        audioUrl: "https://audio.example.com/recording.mp3",
        webhookUrl: "https://app.example.com/api/elevenlabs/webhook",
      }),
    ).rejects.toThrow(
      'ElevenLabs transcript job failed with 400 Bad Request: {"detail":{"message":"source_url could not be fetched"}}',
    );
  });

  it("uploads prepared audio chunks synchronously without a webhook", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "eleven-key");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          text: "Chunk transcript",
          transcription_id: "chunk_123",
          words: [],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { transcribeElevenLabsAudioFile } = await import(
      "@/lib/vendors/elevenlabs"
    );

    await expect(
      transcribeElevenLabsAudioFile({
        audio: new Uint8Array([1, 2, 3]),
        fileName: "meeting-part-1.mp3",
        keyterms: ["IOSG"],
      }),
    ).resolves.toMatchObject({ transcription_id: "chunk_123" });

    const [, init] = fetchMock.mock.calls[0];
    const body = init.body as FormData;

    expect(body.get("file")).toBeInstanceOf(Blob);
    expect(body.get("model_id")).toBe("scribe_v3");
    expect(body.getAll("entity_detection")).toContain("product_or_service");
    expect(body.get("webhook")).toBeNull();
    expect(body.get("webhook_id")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(body.getAll("keyterms")).toEqual(["IOSG"]);
  });
});
