import { z } from "zod";

import {
  ELEVENLABS_BATCH_MODEL,
  type ElevenLabsBatchModel,
} from "@/lib/elevenlabs-model";
import { buildTranscriptionKeyterms } from "@/lib/meeting-intelligence";

const oldElevenLabsWebhookSchema = z.object({
  event: z.string().min(1),
  transcript_id: z.string().min(1).optional().nullable(),
  status: z.string().min(1).optional().nullable(),
});

const transcriptionSchema = z.union([
  z.string().min(1),
  z.looseObject({
    text: z.string().optional().nullable(),
    status: z.string().optional().nullable(),
  }),
]);

const transcriptionWordSchema = z.looseObject({
  text: z.string(),
  type: z.string().optional().nullable(),
  start: z.number().optional().nullable(),
  end: z.number().optional().nullable(),
  speaker_id: z.string().optional().nullable(),
});

const transcriptionEntitySchema = z.looseObject({
  entity_type: z.string().optional().nullable(),
  end_char: z.number().optional().nullable(),
  text: z.string().optional().nullable(),
  type: z.string().optional().nullable(),
  start_char: z.number().optional().nullable(),
  value: z.string().optional().nullable(),
  start: z.number().optional().nullable(),
  end: z.number().optional().nullable(),
});

const elevenLabsWebhookSchema = z.object({
  type: z.string().min(1),
  data: z.object({
    request_id: z.string().min(1),
    webhook_metadata: z.record(z.string(), z.unknown()).optional().nullable(),
    transcription: transcriptionSchema.optional().nullable(),
  }),
});

const elevenLabsWebhookErrorSchema = z.object({
  type: z.literal("webhook_error"),
  request_id: z.string().min(1),
  error_message: z.string().min(1),
  webhook_metadata: z.record(z.string(), z.unknown()).nullish(),
});

const elevenLabsTranscriptInputSchema = z.object({
  audioUrl: z.url(),
  webhookUrl: z.url(),
  keyterms: z.array(z.string().trim().min(1)).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
});

const elevenLabsApiEnvSchema = z.object({
  ELEVENLABS_API_KEY: z.string().trim().min(1),
});
const ELEVENLABS_TRANSCRIPTION_TIMEOUT_MS = 2 * 60 * 60 * 1_000;

export function normalizeElevenLabsWebhook(payload: unknown) {
  const failure = elevenLabsWebhookErrorSchema.safeParse(payload);
  if (failure.success) {
    return {
      eventType: failure.data.type,
      type: failure.data.type,
      requestId: failure.data.request_id,
      transcriptId: null,
      status: "failed",
      errorMessage: failure.data.error_message,
      transcriptionText: null,
      metadata: failure.data.webhook_metadata ?? {},
    };
  }
  const realPayload = elevenLabsWebhookSchema.safeParse(payload);

  if (realPayload.success) {
    const transcription = realPayload.data.data.transcription ?? null;
    const transcriptionText =
      typeof transcription === "string"
        ? transcription
        : (transcription?.text ?? null);
    const transcriptionWords =
      typeof transcription === "object" && transcription !== null
        ? normalizeTranscriptionWords(transcription.words)
        : undefined;
    const transcriptionEntities =
      typeof transcription === "object" && transcription !== null
        ? normalizeTranscriptionEntities(transcription.entities)
        : undefined;
    const status =
      typeof transcription === "object" && transcription !== null
        ? (transcription.status ?? "completed")
        : "completed";

    return {
      eventType: realPayload.data.type,
      type: realPayload.data.type,
      requestId: realPayload.data.data.request_id,
      transcriptId: null,
      status,
      transcriptionText,
      ...(transcriptionEntities ? { transcriptionEntities } : {}),
      ...(transcriptionWords ? { transcriptionWords } : {}),
      metadata: realPayload.data.data.webhook_metadata ?? {},
    };
  }

  const parsed = oldElevenLabsWebhookSchema.parse(payload);

  return {
    eventType: parsed.event,
    type: parsed.event,
    requestId: null,
    transcriptId: parsed.transcript_id ?? null,
    status: parsed.status ?? null,
    transcriptionText: null,
    metadata: {},
  };
}

