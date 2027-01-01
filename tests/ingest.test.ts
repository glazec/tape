import { createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createElevenLabsTranscriptJob,
  normalizeElevenLabsWebhook,
} from "@/lib/vendors/elevenlabs";
import {
  createRecallDesktopSdkUpload,
  deleteScheduledRecallBot,
  findRecallRecordingMediaUrl,
  findRecallSpeakerTimelineUrl,
  findRecallVideoFrameArtifacts,
  sendRecallChatMessage,
  normalizeRecallWebhook,
  retrieveRecallBot,
  scheduleRecallBot,
  updateScheduledRecallBot,
} from "@/lib/vendors/recall";
import { generateOpenRouterChatReply } from "@/lib/vendors/openrouter";

const {
  applyElevenLabsTranscriptEvent,
  applyRecallMeetingEvent,
  getActiveTranscriptText,
  getMeetingTranslationLanguage,
  markVendorWebhookEventProcessed,
  markMeetingTranslationCompleted,
  markMeetingTranslationFailed,
  markMeetingTranslationQueued,
  recordVendorWebhookEvent,
  releaseVendorWebhookEventClaim,
  sendInngestEvent,
  MissingWebhookIdempotencyKeyError,
} = vi.hoisted(() => ({
  applyElevenLabsTranscriptEvent: vi.fn(),
  applyRecallMeetingEvent: vi.fn(),
  getActiveTranscriptText: vi.fn(),
  getMeetingTranslationLanguage: vi.fn(),
  markVendorWebhookEventProcessed: vi.fn(),
  markMeetingTranslationCompleted: vi.fn(),
  markMeetingTranslationFailed: vi.fn(),
  markMeetingTranslationQueued: vi.fn(),
  recordVendorWebhookEvent: vi.fn(),
  releaseVendorWebhookEventClaim: vi.fn(),
  sendInngestEvent: vi.fn(),
  MissingWebhookIdempotencyKeyError: class MissingWebhookIdempotencyKeyError extends Error {
    constructor() {
      super("Missing webhook idempotency key");
    }
  },
}));

vi.mock("@/db/client", () => ({
  db: { execute: vi.fn(async () => ({ rows: [{
    id: "event", kind: "enrich_transcript", attempts: 1,
    meeting_id: "11111111-1111-4111-8111-111111111111",
    job_id: "22222222-2222-4222-8222-222222222222",
  }] })) },
}));

vi.mock("@/lib/vendor-webhook-events", () => {
  return {
    MissingWebhookIdempotencyKeyError,
    markVendorWebhookEventProcessed,
    recordVendorWebhookEvent,
    releaseVendorWebhookEventClaim,
  };
});

vi.mock("@/lib/elevenlabs-transcripts", () => ({
  applyElevenLabsTranscriptEvent,
}));

vi.mock("@/lib/active-transcript-text", () => ({
  getActiveTranscriptText,
}));

vi.mock("@/lib/meeting-translation-jobs", () => ({
  markMeetingTranslationCompleted,
  markMeetingTranslationFailed,
  markMeetingTranslationQueued,
}));

vi.mock("@/lib/team-configuration", () => ({
  getMeetingTranslationLanguage,
}));

vi.mock("@/inngest/client", () => ({
  inngest: {
    send: sendInngestEvent,
  },
}));

vi.mock("@/lib/recall-meetings", () => ({
  applyRecallMeetingEvent,
}));

const elevenLabsWebhookSecret = "elevenlabs-webhook-secret";
const recallWebhookSecret = "whsec_cmVjYWxsLXdlYmhvb2stc2VjcmV0";

function signElevenLabsWebhook(rawBody: string) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = createHmac("sha256", elevenLabsWebhookSecret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");

  return `t=${timestamp},v0=${signature}`;
}

function signRecallWebhook(rawBody: string) {
  const messageId = "msg_test";
  const timestamp = Math.floor(Date.now() / 1000).toString();
  return signRecallWebhookWithTimestamp(rawBody, messageId, timestamp);
}