export function getElevenLabsWebhookIdempotencyKey(
  event: ReturnType<typeof normalizeElevenLabsWebhook>,
) {
  return event.requestId ?? event.transcriptId ?? null;
}

// The saved result is addressed by transcription_id. request_id identifies
// the callback and is not a substitute for a missing transcription_id.
export async function getSavedElevenLabsTranscript(requestId: string, transcriptionId: string) {
  if (!transcriptionId.trim() || transcriptionId === "." || transcriptionId === "..") return null;
  const env = elevenLabsApiEnvSchema.parse(process.env);
  const response = await fetch(
    `https://api.elevenlabs.io/v1/speech-to-text/transcripts/${encodeURIComponent(transcriptionId)}`,
    {
      method: "GET",
      headers: { "xi-api-key": env.ELEVENLABS_API_KEY },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`ElevenLabs result lookup failed with ${response.status}`);

  const saved = z.object({
    transcription_id: z.literal(transcriptionId).nullish(),
    request_id: z.literal(requestId).optional(),
    status: z.literal("completed").optional(),
    text: z.string().trim().min(1),
    words: z.array(transcriptionWordSchema),
    entities: z.array(z.unknown()).nullish(),
  }).safeParse(await response.json());
  if (!saved.success) return null;
  const words = saved.data.words.filter(word => word.type === "word" && word.text.trim());
  if (!words.length || words.some(word =>
    word.start == null || word.start < 0 || word.end == null || word.end < word.start
  )) return null;
  return saved.data;
}

// Without webhook_id, ElevenLabs broadcasts the transcript to every speech
// webhook in the workspace. Metadata alone does not select a destination.
async function transcriptionWebhookId(apiKey: string, webhookUrl: string) {
  const response = await fetch("https://api.elevenlabs.io/v1/workspace/webhooks?include_usages=true", {
    headers: { "xi-api-key": apiKey },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`ElevenLabs webhook lookup failed with ${response.status}`);
  }

  const { webhooks } = z.object({ webhooks: z.array(z.unknown()) }).parse(await response.json());
  const destination = z.object({
    webhook_id: z.string().trim().min(1),
    webhook_url: z.literal(webhookUrl),
    auth_type: z.literal("hmac"),
    is_disabled: z.literal(false),
    is_auto_disabled: z.literal(false),
    usage: z.array(z.object({ usage_type: z.string() })),
  });
  const matches = webhooks.flatMap((hook) => {
    const parsed = destination.safeParse(hook);
    return parsed.success && parsed.data.usage.some((use) => use.usage_type === "Speech to Text")
      ? [parsed.data.webhook_id] : [];
  });
  if (matches.length !== 1) {
    throw new Error("Expected one active ElevenLabs transcription webhook for this app");
  }
  return matches[0];
}

export async function createElevenLabsTranscriptJob(input: {
  audioUrl: string;
  webhookUrl: string;
  keyterms?: string[];
  metadata?: Record<string, string>;
}) {
  const parsedInput = elevenLabsTranscriptInputSchema.parse(input);
  const env = elevenLabsApiEnvSchema.parse(process.env);
  const keyterms = buildTranscriptionKeyterms(parsedInput.keyterms ?? []);
  const body = buildElevenLabsTranscriptForm(ELEVENLABS_BATCH_MODEL, keyterms);

  body.append("source_url", parsedInput.audioUrl);
  body.append("webhook", "true");
  body.append("webhook_id", await transcriptionWebhookId(env.ELEVENLABS_API_KEY, parsedInput.webhookUrl));
  body.append(
    "webhook_metadata",
    JSON.stringify({
      requestedWebhookUrl: parsedInput.webhookUrl,
      ...parsedInput.metadata,
      keytermsUsed: keyterms.length > 0,
      transcriptionModel: ELEVENLABS_BATCH_MODEL,
    }),
  );

  const response = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
    method: "POST",
    headers: {
      "xi-api-key": env.ELEVENLABS_API_KEY,
    },
    body,
    signal: AbortSignal.timeout(ELEVENLABS_TRANSCRIPTION_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(await buildElevenLabsErrorMessage(response));
  }

  return response.json();
}

export async function transcribeElevenLabsAudioFile(input: {
  audio: Uint8Array;
  fileName: string;
  keyterms?: string[];
  model?: ElevenLabsBatchModel;
}) {
  const env = elevenLabsApiEnvSchema.parse(process.env);
  const keyterms = buildTranscriptionKeyterms(input.keyterms ?? []);
  const body = buildElevenLabsTranscriptForm(
    input.model ?? ELEVENLABS_BATCH_MODEL,
    keyterms,
  );
  const audioBytes = new ArrayBuffer(input.audio.byteLength);
  new Uint8Array(audioBytes).set(input.audio);
  const audio = new Blob([audioBytes], { type: "audio/mpeg" });

  body.append("file", audio, input.fileName);

  const response = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
    method: "POST",
    headers: {
      "xi-api-key": env.ELEVENLABS_API_KEY,
    },
    body,
    signal: AbortSignal.timeout(ELEVENLABS_TRANSCRIPTION_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(await buildElevenLabsErrorMessage(response));
  }

  return response.json();
}

function buildElevenLabsTranscriptForm(
  model: ElevenLabsBatchModel,
  keyterms: string[],
) {
  const body = new FormData();
  body.append("model_id", model);
  body.append("diarize", "true");
  body.append("timestamps_granularity", "word");

  const entityTypes = model === "scribe_v2"
    ? ["all"]
    : ["organization", "name", "money", "product_or_service"];
  for (const type of entityTypes) {
    body.append("entity_detection", type);
  }
  for (const keyterm of keyterms) {
    body.append("keyterms", keyterm);
  }

  return body;
}

async function buildElevenLabsErrorMessage(response: Response) {
  const baseMessage = `ElevenLabs transcript job failed with ${response.status} ${response.statusText}`;
  const body = (await response.text().catch(() => "")).trim();

  if (!body) {
    return baseMessage;
  }

  return `${baseMessage}: ${body.slice(0, 1000)}`;
}

function normalizeTranscriptionWords(words: unknown) {
  if (!Array.isArray(words)) {
    return undefined;
  }

  const normalizedWords = words
    .map((word) => {
      const parsed = transcriptionWordSchema.safeParse(word);

      if (!parsed.success) {
        return null;
      }

      return {
        text: parsed.data.text,
        type: parsed.data.type ?? null,
        start: parsed.data.start ?? null,
        end: parsed.data.end ?? null,
        speakerId: parsed.data.speaker_id ?? null,
      };
    })
    .filter((word) => word !== null);

  return normalizedWords.length > 0 ? normalizedWords : undefined;
}

function normalizeTranscriptionEntities(entities: unknown) {
  if (!Array.isArray(entities)) {
    return undefined;
  }

  const normalizedEntities = entities
    .map((entity) => {
      const parsed = transcriptionEntitySchema.safeParse(entity);

      if (!parsed.success) {
        return null;
      }

      const value = parsed.data.text ?? parsed.data.value;
      const type = parsed.data.entity_type ?? parsed.data.type;

      if (!value || !type) {
        return null;
      }

      return {
        source: "elevenlabs" as const,
        type,
        value,
        start: parsed.data.start_char ?? parsed.data.start ?? null,
        end: parsed.data.end_char ?? parsed.data.end ?? null,
      };
    })
    .filter((entity) => entity !== null);

  return normalizedEntities.length > 0 ? normalizedEntities : undefined;
}