function signRecallWebhookWithTimestamp(
  rawBody: string,
  messageId: string,
  timestamp: string,
) {
  const key = Buffer.from(recallWebhookSecret.slice("whsec_".length), "base64");
  const signature = createHmac("sha256", key)
    .update(`${messageId}.${timestamp}.${rawBody}`)
    .digest("base64");

  return {
    "webhook-id": messageId,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`,
  };
}

async function postElevenLabsWebhook(
  body: unknown,
  signed = true,
  envSecret = elevenLabsWebhookSecret,
) {
  vi.stubEnv("ELEVENLABS_WEBHOOK_SECRET", envSecret);
  const { POST } = await import("@/app/api/elevenlabs/webhook/route");
  const rawBody = JSON.stringify(body);
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };

  if (signed) {
    headers["elevenlabs-signature"] = signElevenLabsWebhook(rawBody);
  }

  return POST(
    new Request("https://app.example.com/api/elevenlabs/webhook", {
      method: "POST",
      body: rawBody,
      headers,
    }),
  );
}

async function postRecallWebhook(
  body: unknown,
  signed = true,
  envSecret = recallWebhookSecret,
) {
  vi.stubEnv("RECALL_WEBHOOK_SECRET", envSecret);
  const { POST } = await import("@/app/api/recall/webhook/route");
  const rawBody = JSON.stringify(body);
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };

  if (signed) {
    Object.assign(headers, signRecallWebhook(rawBody));
  }

  return POST(
    new Request("https://app.example.com/api/recall/webhook", {
      method: "POST",
      body: rawBody,
      headers,
    }),
  );
}

async function postElevenLabsWebhookWithHeaders(
  body: unknown,
  headers: Record<string, string>,
) {
  vi.stubEnv("ELEVENLABS_WEBHOOK_SECRET", elevenLabsWebhookSecret);
  const { POST } = await import("@/app/api/elevenlabs/webhook/route");
  const rawBody = JSON.stringify(body);

  return POST(
    new Request("https://app.example.com/api/elevenlabs/webhook", {
      method: "POST",
      body: rawBody,
      headers: {
        "content-type": "application/json",
        ...headers,
      },
    }),
  );
}

async function postRecallWebhookWithHeaders(
  body: unknown,
  headers: Record<string, string>,
) {
  vi.stubEnv("RECALL_WEBHOOK_SECRET", recallWebhookSecret);
  const { POST } = await import("@/app/api/recall/webhook/route");
  const rawBody = JSON.stringify(body);

  return POST(
    new Request("https://app.example.com/api/recall/webhook", {
      method: "POST",
      body: rawBody,
      headers: {
        "content-type": "application/json",
        ...headers,
      },
    }),
  );
}

describe("vendor webhook normalization", () => {
  beforeEach(() => {
    recordVendorWebhookEvent.mockResolvedValue({
      inserted: true,
      processingStartedAt: new Date("2026-07-22T18:04:25.000Z"),
      shouldProcess: true,
    });
    releaseVendorWebhookEventClaim.mockResolvedValue(undefined);
    sendInngestEvent.mockResolvedValue(undefined);
    markVendorWebhookEventProcessed.mockResolvedValue(undefined);
    markMeetingTranslationCompleted.mockResolvedValue(undefined);
    markMeetingTranslationFailed.mockResolvedValue(undefined);
    markMeetingTranslationQueued.mockResolvedValue(undefined);
    getMeetingTranslationLanguage.mockResolvedValue("zh-CN");
    applyElevenLabsTranscriptEvent.mockResolvedValue({ action: "skip" });
    applyRecallMeetingEvent.mockResolvedValue({ action: "skip" });
    getActiveTranscriptText.mockResolvedValue("Transcript text");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
    markVendorWebhookEventProcessed.mockReset();
    markMeetingTranslationCompleted.mockReset();
    markMeetingTranslationFailed.mockReset();
    markMeetingTranslationQueued.mockReset();
    getMeetingTranslationLanguage.mockReset();
    recordVendorWebhookEvent.mockReset();
    releaseVendorWebhookEventClaim.mockReset();
    sendInngestEvent.mockReset();
    applyElevenLabsTranscriptEvent.mockReset();
    applyRecallMeetingEvent.mockReset();
    getActiveTranscriptText.mockReset();
  });

  it("normalizes Recall bot status webhooks", () => {
    expect(
      normalizeRecallWebhook({
        event: "bot.status_change",
        data: {
          data: {
            code: "done",
            sub_code: "recording_done",
            updated_at: "2026-06-23T12:00:00Z",
          },
          bot: {
            id: "bot_123",
            metadata: {
              requested_webhook_url:
                "https://app.example.com/api/recall/webhook",
              meeting_id: "meeting_456",
            },
          },
        },
      }),
    ).toEqual({
      eventType: "bot.status_change",
      botId: "bot_123",
      recordingId: null,
      meetingUrl: null,
      statusCode: "done",
      code: "done",
      subCode: "recording_done",
      updatedAt: "2026-06-23T12:00:00Z",
      metadata: {
        requested_webhook_url: "https://app.example.com/api/recall/webhook",
        meeting_id: "meeting_456",
      },
    });
  });

  it("normalizes Recall recording artifact webhooks", () => {
    expect(
      normalizeRecallWebhook({
        event: "recording.done",
        data: {
          data: {
            code: "done",
            sub_code: null,
            updated_at: "2026-06-23T12:05:00Z",
          },
          recording: {
            id: "rec_123",
            metadata: {},
          },
          bot: {
            id: "bot_123",
            metadata: {
              meetingId: "11111111-1111-4111-8111-111111111111",
            },
          },
        },
      }),
    ).toEqual({
      eventType: "recording.done",
      botId: "bot_123",
      recordingId: "rec_123",
      meetingUrl: null,
      statusCode: "done",
      code: "done",
      subCode: null,
      updatedAt: "2026-06-23T12:05:00Z",
      metadata: {
        meetingId: "11111111-1111-4111-8111-111111111111",
      },
    });
  });

  it("keeps compatibility with old Recall bot completion fixtures", () => {
    expect(
      normalizeRecallWebhook({
        event: "bot.done",
        data: {
          bot_id: "bot_123",
          recording_id: "rec_456",
          meeting_url: "https://meet.google.com/abc-defg-hij",
        },
      }),
    ).toEqual({
      eventType: "bot.done",
      botId: "bot_123",
      recordingId: "rec_456",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      statusCode: null,
      code: null,
      subCode: null,
      updatedAt: null,
      metadata: {},
    });
  });

  it("normalizes ElevenLabs speech to text webhooks", () => {
    expect(
      normalizeElevenLabsWebhook({
        type: "speech_to_text_transcription",
        data: {
          request_id: "req_123",
          webhook_metadata: {
            requestedWebhookUrl:
              "https://app.example.com/api/elevenlabs/webhook",
            meeting_id: "meeting_456",
          },
          transcription: {
            text: "Transcript text",
            entities: [
              {
                text: "Nascent.xyz",
                type: "organization",
                start: 0,
                end: 0.5,
              },
            ],
            words: [
              {
                text: "Transcript",
                type: "word",
                start: 0,
                end: 0.5,
                speaker_id: "speaker_0",
              },
            ],
          },
        },
      }),
    ).toEqual({
      eventType: "speech_to_text_transcription",
      type: "speech_to_text_transcription",
      requestId: "req_123",
      transcriptId: null,
      status: "completed",
      transcriptionText: "Transcript text",
      transcriptionEntities: [
        {
          source: "elevenlabs",
          type: "organization",
          value: "Nascent.xyz",
          start: 0,
          end: 0.5,
        },
      ],
      transcriptionWords: [
        {
          text: "Transcript",
          type: "word",
          start: 0,
          end: 0.5,
          speakerId: "speaker_0",
        },
      ],
      metadata: {
        requestedWebhookUrl: "https://app.example.com/api/elevenlabs/webhook",
        meeting_id: "meeting_456",
      },
    });
  });

  it("normalizes ElevenLabs all entity detection fields", () => {
    expect(
      normalizeElevenLabsWebhook({
        type: "speech_to_text_transcription",
        data: {
          request_id: "req_123",
          webhook_metadata: {
            meeting_id: "meeting_456",
          },
          transcription: {
            text: "Darko mentioned 20 million.",
            entities: [
              {
                text: "Darko",
                entity_type: "name",
                start_char: 0,
                end_char: 5,
              },
              {
                text: "20 million",
                entity_type: "money",
                start_char: 16,
                end_char: 26,
              },
            ],
          },
        },
      }),
    ).toMatchObject({
      transcriptionEntities: [
        {
          source: "elevenlabs",
          type: "name",
          value: "Darko",
          start: 0,
          end: 5,
        },
        {
          source: "elevenlabs",
          type: "money",
          value: "20 million",
          start: 16,
          end: 26,
        },
      ],
    });
  });

  it("keeps compatibility with old ElevenLabs transcript completion fixtures", () => {
    expect(
      normalizeElevenLabsWebhook({
        event: "transcript.completed",
        transcript_id: "tr_123",
        status: "completed",
      }),
    ).toEqual({
      eventType: "transcript.completed",
      type: "transcript.completed",
      requestId: null,
      transcriptId: "tr_123",
      status: "completed",
      transcriptionText: null,
      metadata: {},
    });
  });

  it("accepts real ElevenLabs webhook payloads through the route", async () => {
    const payload = {
      type: "speech_to_text_transcription",
      data: {
        request_id: "req_123",
        webhook_metadata: {},
        transcription: {
          text: "Transcript text",
        },
      },
    };
    const response = await postElevenLabsWebhook(payload);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      received: true,
      event: {
        eventType: "speech_to_text_transcription",
        requestId: "req_123",
      },
    });
    expect(recordVendorWebhookEvent).toHaveBeenCalledWith({
      provider: "elevenlabs",
      eventType: "speech_to_text_transcription",
      idempotencyKey: "req_123",
      payload,
    });
    expect(applyElevenLabsTranscriptEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "speech_to_text_transcription",
        requestId: "req_123",
        transcriptionText: "Transcript text",
      }),
    );
  });

  it("queues original polish without automatic translation for mostly Chinese transcripts", async () => {
    applyElevenLabsTranscriptEvent.mockResolvedValueOnce({
      action: "complete",
      meetingFinalized: true,
      meetingId: "11111111-1111-4111-8111-111111111111",
      text: "今天我们先聊 IOSG portfolio，然后看 OpenAI API 成本和下周安排。",
      transcriptJobId: "22222222-2222-4222-8222-222222222222",
    });
    getActiveTranscriptText.mockResolvedValueOnce(
      "今天我们先聊 IOSG portfolio，然后看 OpenAI API 成本和下周安排。",
    );

    const response = await postElevenLabsWebhook({
      type: "speech_to_text_transcription",
      data: {
        request_id: "req_123",
        webhook_metadata: {
          meetingId: "11111111-1111-4111-8111-111111111111",
          transcriptJobId: "22222222-2222-4222-8222-222222222222",
        },
        transcription: {
          text: "今天我们先聊 IOSG portfolio，然后看 OpenAI API 成本和下周安排。",
        },
      },
    });

    expect(response.status).toBe(200);
    expect(markMeetingTranslationCompleted).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "zh-CN",
      "22222222-2222-4222-8222-222222222222",
    );
    expect(markMeetingTranslationQueued).not.toHaveBeenCalled();
    expect(sendInngestEvent).toHaveBeenCalledWith({
      id: "transcript-enrichment:22222222-2222-4222-8222-222222222222",
      name: "meeting/enrich.transcript",
      data: {
        meetingId: "11111111-1111-4111-8111-111111111111",
        transcriptJobId: "22222222-2222-4222-8222-222222222222",
        translateTranscript: false,
        translationLanguage: "zh-CN",
        sendCompletionEmail: true,
      },
    });
    expect(markMeetingTranslationFailed).not.toHaveBeenCalled();
  });

  it("queues Chinese transcript translation when the team selects English", async () => {
    getMeetingTranslationLanguage.mockResolvedValue("en");
    applyElevenLabsTranscriptEvent.mockResolvedValueOnce({
      action: "complete",
      meetingFinalized: true,
      meetingId: "11111111-1111-4111-8111-111111111111",
      text: "今天我们先聊基金表现，然后讨论下周安排和后续工作。",
      transcriptJobId: "22222222-2222-4222-8222-222222222222",
    });
    getActiveTranscriptText.mockResolvedValueOnce(
      "今天我们先聊基金表现，然后讨论下周安排和后续工作。",
    );

    const response = await postElevenLabsWebhook({
      type: "speech_to_text_transcription",
      data: {
        request_id: "req_123",
        webhook_metadata: {
          meetingId: "11111111-1111-4111-8111-111111111111",
          transcriptJobId: "22222222-2222-4222-8222-222222222222",
        },
        transcription: {
          text: "今天我们先聊基金表现，然后讨论下周安排和后续工作。",
        },
      },
    });

    expect(response.status).toBe(200);
    expect(markMeetingTranslationQueued).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    );
    expect(sendInngestEvent).toHaveBeenCalledWith({
      id: "transcript-enrichment:22222222-2222-4222-8222-222222222222",
      name: "meeting/enrich.transcript",
      data: {
        meetingId: "11111111-1111-4111-8111-111111111111",
        transcriptJobId: "22222222-2222-4222-8222-222222222222",
        translateTranscript: true,
        translationLanguage: "en",
        sendCompletionEmail: true,
      },
    });
  });

  it("uses the complete active transcript to choose multipart translation", async () => {
    getMeetingTranslationLanguage.mockResolvedValue("en");
    applyElevenLabsTranscriptEvent.mockResolvedValueOnce({
      action: "complete",
      meetingFinalized: true,
      meetingId: "11111111-1111-4111-8111-111111111111",
      text: "We have the final update and this is the end.",
      transcriptJobId: "22222222-2222-4222-8222-222222222222",
    });
    getActiveTranscriptText.mockResolvedValueOnce(
      "今天我们讨论基金表现、项目进展、团队安排、市场变化和后续工作。\nWe have the final update and this is the end.",
    );

    const response = await postElevenLabsWebhook({
      type: "speech_to_text_transcription",
      data: {
        request_id: "req_123",
        webhook_metadata: {
          meetingId: "11111111-1111-4111-8111-111111111111",
          transcriptJobId: "22222222-2222-4222-8222-222222222222",
        },
        transcription: {
          text: "We have the final update and this is the end.",
        },
      },
    });

    expect(response.status).toBe(200);
    expect(markMeetingTranslationQueued).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    );
  });

  it("accepts copied ElevenLabs webhook secret values", async () => {
    const response = await postElevenLabsWebhook(
      {
        type: "speech_to_text_transcription",
        data: {
          request_id: "req_123",
          webhook_metadata: {},
          transcription: {
            text: "Transcript text",
          },
        },
      },
      true,
      `${elevenLabsWebhookSecret}\n`,
    );

    expect(response.status).toBe(200);
  });

  it("skips ElevenLabs transcript persistence for duplicate webhooks", async () => {
    recordVendorWebhookEvent.mockResolvedValueOnce({
      inserted: false,
      processed: true,
      shouldProcess: false,
    });

    const response = await postElevenLabsWebhook({
      type: "speech_to_text_transcription",
      data: {
        request_id: "req_123",
        webhook_metadata: {
          meetingId: "11111111-1111-4111-8111-111111111111",
          transcriptJobId: "22222222-2222-4222-8222-222222222222",
        },
        transcription: {
          text: "Transcript text",
        },
      },
    });

    expect(response.status).toBe(200);
    expect(applyElevenLabsTranscriptEvent).not.toHaveBeenCalled();
  });

  it("asks ElevenLabs to retry unfinished duplicate webhooks", async () => {
    recordVendorWebhookEvent.mockResolvedValueOnce({
      inserted: false,
      processed: false,
      shouldProcess: false,
    });

    const response = await postElevenLabsWebhook({
      type: "speech_to_text_transcription",
      data: {
        request_id: "req_123",
        webhook_metadata: {
          meetingId: "11111111-1111-4111-8111-111111111111",
          transcriptJobId: "22222222-2222-4222-8222-222222222222",
        },
        transcription: {
          text: "Transcript text",
        },
      },
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      received: false,
      result: {
        action: "retry",
        reason: "processing",
      },
    });
    expect(applyElevenLabsTranscriptEvent).not.toHaveBeenCalled();
    expect(markVendorWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it("returns 400 for invalid ElevenLabs webhook payloads", async () => {
    const response = await postElevenLabsWebhook({
      type: "speech_to_text_transcription",
      data: {},
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid webhook payload",
    });
    expect(recordVendorWebhookEvent).not.toHaveBeenCalled();
    expect(applyElevenLabsTranscriptEvent).not.toHaveBeenCalled();
  });

  it("returns 500 when ElevenLabs webhook persistence fails", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    recordVendorWebhookEvent.mockRejectedValueOnce(new Error("db down"));

    try {
      const response = await postElevenLabsWebhook({
        type: "speech_to_text_transcription",
        data: {
          request_id: "req_123",
          webhook_metadata: {},
          transcription: {
            text: "Transcript text",
          },
        },
      });

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({
        error: "Webhook processing failed",
      });
      expect(applyElevenLabsTranscriptEvent).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        "ElevenLabs webhook processing failed",
        expect.objectContaining({
          eventType: "speech_to_text_transcription",
          idempotencyKey: "req_123",
        }),
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("releases the ElevenLabs processing claim when transcript persistence fails", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const processingStartedAt = new Date("2026-07-22T18:04:25.000Z");
    recordVendorWebhookEvent.mockResolvedValueOnce({
      inserted: true,
      processingStartedAt,
      shouldProcess: true,
    });
    applyElevenLabsTranscriptEvent.mockRejectedValueOnce(
      new Error("transcript write failed"),
    );

    try {
      const response = await postElevenLabsWebhook({
        type: "speech_to_text_transcription",
        data: {
          request_id: "req_123",
          webhook_metadata: {
            meetingId: "11111111-1111-4111-8111-111111111111",
            transcriptJobId: "22222222-2222-4222-8222-222222222222",
          },
          transcription: {
            text: "Transcript text",
          },
        },
      });

      expect(response.status).toBe(500);
      expect(releaseVendorWebhookEventClaim).toHaveBeenCalledWith({
        provider: "elevenlabs",
        idempotencyKey: "req_123",
        processingStartedAt,
      });
      expect(markVendorWebhookEventProcessed).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("rejects unsigned ElevenLabs webhook requests", async () => {
    const response = await postElevenLabsWebhook(
      {
        type: "speech_to_text_transcription",
        data: {
          request_id: "req_123",
          webhook_metadata: {},
          transcription: {
            text: "Transcript text",
          },
        },
      },
      false,
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid webhook signature",
    });
  });

  it("rejects invalid ElevenLabs webhook signatures", async () => {
    const response = await postElevenLabsWebhookWithHeaders(
      {
        type: "speech_to_text_transcription",
        data: {
          request_id: "req_123",
          webhook_metadata: {},
          transcription: {
            text: "Transcript text",
          },
        },
      },
      {
        "elevenlabs-signature": "t=1731705121,v0=invalid",
      },
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid webhook signature",
    });
  });

  it("accepts real Recall webhook payloads through the route", async () => {
    const payload = {
      event: "bot.status_change",
      data: {
        data: {
          code: "done",
          sub_code: "recording_done",
          updated_at: "2026-06-23T12:00:00Z",
        },
        bot: {
          id: "bot_123",
          metadata: {},
        },
      },
    };
    const response = await postRecallWebhook(payload);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      received: true,
      event: {
        eventType: "bot.status_change",
        botId: "bot_123",
        statusCode: "done",
      },
    });
    expect(recordVendorWebhookEvent).toHaveBeenCalledWith({
      provider: "recall",
      eventType: "bot.status_change",
      idempotencyKey: "msg_test",
      payload,
    });
    expect(applyRecallMeetingEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "bot.status_change",
        botId: "bot_123",
        statusCode: "done",
      }),
    );
  });

  it("accepts copied Recall webhook secret values", async () => {
    const response = await postRecallWebhook(
      {
        event: "bot.status_change",
        data: {
          data: {
            code: "done",
          },
          bot: {
            id: "bot_123",
            metadata: {},
          },
        },
      },
      true,
      `${recallWebhookSecret}\n`,
    );

    expect(response.status).toBe(200);
  });

  it("skips Recall meeting updates for duplicate webhooks", async () => {
    recordVendorWebhookEvent.mockResolvedValueOnce({
      inserted: false,
      processed: true,
      shouldProcess: false,
    });

    const response = await postRecallWebhook({
      event: "bot.status_change",
      data: {
        data: {
          code: "done",
          sub_code: "recording_done",
          updated_at: "2026-06-23T12:00:00Z",
        },
        bot: {
          id: "bot_123",
          metadata: {
            meetingId: "11111111-1111-4111-8111-111111111111",
          },
        },
      },
    });

    expect(response.status).toBe(200);
    expect(applyRecallMeetingEvent).not.toHaveBeenCalled();
  });

  it("asks Recall to retry unfinished duplicate bot status webhooks", async () => {
    recordVendorWebhookEvent.mockResolvedValueOnce({
      inserted: false,
      processed: false,
      shouldProcess: false,
    });

    const response = await postRecallWebhook({
      event: "bot.status_change",
      data: {
        data: {
          code: "done",
          sub_code: "recording_done",
          updated_at: "2026-06-23T12:00:00Z",
        },
        bot: {
          id: "bot_123",
          metadata: {
            meetingId: "11111111-1111-4111-8111-111111111111",
          },
        },
      },
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      received: false,
      result: {
        action: "retry",
        reason: "processing",
      },
    });
    expect(applyRecallMeetingEvent).not.toHaveBeenCalled();
    expect(markVendorWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it("releases a failed recording claim so the next Recall delivery can retry immediately", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    applyRecallMeetingEvent
      .mockRejectedValueOnce(
        new Error("Recall recording is not ready: timing_mismatch"),
      )
      .mockResolvedValueOnce({ action: "update" });
    const processingStartedAt = new Date("2026-07-22T18:04:25.000Z");
    recordVendorWebhookEvent.mockResolvedValue({
      inserted: true,
      processingStartedAt,
      shouldProcess: true,
    });
    const payload = {
      event: "recording.done",
      data: {
        data: {
          code: "done",
          sub_code: null,
          updated_at: "2026-07-22T18:04:24.599Z",
        },
        bot: {
          id: "bot_123",
          metadata: {
            meetingId: "11111111-1111-4111-8111-111111111111",
          },
        },
        recording: { id: "recording_123" },
      },
    };

    try {
      const firstResponse = await postRecallWebhook(payload);
      const secondResponse = await postRecallWebhook(payload);

      expect(firstResponse.status).toBe(500);
      expect(secondResponse.status).toBe(200);
      expect(releaseVendorWebhookEventClaim).toHaveBeenCalledExactlyOnceWith({
        provider: "recall",
        idempotencyKey: "msg_test",
        processingStartedAt,
      });
      expect(applyRecallMeetingEvent).toHaveBeenCalledTimes(2);
      expect(markVendorWebhookEventProcessed).toHaveBeenCalledExactlyOnceWith({
        provider: "recall",
        idempotencyKey: "msg_test",
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it("processes signed Recall Desktop SDK upload completion webhooks", async () => {
    recordVendorWebhookEvent.mockResolvedValueOnce({
      inserted: true,
      processingStartedAt: new Date("2026-07-22T18:04:25.000Z"),
      shouldProcess: true,
    });
    applyRecallMeetingEvent.mockResolvedValueOnce({
      action: "update",
      meetingId: "11111111-1111-4111-8111-111111111111",
      recallBotId: null,
      recallRecordingId: "recording_123",
      status: "processing",
    });

    const payload = {
      event: "sdk_upload.complete",
      data: {
        data: {
          code: "complete",
          sub_code: null,
          updated_at: "2026-07-08T12:00:00Z",
        },
        recording: {
          id: "recording_123",
          metadata: {},
        },
        sdk_upload: {
          id: "sdk_upload_123",
          metadata: {
            meetingId: "11111111-1111-4111-8111-111111111111",
            source: "local_recorder_sdk",
          },
        },
      },
    };
    const response = await postRecallWebhook(payload);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      received: true,
      event: {
        eventType: "sdk_upload.complete",
        botId: null,
        recordingId: "recording_123",
        statusCode: "complete",
      },
    });
    expect(applyRecallMeetingEvent).toHaveBeenCalledWith({
      eventType: "sdk_upload.complete",
      botId: null,
      recordingId: "recording_123",
      meetingUrl: null,
      statusCode: "complete",
      code: "complete",
      subCode: null,
      updatedAt: "2026-07-08T12:00:00Z",
      metadata: {
        meetingId: "11111111-1111-4111-8111-111111111111",
        source: "local_recorder_sdk",
      },
    });
    expect(markVendorWebhookEventProcessed).toHaveBeenCalledWith({
      provider: "recall",
      idempotencyKey: "msg_test",
    });
  });

  it.each([
    ["bot", "", null],
    ["sdk_upload", "", null],
    ["bot", null, null],
    ["bot", "connection_lost", "connection_lost"],
  ] as const)("records %s realtime endpoint failures with sub_code %j without failing the meeting", async (source, subCode, expected) => {
    const payload = {
      event: "realtime_endpoint.failed",
      data: {
        data: { code: "failed", sub_code: subCode },
        [source]: { id: "source_1", metadata: { meetingId: "meeting_1" } },
        recording: { id: "recording_1" },
      },
    };
    const response = await postRecallWebhook(payload);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ received: true, event: { subCode: expected } });
    expect(recordVendorWebhookEvent).toHaveBeenCalledWith(expect.objectContaining({ payload }));
    expect(markVendorWebhookEventProcessed).toHaveBeenCalledWith({
      provider: "recall",
      idempotencyKey: "msg_test",
    });
    expect(applyRecallMeetingEvent).not.toHaveBeenCalled();
  });

  it("keeps validation strict outside empty realtime endpoint subcodes", () => {
    const payload = (event: string, code: string, sub_code: unknown) => ({
      event, data: { bot: { id: "bot_1" }, data: { code, sub_code } },
    });
    expect(() => normalizeRecallWebhook(payload("bot.done", "done", ""))).toThrow();
    expect(() => normalizeRecallWebhook(payload("realtime_endpoint.done", "", ""))).toThrow();
    expect(() => normalizeRecallWebhook(payload("realtime_endpoint.done", "done", 1))).toThrow();
  });

  it("processes signed realtime endpoint statuses with an empty subcode as absent", async () => {
    const payload = {
      event: "realtime_endpoint.done",
      data: {
        data: { code: "done", sub_code: "" },
        bot: { id: "bot_123" },
        recording: { id: "recording_123" },
        realtime_endpoint: { id: "endpoint_123" },
      },
    };
    expect((await postRecallWebhook(payload, false)).status).toBe(401);
    expect(recordVendorWebhookEvent).not.toHaveBeenCalled();
    const response = await postRecallWebhook(payload);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      received: true, event: { eventType: payload.event, code: "done", subCode: null },
    });
    expect(recordVendorWebhookEvent).toHaveBeenCalledWith(expect.objectContaining({
      payload, idempotencyKey: "msg_test",
    }));
    expect(applyRecallMeetingEvent).not.toHaveBeenCalled();
    expect(markVendorWebhookEventProcessed).toHaveBeenCalledExactlyOnceWith({
      provider: "recall", idempotencyKey: "msg_test",
    });
  });

  it.each([
    ["realtime_endpoint.", "done", ""],
    ["realtime_endpoint.done", "", ""],
    ["realtime_endpoint.done", "done", 0],
    ["recording.done", "done", ""],
  ])("rejects malformed status %s (%j, %j)", async (event, code, sub_code) => {
    const response = await postRecallWebhook({
      event, data: { bot: { id: "bot_123" }, data: { code, sub_code } },
    });
    expect(response.status).toBe(400);
    expect(recordVendorWebhookEvent).not.toHaveBeenCalled();
    expect(applyRecallMeetingEvent).not.toHaveBeenCalled();
  });

  it("diagnoses signed Recall schema failures without logging event values or identifiers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const body = {
        event: "realtime_endpoint.private",
        data: { recording: { id: "private" }, data: { code: "private" } },
      };
      expect((await postRecallWebhook(body, false)).status).toBe(401);
      expect(warn).not.toHaveBeenCalled();
      expect((await postRecallWebhook(body)).status).toBe(400);
      expect(warn.mock.calls).toEqual([["Recall webhook validation failed", {
        family: "realtime_endpoint",
        bot: ["data.bot:invalid_type"],
        sdk: ["data.sdk_upload:invalid_type"],
      }]]);
      expect(recordVendorWebhookEvent).not.toHaveBeenCalled();
      expect(applyRecallMeetingEvent).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("returns 400 for invalid Recall webhook payloads", async () => {
    const response = await postRecallWebhook({
      event: "bot.status_change",
      data: {},
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid webhook payload",
    });
    expect(recordVendorWebhookEvent).not.toHaveBeenCalled();
    expect(applyRecallMeetingEvent).not.toHaveBeenCalled();
  });

  it("returns 500 when Recall webhook persistence fails", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    recordVendorWebhookEvent.mockRejectedValueOnce(new Error("db down"));

    try {
      const response = await postRecallWebhook({
        event: "bot.status_change",
        data: {
          data: {
            code: "done",
            sub_code: "recording_done",
            updated_at: "2026-06-23T12:00:00Z",
          },
          bot: {
            id: "bot_123",
            metadata: {},
          },
        },
      });

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({
        error: "Webhook processing failed",
      });
      expect(applyRecallMeetingEvent).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        "Recall webhook processing failed",
        expect.objectContaining({
          eventType: "bot.status_change",
          idempotencyKey: "msg_test",
        }),
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("rejects unsigned Recall webhook requests", async () => {
    const response = await postRecallWebhook(
      {
        event: "bot.status_change",
        data: {
          data: {
            code: "done",
            sub_code: "recording_done",
            updated_at: "2026-06-23T12:00:00Z",
          },
          bot: {
            id: "bot_123",
            metadata: {},
          },
        },
      },
      false,
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid webhook signature",
    });
  });

  it("rejects stale Recall webhook signatures", async () => {
    const payload = {
      event: "bot.status_change",
      data: {
        data: {
          code: "done",
          sub_code: "recording_done",
          updated_at: "2026-06-23T12:00:00Z",
        },
        bot: {
          id: "bot_123",
          metadata: {},
        },
      },
    };
    const rawBody = JSON.stringify(payload);
    const response = await postRecallWebhookWithHeaders(
      payload,
      signRecallWebhookWithTimestamp(rawBody, "msg_test", "1731705121"),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid webhook signature",
    });
    expect(recordVendorWebhookEvent).not.toHaveBeenCalled();
    expect(applyRecallMeetingEvent).not.toHaveBeenCalled();
  });

  it("rejects invalid Recall webhook signatures", async () => {
    const response = await postRecallWebhookWithHeaders(
      {
        event: "bot.status_change",
        data: {
          data: {
            code: "done",
            sub_code: "recording_done",
            updated_at: "2026-06-23T12:00:00Z",
          },
          bot: {
            id: "bot_123",
            metadata: {},
          },
        },
      },
      {
        "webhook-id": "msg_test",
        "webhook-timestamp": "1731705121",
        "webhook-signature": "v1,invalid",
      },
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid webhook signature",
    });
  });
});

describe("vendor job creation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("sends request correlation and usage metadata with the ElevenLabs webhook", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "elevenlabs-key\n");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ webhooks: [{
        webhook_url: "https://app.example.com/api/elevenlabs/webhook",
        webhook_id: "app-webhook", auth_type: "hmac",
        is_disabled: false, is_auto_disabled: false,
        usage: [{ usage_type: "Speech to Text" }],
      }] }))
      .mockResolvedValueOnce(Response.json({ request_id: "req_123" }));
    vi.stubGlobal("fetch", fetchMock);

    await createElevenLabsTranscriptJob({
      audioUrl: "https://cdn.example.com/audio.mp3",
      webhookUrl: "https://app.example.com/api/elevenlabs/webhook",
    });

    const [, init] = fetchMock.mock.calls[1];
    expect(init.headers).toEqual({ "xi-api-key": "elevenlabs-key" });
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.body.get("webhook")).toBe("true");
    expect(init.body.get("webhook_id")).toBe("app-webhook");
    expect(init.body.get("diarize")).toBe("true");
    expect(init.body.get("timestamps_granularity")).toBe("word");
    expect(JSON.parse(String(init.body.get("webhook_metadata")))).toEqual({
      keytermsUsed: false,
      requestedWebhookUrl: "https://app.example.com/api/elevenlabs/webhook",
      transcriptionModel: "scribe_v3",
    });
  });

  it("sends Recall webhook URL only as request correlation metadata", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "bot_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await scheduleRecallBot({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      webhookUrl: "https://app.example.com/api/recall/webhook",
    });

    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(String(init.body));

    expect(body).toMatchObject({
      meeting_url: "https://meet.google.com/abc-defg-hij",
      bot_name: "Tape Notetaker",
      automatic_leave: {
        waiting_room_timeout: 3600,
      },
      metadata: {
        requested_webhook_url: "https://app.example.com/api/recall/webhook",
      },
    });
    expect(body.automatic_video_output).toEqual({
      in_call_not_recording: {
        kind: "jpeg",
        b64_data: expect.any(String),
      },
      in_call_recording: {
        kind: "jpeg",
        b64_data: expect.any(String),
      },
    });
    expect(
      body.automatic_video_output.in_call_recording.b64_data.length,
    ).toBeGreaterThan(1000);
    expect(body.automatic_video_output.in_call_recording.b64_data).toBe(
      body.automatic_video_output.in_call_not_recording.b64_data,
    );
    expect(body.recording_config).toEqual({
      retention: { type: "timed", hours: 168 },
      video_mixed_participant_video_when_screenshare: "hide",
      realtime_endpoints: [
        {
          type: "webhook",
          url: "https://app.example.com/api/recall/realtime/webhook",
          events: [
            "participant_events.chat_message",
            "participant_events.speech_on",
            "participant_events.speech_off",
          ],
        },
      ],
    });
  });

  it.each([
    {
      localAppUrl: "https://meeting-note-dev.inevitable.tech",
      meetingUrl: "https://zoom.us/j/123456789",
      platform: "Zoom while local is running",
    },
    {
      localAppUrl: "",
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      platform: "Google Meet while local is offline",
    },
  ])(
    "keeps $platform chat on the durable Recall webhook",
    async ({ localAppUrl, meetingUrl }) => {
      vi.stubEnv("RECALL_API_KEY", "recall-key\n");
      vi.stubEnv("NEXT_PUBLIC_APP_URL", localAppUrl);
      vi.stubEnv(
        "RECALL_REALTIME_WEBHOOK_URL",
        "https://tape.example.com/api/recall/realtime/webhook",
      );
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ id: "bot_123" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      await scheduleRecallBot({
        meetingUrl,
        webhookUrl: "https://tape.example.com/api/recall/webhook",
      });

      const [, init] = fetchMock.mock.calls[0];
      const body = JSON.parse(String(init.body));

      expect(body.meeting_url).toBe(meetingUrl);
      expect(body.recording_config.realtime_endpoints).toEqual([
        {
          type: "webhook",
          url: "https://tape.example.com/api/recall/realtime/webhook",
          events: [
            "participant_events.chat_message",
            "participant_events.speech_on",
            "participant_events.speech_off",
          ],
        },
      ]);
    },
  );

  it("creates Recall Desktop SDK uploads with participant realtime events", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    vi.stubEnv("RECALL_WEBHOOK_SECRET", recallWebhookSecret);
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    vi.stubEnv("RECALL_REALTIME_WEBHOOK_URL", "https://app.example.com/api/recall/realtime/webhook");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "33333333-3333-4333-8333-333333333333",
          upload_token: "upload_token_123",
        }),
        {
          status: 201,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createRecallDesktopSdkUpload({
        metadata: {
          clientRecordingId: "local_recording_123",
          fallbackIntentId: "intent_123",
          meetingId: "11111111-1111-4111-8111-111111111111",
          source: "local_recorder_sdk",
        },
        webhookUrl:
          "http://0.0.0.0:8080/api/local-recorder/recordings/sdk-upload",
      }),
    ).resolves.toEqual({
      id: "33333333-3333-4333-8333-333333333333",
      upload_token: "upload_token_123",
    });

    const [url, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(String(init.body));
    expect(String(init.body)).not.toContain("0.0.0.0");

    expect(url).toBe("https://us-east-1.recall.ai/api/v1/sdk_upload/");
    expect(init).toMatchObject({
      method: "POST",
      headers: {
        Authorization: "Token recall-key",
        "Content-Type": "application/json",
        Accept: "application/json",
      },
    });
    expect(body).toEqual({
      metadata: {
        clientRecordingId: "local_recording_123",
        fallbackIntentId: "intent_123",
        meetingId: "11111111-1111-4111-8111-111111111111",
        source: "local_recorder_sdk",
      },
      recording_config: {
        retention: { type: "timed", hours: 168 },
        metadata: {
          clientRecordingId: "local_recording_123",
          fallbackIntentId: "intent_123",
          meetingId: "11111111-1111-4111-8111-111111111111",
          source: "local_recorder_sdk",
        },
        participant_events: {},
        realtime_endpoints: [
          {
            type: "webhook",
            url: expect.stringMatching(
              /^https:\/\/app\.example\.com\/api\/recall\/realtime\/webhook\/\?token=[A-Za-z0-9_-]+$/,
            ),
            events: [
              "participant_events.join",
              "participant_events.update",
              "participant_events.speech_on",
              "participant_events.speech_off",
            ],
          },
        ],
        video_mixed_mp4: {},
        video_mixed_participant_video_when_screenshare: "hide",
      },
    });
  });

  it("uses a custom Recall bot avatar when provided", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "bot_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await scheduleRecallBot({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      botName: "Deal Scribe",
      avatarJpegBase64: "custom-avatar",
      webhookUrl: "https://app.example.com/api/recall/webhook",
    });

    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(String(init.body));

    expect(body).toMatchObject({
      meeting_url: "https://meet.google.com/abc-defg-hij",
      bot_name: "Deal Scribe",
    });
    expect(body.automatic_video_output).toEqual({
      in_call_not_recording: {
        kind: "jpeg",
        b64_data: "custom-avatar",
      },
      in_call_recording: {
        kind: "jpeg",
        b64_data: "custom-avatar",
      },
    });
  });

  it("uses the configured Recall API base URL when scheduling bots", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    vi.stubEnv("RECALL_API_BASE_URL", "https://ap-northeast-1.recall.ai/");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "bot_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await scheduleRecallBot({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      webhookUrl: "https://app.example.com/api/recall/webhook",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://ap-northeast-1.recall.ai/api/v1/bot/",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("keeps local calendar bot updates on the durable Recall webhook", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    vi.stubEnv(
      "NEXT_PUBLIC_APP_URL",
      "https://meeting-note-dev.inevitable.tech",
    );
    vi.stubEnv(
      "RECALL_REALTIME_WEBHOOK_URL",
      "https://tape.example.com/api/recall/realtime/webhook",
    );
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "bot_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      updateScheduledRecallBot({
        botId: "bot_123",
        meetingUrl: "https://meet.google.com/new-link",
        startAt: "2026-06-30T13:00:00.000Z",
        metadata: {
          calendarEventId: "calendar_event_123",
          meetingId: "meeting_123",
        },
      }),
    ).resolves.toEqual({ id: "bot_123" });

    const [, init] = fetchMock.mock.calls[0];
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://us-east-1.recall.ai/api/v1/bot/bot_123/",
    );
    expect(init).toMatchObject({
      method: "PATCH",
      headers: {
        Authorization: "Token recall-key",
        "Content-Type": "application/json",
        Accept: "application/json",
      },
    });
    expect(JSON.parse(String(init.body))).toEqual({
      meeting_url: "https://meet.google.com/new-link",
      join_at: "2026-06-30T13:00:00.000Z",
      automatic_leave: {
        waiting_room_timeout: 3600,
      },
      automatic_video_output: {
        in_call_not_recording: {
          kind: "jpeg",
          b64_data: expect.any(String),
        },
        in_call_recording: {
          kind: "jpeg",
          b64_data: expect.any(String),
        },
      },
      recording_config: {
        retention: { type: "timed", hours: 168 },
        video_mixed_participant_video_when_screenshare: "hide",
        realtime_endpoints: [
          {
            type: "webhook",
            url: "https://tape.example.com/api/recall/realtime/webhook",
            events: [
              "participant_events.chat_message",
              "participant_events.speech_on",
              "participant_events.speech_off",
            ],
          },
        ],
      },
      metadata: {
        calendarEventId: "calendar_event_123",
        meetingId: "meeting_123",
      },
    });
  });

  it("sends chat replies through Recall", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "bot_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await sendRecallChatMessage({
      botId: "bot_123",
      message: "Answer from the bot",
      to: "16778240",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://us-east-1.recall.ai/api/v1/bot/bot_123/send_chat_message/",
      {
        method: "POST",
        headers: {
          Authorization: "Token recall-key",
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          message: "Answer from the bot",
          to: "16778240",
        }),
      },
    );
  });

  it("gets meeting chat answers from OpenRouter", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "openrouter-key\n");
    vi.stubEnv("OPENROUTER_MODEL", "qwen/qwen3.7-plus");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "Here is the answer." } }],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      generateOpenRouterChatReply({
        question: "What did we decide?",
        participantName: "Alice",
      }),
    ).resolves.toBe("Here is the answer.");

    const [, init] = fetchMock.mock.calls[0];
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://openrouter.ai/api/v1/chat/completions",
    );
    expect(init).toMatchObject({
      method: "POST",
      headers: {
        Authorization: "Bearer openrouter-key",
        "Content-Type": "application/json",
        Accept: "application/json",
        "HTTP-Referer": "https://app.example.com",
        "X-Title": "Meeting Note",
      },
    });
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: "qwen/qwen3.7-plus",
      messages: [
        expect.objectContaining({ role: "system" }),
        {
          role: "user",
          content: "Alice asked in the meeting chat:\nWhat did we decide?",
        },
      ],
    });
  });

  it("deletes a scheduled Recall bot before it joins", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      deleteScheduledRecallBot({ botId: "bot_123" }),
    ).resolves.toEqual({});

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://us-east-1.recall.ai/api/v1/bot/bot_123/",
      {
        method: "DELETE",
        headers: {
          Authorization: "Token recall-key",
          Accept: "application/json",
        },
      },
    );
  });

  it("treats a missing scheduled Recall bot as already deleted", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: "Not found." }), {
        status: 404,
        statusText: "Not Found",
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      deleteScheduledRecallBot({ botId: "missing_bot" }),
    ).resolves.toEqual({});
  });

  it("retrieves Recall bot details", async () => {
    vi.stubEnv("RECALL_API_KEY", "recall-key\n");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "bot_123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(retrieveRecallBot("bot_123")).resolves.toEqual({
      id: "bot_123",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://us-east-1.recall.ai/api/v1/bot/bot_123/",
      {
        method: "GET",
        headers: {
          Authorization: "Token recall-key",
          Accept: "application/json",
        },
      },
    );
  });

  it("extracts Recall recording media URLs", () => {
    expect(
      findRecallRecordingMediaUrl(
        {
          recordings: [
            {
              id: "rec_old",
              media_shortcuts: {
                video_mixed: {
                  data: { download_url: "https://recall.example.com/old.mp4" },
                },
              },
            },
            {
              id: "rec_123",
              media_shortcuts: {
                video_mixed: {
                  data: {
                    download_url: "https://recall.example.com/recording.mp4",
                  },
                },
              },
            },
          ],
        },
        "rec_123",
      ),
    ).toBe("https://recall.example.com/recording.mp4");
  });

  it("extracts video frame artifacts for the exact Recall recording", () => {
    expect(
      findRecallVideoFrameArtifacts(
        {
          recordings: [
            {
              id: "recording_old",
              started_at: "2026-07-09T10:00:00.000Z",
              media_shortcuts: {
                video_mixed: {
                  data: { download_url: "https://recall.example.com/old.mp4" },
                },
                participant_events: {
                  data: {
                    participant_events_download_url:
                      "https://recall.example.com/old-events.json",
                  },
                },
              },
            },
            {
              id: "recording_123",
              started_at: "2026-07-10T10:00:00.000Z",
              media_shortcuts: {
                video_mixed: {
                  data: {
                    download_url: "https://recall.example.com/video.mp4",
                  },
                },
                participant_events: {
                  data: {
                    participant_events_download_url:
                      "https://recall.example.com/events.json",
                  },
                },
              },
            },
          ],
        },
        "recording_123",
      ),
    ).toEqual({
      participantEventsUrl: "https://recall.example.com/events.json",
      recordingStartedAt: "2026-07-10T10:00:00.000Z",
      videoUrl: "https://recall.example.com/video.mp4",
    });
  });

  it("extracts video frame artifacts from a direct Desktop SDK recording", () => {
    expect(
      findRecallVideoFrameArtifacts(
        {
          id: "recording_123",
          started_at: "2026-07-10T10:00:00.000Z",
          media_shortcuts: {
            video_mixed: {
              data: {
                download_url: "https://recall.example.com/sdk-video.mp4",
              },
            },
            participant_events: {
              data: {
                participant_events_download_url:
                  "https://recall.example.com/sdk-events.json",
              },
            },
          },
        },
        "recording_123",
      ),
    ).toEqual({
      participantEventsUrl: "https://recall.example.com/sdk-events.json",
      recordingStartedAt: "2026-07-10T10:00:00.000Z",
      videoUrl: "https://recall.example.com/sdk-video.mp4",
    });
  });

  it.each([
    [
      "a malformed nonempty video URL",
      "not-a-video-url",
      "https://recall.example.com/events.json",
      "2026-07-10T10:00:00.000Z",
    ],
    [
      "a malformed nonempty participant events URL",
      "https://recall.example.com/video.mp4",
      "not-an-events-url",
      "2026-07-10T10:00:00.000Z",
    ],
    [
      "a file video URL",
      "file:///etc/passwd",
      "https://recall.example.com/events.json",
      "2026-07-10T10:00:00.000Z",
    ],
    [
      "a file participant events URL",
      "https://recall.example.com/video.mp4",
      "file:///etc/passwd",
      "2026-07-10T10:00:00.000Z",
    ],
    [
      "an FTP video URL",
      "ftp://example.com/video.mp4",
      "https://recall.example.com/events.json",
      "2026-07-10T10:00:00.000Z",
    ],
    [
      "an FTP participant events URL",
      "https://recall.example.com/video.mp4",
      "ftp://example.com/video.mp4",
      "2026-07-10T10:00:00.000Z",
    ],
    [
      "a localhost HTTP video URL",
      "http://localhost/video.mp4",
      "https://recall.example.com/events.json",
      "2026-07-10T10:00:00.000Z",
    ],
    [
      "a localhost HTTP participant events URL",
      "https://recall.example.com/video.mp4",
      "http://localhost/video.mp4",
      "2026-07-10T10:00:00.000Z",
    ],
    [
      "a malformed nonempty recording timestamp",
      "https://recall.example.com/video.mp4",
      "https://recall.example.com/events.json",
      "July 10, 2026",
    ],
    [
      "a non-string video URL",
      123,
      "https://recall.example.com/events.json",
      "2026-07-10T10:00:00.000Z",
    ],
    [
      "a non-string participant events URL",
      "https://recall.example.com/video.mp4",
      { url: "https://recall.example.com/events.json" },
      "2026-07-10T10:00:00.000Z",
    ],
    [
      "a non-string recording timestamp",
      "https://recall.example.com/video.mp4",
      "https://recall.example.com/events.json",
      true,
    ],
  ])(
    "returns null for %s",
    (_case, videoUrl, participantEventsUrl, recordingStartedAt) => {
      expect(
        findRecallVideoFrameArtifacts(
          {
            recordings: [
              {
                id: "recording_123",
                started_at: recordingStartedAt,
                media_shortcuts: {
                  video_mixed: {
                    data: { download_url: videoUrl },
                  },
                  participant_events: {
                    data: {
                      participant_events_download_url: participantEventsUrl,
                    },
                  },
                },
              },
            ],
          },
          "recording_123",
        ),
      ).toBeNull();
    },
  );

  it.each([
    null,
    {},
    { recordings: {} },
    { recordings: [null] },
    {
      recordings: [
        {
          id: "recording_other",
          started_at: "2026-07-10T10:00:00.000Z",
          media_shortcuts: {
            video_mixed: {
              data: { download_url: "https://recall.example.com/video.mp4" },
            },
            participant_events: {
              data: {
                participant_events_download_url:
                  "https://recall.example.com/events.json",
              },
            },
          },
        },
      ],
    },
    {
      recordings: [
        {
          id: "recording_123",
          media_shortcuts: {
            video_mixed: {
              data: { download_url: "https://recall.example.com/video.mp4" },
            },
            participant_events: {
              data: {
                participant_events_download_url:
                  "https://recall.example.com/events.json",
              },
            },
          },
        },
      ],
    },
    {
      recordings: [
        {
          id: "recording_123",
          started_at: "2026-07-10T10:00:00.000Z",
          media_shortcuts: {
            video_mixed: { data: {} },
            participant_events: {
              data: {
                participant_events_download_url:
                  "https://recall.example.com/events.json",
              },
            },
          },
        },
      ],
    },
    {
      recordings: [
        {
          id: "recording_123",
          started_at: "2026-07-10T10:00:00.000Z",
          media_shortcuts: {
            video_mixed: {
              data: { download_url: "https://recall.example.com/video.mp4" },
            },
            participant_events: { data: {} },
          },
        },
      ],
    },
  ])("returns null for incomplete Recall video frame artifacts", (bot) => {
    expect(findRecallVideoFrameArtifacts(bot, "recording_123")).toBeNull();
  });

  it("extracts Recall speaker timeline URLs", () => {
    expect(
      findRecallSpeakerTimelineUrl(
        {
          recordings: [
            {
              id: "rec_123",
              media_shortcuts: {
                participant_events: {
                  data: {
                    speaker_timeline_download_url:
                      "https://recall.example.com/speaker-timeline.json",
                  },
                },
              },
            },
          ],
        },
        "rec_123",
      ),
    ).toBe("https://recall.example.com/speaker-timeline.json");
  });
});
