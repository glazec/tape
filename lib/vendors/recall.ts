import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { DEFAULT_MEETING_BOT_NAME } from "@/lib/meeting-bot-constants";

import { createRecallDesktopRealtimeWebhookToken } from "@/lib/webhook-signatures";

const oldRecallWebhookSchema = z.object({
  event: z.string().min(1),
  data: z
    .object({
      bot_id: z.string().min(1).optional().nullable(),
      recording_id: z.string().min(1).optional().nullable(),
      meeting_url: z.url().optional().nullable(),
    })
    .refine((data) => data.bot_id || data.recording_id || data.meeting_url),
});

const recallMetadataSchema = z.record(z.string(), z.unknown());

const recallWebhookSchema = z.object({
  event: z.string().min(1),
  data: z.object({
    data: z.object({
      code: z.string().min(1),
      sub_code: z.string().min(1).optional().nullable(),
      updated_at: z.string().min(1).optional().nullable(),
    }),
    recording: z
      .object({
        id: z.string().min(1),
        metadata: recallMetadataSchema.optional().nullable(),
      })
      .optional()
      .nullable(),
    bot: z.object({
      id: z.string().min(1),
      metadata: recallMetadataSchema.optional().nullable(),
    }),
  }),
});

const recallSdkUploadWebhookSchema = z.object({
  event: z.string().min(1),
  data: z.object({
    data: z.object({
      code: z.string().min(1),
      sub_code: z.string().min(1).optional().nullable(),
      updated_at: z.string().min(1).optional().nullable(),
    }),
    recording: z
      .object({
        id: z.string().min(1),
        metadata: recallMetadataSchema.optional().nullable(),
      })
      .optional()
      .nullable(),
    sdk_upload: z.object({
      id: z.string().min(1),
      metadata: recallMetadataSchema.optional().nullable(),
    }),
  }),
});

const DEFAULT_RECALL_WAITING_ROOM_TIMEOUT_SECONDS = 60 * 60;

type RecallVideoOutput = {
  kind: "jpeg";
  b64_data: string;
};

type RecallAutomaticVideoOutput = {
  in_call_not_recording: RecallVideoOutput;
  in_call_recording: RecallVideoOutput;
};

let recallBotLogoJpegBase64: string | null = null;

function buildRecallBotVideoOutput(
  avatarJpegBase64: string,
): RecallAutomaticVideoOutput {
  const logo = avatarJpegBase64;

  return {
    in_call_not_recording: {
      kind: "jpeg",
      b64_data: logo,
    },
    in_call_recording: {
      kind: "jpeg",
      b64_data: logo,
    },
  };
}

function getRecallBotVideoOutput(input?: string | null) {
  if (input) {
    return buildRecallBotVideoOutput(input);
  }

  const logo = getRecallBotLogoJpegBase64();

  return buildRecallBotVideoOutput(logo);
}

const recallBotInputSchema = z.object({
  meetingUrl: z.url(),
  botName: z.string().trim().min(1).max(100).default(DEFAULT_MEETING_BOT_NAME),
  avatarJpegBase64: z.string().trim().min(1).optional(),
  startAt: z.iso.datetime().optional(),
  webhookUrl: z.url(),
  metadata: z.record(z.string(), z.string()).optional(),
});

const recallBotUpdateInputSchema = z.object({
  botId: z.string().trim().min(1),
  meetingUrl: z.url(),
  botName: z.string().trim().min(1).max(100).optional(),
  avatarJpegBase64: z.string().trim().min(1).optional(),
  startAt: z.iso.datetime(),
  metadata: z.record(z.string(), z.string()).optional(),
});

const recallChatMessageInputSchema = z.object({
  botId: z.string().trim().min(1),
  message: z.string().trim().min(1).max(4096),
  to: z.string().trim().min(1).optional(),
});

const recallDesktopSdkUploadInputSchema = z.object({
  webhookUrl: z.url(),
  metadata: z.record(z.string(), z.string()).optional(),
});

const recallBotDeleteInputSchema = z.object({
  botId: z.string().trim().min(1),
});

const recallCalendarInputSchema = z.object({
  oauthClientId: z.string().trim().min(1),
  oauthClientSecret: z.string().trim().min(1),
  oauthRefreshToken: z.string().trim().min(1),
  platform: z.enum(["google_calendar", "microsoft_outlook"]),
  metadata: z.record(z.string(), z.string()).optional(),
});

const recallCalendarUpdateInputSchema = z.object({
  calendarId: z.string().trim().min(1),
  oauthRefreshToken: z.string().trim().min(1).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
});

const recallCalendarDeleteInputSchema = z.object({
  calendarId: z.string().trim().min(1),
});

const recallCalendarEventListInputSchema = z.object({
  calendarId: z.string().trim().min(1),
  updatedAtGte: z.iso.datetime({ offset: true }).optional(),
  startTimeGte: z.iso.datetime().optional(),
  isDeleted: z.boolean().optional(),
});

const recallCalendarEventBotInputSchema = z.object({
  calendarEventId: z.string().trim().min(1),
  deduplicationKey: z.string().trim().min(1).max(2000),
  botName: z.string().trim().min(1).max(100).default(DEFAULT_MEETING_BOT_NAME),
  avatarJpegBase64: z.string().trim().min(1).optional(),
  joinAt: z.iso.datetime().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
});

const recallCalendarEventBotDeleteInputSchema = z.object({
  calendarEventId: z.string().trim().min(1),
});

const recallArtifactHttpsUrlSchema = z.url({ protocol: /^https$/ });

const recallVideoFrameArtifactsSchema = z.object({
  participantEventsUrl: recallArtifactHttpsUrlSchema,
  recordingStartedAt: z.iso.datetime(),
  videoUrl: recallArtifactHttpsUrlSchema,
});

const optionalRecallApiBaseUrl = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim() === "" ? undefined : value,
  z.string().trim().url().optional(),
);

const optionalRecallRealtimeWebhookUrl = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim() === "" ? undefined : value,
  z.string().trim().url().optional(),
);

const recallApiEnvSchema = z.object({
  RECALL_API_KEY: z.string().trim().min(1),
  RECALL_API_BASE_URL: optionalRecallApiBaseUrl,
});

const recallApiBaseUrlEnvSchema = z.object({
  RECALL_API_BASE_URL: optionalRecallApiBaseUrl,
});

const recallRealtimeWebhookEnvSchema = z.object({
  RECALL_REALTIME_WEBHOOK_URL: optionalRecallRealtimeWebhookUrl,
});

const DEFAULT_RECALL_API_BASE_URL = "https://us-east-1.recall.ai";
const RECALL_REALTIME_WEBHOOK_PATH = "/api/recall/realtime/webhook";
const RECALL_CHAT_MESSAGE_EVENT = "participant_events.chat_message";
const RECALL_PARTICIPANT_JOIN_EVENT = "participant_events.join";
const RECALL_PARTICIPANT_UPDATE_EVENT = "participant_events.update";
const RECALL_SPEECH_ON_EVENT = "participant_events.speech_on";
const RECALL_SPEECH_OFF_EVENT = "participant_events.speech_off";

function groqAudioEndpoint(scope: string) {
  const origin = process.env.TAPE_AUDIO_WEBSOCKET_URL;
  const secret = process.env.TAPE_AUDIO_SIGNING_SECRET;
  if (!origin || !secret) return [];
  const url = new URL(origin);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  const nonce = randomUUID();
  url.searchParams.set("scope", scope);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("signature", createHmac("sha256", secret)
    .update(`v1:${scope}:${nonce}`).digest("hex"));
  return [{ type: "websocket", url: url.href, events: ["audio_mixed_raw.data"] }];
}

function buildRecallRealtimeRecordingConfig(webhookUrl: string) {
  const audio = groqAudioEndpoint("bot");
  return {
    retention: { type: "timed", hours: 168 },
    ...(audio.length ? { audio_mixed_raw: {} } : {}),
    video_mixed_participant_video_when_screenshare: "hide",
    realtime_endpoints: [
      ...audio,
      {
        type: "webhook",
        url: webhookUrl,
        events: [
          RECALL_CHAT_MESSAGE_EVENT,
          RECALL_SPEECH_ON_EVENT,
          RECALL_SPEECH_OFF_EVENT,
        ],
      },
    ],
  };
}

function buildRecallDesktopSdkRealtimeRecordingConfig(
  webhookUrl: string,
  metadata?: Record<string, string>,
) {
  const audio = metadata?.meetingId ? groqAudioEndpoint(metadata.meetingId) : [];
  return {
    retention: { type: "timed", hours: 168 },
    ...(audio.length ? { audio_mixed_raw: {} } : {}),
    metadata,
    participant_events: {},
    video_mixed_mp4: {},
    video_mixed_participant_video_when_screenshare: "hide",
    realtime_endpoints: [
      ...audio,
      {
        type: "webhook",
        url: webhookUrl,
        events: [
          RECALL_PARTICIPANT_JOIN_EVENT,
          RECALL_PARTICIPANT_UPDATE_EVENT,
          RECALL_SPEECH_ON_EVENT,
          RECALL_SPEECH_OFF_EVENT,
        ],
      },
    ],
  };
}

function buildRecallRealtimeWebhookUrl(
  sourceUrl?: string,
  options?: { desktopSdk?: boolean },
) {
  const configuredUrl = recallRealtimeWebhookEnvSchema.parse(
    process.env,
  ).RECALL_REALTIME_WEBHOOK_URL;
  const baseUrl =
    configuredUrl ?? sourceUrl ?? process.env.NEXT_PUBLIC_APP_URL?.trim();

  if (!baseUrl) {
    throw new Error(
      "RECALL_REALTIME_WEBHOOK_URL or NEXT_PUBLIC_APP_URL is required",
    );
  }

  const url = configuredUrl
    ? new URL(configuredUrl)
    : new URL(RECALL_REALTIME_WEBHOOK_PATH, baseUrl);

  if (
    configuredUrl &&
    url.pathname.replace(/\/$/, "") !== RECALL_REALTIME_WEBHOOK_PATH
  ) {
    throw new Error(
      `RECALL_REALTIME_WEBHOOK_URL must use ${RECALL_REALTIME_WEBHOOK_PATH}`,
    );
  }

  if (options?.desktopSdk) {
    url.pathname = `${RECALL_REALTIME_WEBHOOK_PATH}/`;
    url.searchParams.set("token", createRecallDesktopRealtimeWebhookToken());
  } else {
    url.pathname = RECALL_REALTIME_WEBHOOK_PATH;
    url.search = "";
  }

  url.hash = "";

  return url.toString();
}

export function describeRejectedRecallWebhook(payload: unknown) {
  const event = payload && typeof payload === "object" && "event" in payload
    ? payload.event : null;
  const family = typeof event === "string"
    ? /^(bot|recording|sdk_upload|realtime_endpoint|transcript|participant_events|meeting_metadata|audio_mixed|video_mixed)\./.exec(event)?.[1]
    : null;
  const issues = (schema: z.ZodType) => schema.safeParse(payload).error?.issues.map(issue =>
    `${issue.path.slice(0, 3).join(".")}:${issue.code}`,
  ).slice(0, 5);
  return {
    family: family ?? "other",
    bot: issues(recallWebhookSchema),
    sdk: issues(recallSdkUploadWebhookSchema),
  };
}

// Endpoint status callbacks use an empty string for an absent subcode.
// Preserve the signed payload for storage and validate the full envelope below.
const emptyEndpointSubcode = z.looseObject({
  event: z.string().startsWith("realtime_endpoint."),
  data: z.looseObject({ data: z.looseObject({ sub_code: z.literal("") }) }),
});

export function normalizeRecallWebhook(payload: unknown) {
  const endpoint = emptyEndpointSubcode.safeParse(payload);
  if (endpoint.success) {
    const { data } = endpoint.data;
    payload = { ...endpoint.data, data: { ...data, data: { ...data.data, sub_code: null } } };
  }

  const realPayload = recallWebhookSchema.safeParse(payload);

  if (realPayload.success) {
    return {
      eventType: realPayload.data.event,
      botId: realPayload.data.data.bot.id,
      recordingId: realPayload.data.data.recording?.id ?? null,
      meetingUrl: null,
      statusCode: realPayload.data.data.data.code,
      code: realPayload.data.data.data.code,
      subCode: realPayload.data.data.data.sub_code ?? null,
      updatedAt: realPayload.data.data.data.updated_at ?? null,
      metadata: realPayload.data.data.bot.metadata ?? {},
    };
  }

  const sdkUploadPayload = recallSdkUploadWebhookSchema.safeParse(payload);

  if (sdkUploadPayload.success) {
    return {
      eventType: sdkUploadPayload.data.event,
      botId: null,
      recordingId: sdkUploadPayload.data.data.recording?.id ?? null,
      meetingUrl: null,
      statusCode: sdkUploadPayload.data.data.data.code,
      code: sdkUploadPayload.data.data.data.code,
      subCode: sdkUploadPayload.data.data.data.sub_code ?? null,
      updatedAt: sdkUploadPayload.data.data.data.updated_at ?? null,
      metadata:
        sdkUploadPayload.data.data.sdk_upload.metadata ??
        sdkUploadPayload.data.data.recording?.metadata ??
        {},
    };
  }

  const parsed = oldRecallWebhookSchema.parse(payload);

  return {
    eventType: parsed.event,
    botId: parsed.data.bot_id ?? null,
    recordingId: parsed.data.recording_id ?? null,
    meetingUrl: parsed.data.meeting_url ?? null,
    statusCode: null,
    code: null,
    subCode: null,
    updatedAt: null,
    metadata: {},
  };
}

export function getRecallWebhookIdempotencyKey(
  event: ReturnType<typeof normalizeRecallWebhook>,
  headers: Headers,
) {
  return (
    headers.get("webhook-id") ??
    headers.get("svix-id") ??
    event.botId ??
    event.recordingId ??
    null
  );
}

export function getRecallApiBaseUrl(env?: {
  RECALL_API_BASE_URL?: string | undefined;
}) {
  const parsedEnv = recallApiBaseUrlEnvSchema.parse(
    env ?? (process.env as { RECALL_API_BASE_URL?: string | undefined }),
  );

  return new URL(parsedEnv.RECALL_API_BASE_URL ?? DEFAULT_RECALL_API_BASE_URL)
    .origin;
}

export class RecallBotSchedulingError extends Error {
  constructor(public status: number, statusText: string) {
    super(`Recall bot scheduling failed with ${status} ${statusText}`);
  }
}

export async function scheduleRecallBot(input: {
  meetingUrl: string;
  botName?: string;
  avatarJpegBase64?: string;
  startAt?: string;
  webhookUrl: string;
  metadata?: Record<string, string>;
}) {
  const parsedInput = recallBotInputSchema.parse(input);
  const env = recallApiEnvSchema.parse(process.env);

  const response = await fetch(buildRecallApiUrl(env, "/api/v1/bot/"), {
    method: "POST",
    headers: {
      Authorization: `Token ${env.RECALL_API_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      meeting_url: parsedInput.meetingUrl,
      bot_name: parsedInput.botName,
      join_at: parsedInput.startAt,
      automatic_leave: {
        waiting_room_timeout: DEFAULT_RECALL_WAITING_ROOM_TIMEOUT_SECONDS,
      },
      automatic_video_output: getRecallBotVideoOutput(
        parsedInput.avatarJpegBase64,
      ),
      recording_config: buildRecallRealtimeRecordingConfig(
        buildRecallRealtimeWebhookUrl(parsedInput.webhookUrl),
      ),
      metadata: {
        // Recall delivers bot status webhooks to dashboard configured endpoints. This metadata only correlates the request with our app URL.
        requested_webhook_url: parsedInput.webhookUrl,
        ...parsedInput.metadata,
      },
    }),
  });

  if (!response.ok) {
    throw new RecallBotSchedulingError(response.status, response.statusText);
  }

  return response.json();
}

export async function createRecallDesktopSdkUpload(input: {
  webhookUrl: string;
  metadata?: Record<string, string>;
}) {
  const parsedInput = recallDesktopSdkUploadInputSchema.parse(input);
  const env = recallApiEnvSchema.parse(process.env);

  const response = await fetch(buildRecallApiUrl(env, "/api/v1/sdk_upload/"), {
    method: "POST",
    headers: buildRecallJsonHeaders(env),
    body: JSON.stringify({
      recording_config: buildRecallDesktopSdkRealtimeRecordingConfig(
        buildRecallRealtimeWebhookUrl(parsedInput.webhookUrl, {
          desktopSdk: true,
        }),
        parsedInput.metadata,
      ),
      metadata: {
        ...parsedInput.metadata,
      },
    }),
  });

  if (!response.ok) {
    throw new Error(
      `Recall Desktop SDK upload creation failed with ${response.status} ${response.statusText}`,
    );
  }

  return response.json();
}

export async function retrieveRecallRecording(recordingId: string) {
  const env = recallApiEnvSchema.parse(process.env);
  const response = await fetch(
    buildRecallApiUrl(
      env,
      `/api/v1/recording/${encodeURIComponent(recordingId)}/`,
    ),
    {
      method: "GET",
      headers: buildRecallReadHeaders(env),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Recall recording retrieval failed with ${response.status} ${response.statusText}`,
    );
  }

  return response.json();
}

function getRecallBotLogoJpegBase64() {
  if (!recallBotLogoJpegBase64) {
    recallBotLogoJpegBase64 = readFileSync(
      join(process.cwd(), "assets", "meeting-bot-logo.jpg"),
    ).toString("base64");
  }

  return recallBotLogoJpegBase64;
}

export async function createRecallCalendar(input: {
  oauthClientId: string;
  oauthClientSecret: string;
  oauthRefreshToken: string;
  platform: "google_calendar" | "microsoft_outlook";
  metadata?: Record<string, string>;
}) {
  const parsedInput = recallCalendarInputSchema.parse(input);
  const env = recallApiEnvSchema.parse(process.env);

  const response = await fetch(buildRecallApiUrl(env, "/api/v2/calendars/"), {
    method: "POST",
    headers: buildRecallJsonHeaders(env),
    body: JSON.stringify({
      oauth_client_id: parsedInput.oauthClientId,
      oauth_client_secret: parsedInput.oauthClientSecret,
      oauth_refresh_token: parsedInput.oauthRefreshToken,
      platform: parsedInput.platform,
      metadata: parsedInput.metadata,
    }),
  });

  if (!response.ok) {
    throw new Error(
      `Recall calendar creation failed with ${response.status} ${response.statusText}`,
    );
  }

  return response.json();
}

export async function updateRecallCalendar(input: {
  calendarId: string;
  oauthRefreshToken?: string;
  metadata?: Record<string, string>;
}) {
  const parsedInput = recallCalendarUpdateInputSchema.parse(input);
  const env = recallApiEnvSchema.parse(process.env);

  const response = await fetch(
    buildRecallApiUrl(
      env,
      `/api/v2/calendars/${encodeURIComponent(parsedInput.calendarId)}/`,
    ),
    {
      method: "PATCH",
      headers: buildRecallJsonHeaders(env),
      body: JSON.stringify({
        oauth_refresh_token: parsedInput.oauthRefreshToken,
        metadata: parsedInput.metadata,
      }),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Recall calendar update failed with ${response.status} ${response.statusText}`,
    );
  }

  return response.json();
}

export async function deleteRecallCalendar(input: { calendarId: string }) {
  const parsedInput = recallCalendarDeleteInputSchema.parse(input);
  const env = recallApiEnvSchema.parse(process.env);

  const response = await fetch(
    buildRecallApiUrl(
      env,
      `/api/v2/calendars/${encodeURIComponent(parsedInput.calendarId)}/`,
    ),
    {
      method: "DELETE",
      headers: buildRecallReadHeaders(env),
    },
  );

  if (response.status === 404 || response.status === 204) {
    return {};
  }

  if (!response.ok) {
    throw new Error(
      `Recall calendar deletion failed with ${response.status} ${response.statusText}`,
    );
  }

  return response.json();
}

export async function listRecallCalendars() {
  const env = recallApiEnvSchema.parse(process.env);
  const calendars: unknown[] = [];
  let nextUrl: string | null = buildRecallApiUrl(env, "/api/v2/calendars/");

  while (nextUrl) {
    const response = await fetch(nextUrl, {
      method: "GET",
      headers: buildRecallReadHeaders(env),
    });

    if (!response.ok) {
      throw new Error(
        `Recall calendar listing failed with ${response.status} ${response.statusText}`,
      );
    }

    const page = (await response.json()) as {
      next?: unknown;
      results?: unknown;
    };

    if (Array.isArray(page.results)) {
      calendars.push(...page.results);
    }

    nextUrl = typeof page.next === "string" && page.next ? page.next : null;
  }

  return calendars;
}

export async function retrieveRecallCalendar(calendarId: string) {
  const env = recallApiEnvSchema.parse(process.env);
  const response = await fetch(
    buildRecallApiUrl(
      env,
      `/api/v2/calendars/${encodeURIComponent(calendarId)}/`,
    ),
    {
      method: "GET",
      headers: buildRecallReadHeaders(env),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Recall calendar retrieval failed with ${response.status} ${response.statusText}`,
    );
  }

  return response.json();
}

export async function listRecallCalendarEvents(input: {
  calendarId: string;
  updatedAtGte?: string;
  startTimeGte?: string;
  isDeleted?: boolean;
}) {
  const parsedInput = recallCalendarEventListInputSchema.parse(input);
  const env = recallApiEnvSchema.parse(process.env);
  const initialUrl = new URL(
    buildRecallApiUrl(env, "/api/v2/calendar-events/"),
  );

  initialUrl.searchParams.set("calendar_id", parsedInput.calendarId);
  if (parsedInput.updatedAtGte) {
    initialUrl.searchParams.set("updated_at__gte", parsedInput.updatedAtGte);
  }
  if (parsedInput.startTimeGte) {
    initialUrl.searchParams.set("start_time__gte", parsedInput.startTimeGte);
  }
  if (parsedInput.isDeleted !== undefined) {
    initialUrl.searchParams.set("is_deleted", String(parsedInput.isDeleted));
  }

  const events: unknown[] = [];
  let nextUrl: string | null = initialUrl.toString();

  while (nextUrl) {
    const response = await fetch(nextUrl, {
      method: "GET",
      headers: buildRecallReadHeaders(env),
    });

    if (!response.ok) {
      throw new Error(
        `Recall calendar event listing failed with ${response.status} ${response.statusText}`,
      );
    }

    const page = (await response.json()) as {
      next?: unknown;
      results?: unknown;
    };

    if (Array.isArray(page.results)) {
      events.push(...page.results);
    }

    nextUrl = typeof page.next === "string" && page.next ? page.next : null;
  }

  return events;
}

export async function scheduleRecallCalendarEventBot(input: {
  calendarEventId: string;
  deduplicationKey: string;
  botName?: string;
  avatarJpegBase64?: string;
  joinAt?: string;
  metadata?: Record<string, string>;
}) {
  const parsedInput = recallCalendarEventBotInputSchema.parse(input);
  const env = recallApiEnvSchema.parse(process.env);

  const url = buildRecallApiUrl(
    env,
    `/api/v2/calendar-events/${encodeURIComponent(parsedInput.calendarEventId)}/bot/`,
  );
  const body = JSON.stringify({
    deduplication_key: parsedInput.deduplicationKey,
    bot_config: {
      bot_name: parsedInput.botName,
      ...(parsedInput.joinAt ? { join_at: parsedInput.joinAt } : {}),
      automatic_leave: {
        waiting_room_timeout: DEFAULT_RECALL_WAITING_ROOM_TIMEOUT_SECONDS,
      },
      automatic_video_output: getRecallBotVideoOutput(
        parsedInput.avatarJpegBase64,
      ),
      recording_config: buildRecallRealtimeRecordingConfig(
        buildRecallRealtimeWebhookUrl(),
      ),
      metadata: parsedInput.metadata,
    },
  });
  // Recall applies repeated schedules with the same event and deduplication key
  // to the same bot. Retry only this idempotent scheduling path.
  const retryDelays = [200, 600];
  for (let attempt = 0; ; attempt++) {
    let response: Response | undefined;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: buildRecallJsonHeaders(env),
        body,
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) return await response.json();
    } catch (error) {
      if (attempt >= retryDelays.length ||
          !(error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError"))) {
        throw error;
      }
      response = undefined;
    }
    if (response && (attempt >= retryDelays.length ||
        !(response.status === 409 || (response.status >= 500 && response.status < 600)))) {
      throw new Error(
        `Recall calendar bot scheduling failed with ${response.status} ${response.statusText}`,
      );
    }
    await response?.body?.cancel().catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
  }
}

export async function deleteRecallCalendarEventBot(input: {
  calendarEventId: string;
}) {
  const parsedInput = recallCalendarEventBotDeleteInputSchema.parse(input);
  const env = recallApiEnvSchema.parse(process.env);

  const response = await fetch(
    buildRecallApiUrl(
      env,
      `/api/v2/calendar-events/${encodeURIComponent(
        parsedInput.calendarEventId,
      )}/bot/`,
    ),
    {
      method: "DELETE",
      headers: buildRecallReadHeaders(env),
    },
  );

  if (response.status === 404) {
    return {};
  }

  if (!response.ok) {
    throw new Error(
      `Recall calendar bot deletion failed with ${response.status} ${response.statusText}`,
    );
  }

  if (response.status === 204) {
    return {};
  }

  return response.json();
}

export async function updateScheduledRecallBot(input: {
  botId: string;
  meetingUrl: string;
  botName?: string;
  avatarJpegBase64?: string;
  startAt: string;
  metadata?: Record<string, string>;
}) {
  const parsedInput = recallBotUpdateInputSchema.parse(input);
  const env = recallApiEnvSchema.parse(process.env);

  const response = await fetch(
    buildRecallApiUrl(
      env,
      `/api/v1/bot/${encodeURIComponent(parsedInput.botId)}/`,
    ),
    {
      method: "PATCH",
      headers: {
        Authorization: `Token ${env.RECALL_API_KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        meeting_url: parsedInput.meetingUrl,
        ...(parsedInput.botName ? { bot_name: parsedInput.botName } : {}),
        join_at: parsedInput.startAt,
        automatic_leave: {
          waiting_room_timeout: DEFAULT_RECALL_WAITING_ROOM_TIMEOUT_SECONDS,
        },
        automatic_video_output: getRecallBotVideoOutput(
          parsedInput.avatarJpegBase64,
        ),
        recording_config: buildRecallRealtimeRecordingConfig(
          buildRecallRealtimeWebhookUrl(),
        ),
        metadata: parsedInput.metadata,
      }),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Recall bot update failed with ${response.status} ${response.statusText}`,
    );
  }

  if (response.status === 204) {
    return {};
  }

  return response.json();
}

export async function deleteScheduledRecallBot(input: { botId: string }, signal?: AbortSignal) {
  const parsedInput = recallBotDeleteInputSchema.parse(input);
  const env = recallApiEnvSchema.parse(process.env);
  const headers = {
    Authorization: `Token ${env.RECALL_API_KEY}`,
    Accept: "application/json",
  };
  const botUrl = buildRecallApiUrl(
    env,
    `/api/v1/bot/${encodeURIComponent(parsedInput.botId)}/`,
  );

  const options = { headers, ...(signal ? { signal } : {}) };
  let response = await fetch(botUrl, { method: "DELETE", ...options });

  let activeBotLeft = false;

  if (response.status === 405) {
    const leaveResponse = await fetch(
      buildRecallApiUrl(
        env,
        `/api/v1/bot/${encodeURIComponent(parsedInput.botId)}/leave_call/`,
      ),
      {
        method: "POST",
        ...options,
      },
    );

    if (
      !leaveResponse.ok &&
      leaveResponse.status !== 400 &&
      leaveResponse.status !== 404
    ) {
      throw new Error(
        `Recall bot leave call failed with ${leaveResponse.status} ${leaveResponse.statusText}`,
      );
    }

    activeBotLeft = true;

    response = await fetch(botUrl, { method: "DELETE", ...options });
  }

  if (response.status === 404 || (activeBotLeft && response.status === 405)) {
    return {};
  }

  if (!response.ok) {
    throw new Error(
      `Recall bot deletion failed with ${response.status} ${response.statusText}`,
    );
  }

  if (response.status === 204) {
    return {};
  }

  return response.json();
}

export async function sendRecallChatMessage(input: {
  botId: string;
  message: string;
  to?: string;
}) {
  const parsedInput = recallChatMessageInputSchema.parse(input);
  const env = recallApiEnvSchema.parse(process.env);

  const response = await fetch(
    buildRecallApiUrl(
      env,
      `/api/v1/bot/${encodeURIComponent(parsedInput.botId)}/send_chat_message/`,
    ),
    {
      method: "POST",
      headers: buildRecallJsonHeaders(env),
      body: JSON.stringify({
        message: parsedInput.message,
        ...(parsedInput.to ? { to: parsedInput.to } : {}),
      }),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Recall chat message send failed with ${response.status} ${response.statusText}`,
    );
  }

  return response.json();
}

export class RecallBotRetrievalError extends Error {
  constructor(public status: number, statusText: string) {
    super(`Recall bot retrieval failed with ${status} ${statusText}`);
  }
}

export async function retrieveRecallBot(botId: string, signal?: AbortSignal) {
  const env = recallApiEnvSchema.parse(process.env);
  const response = await fetch(
    buildRecallApiUrl(env, `/api/v1/bot/${botId}/`),
    {
      method: "GET",
      ...(signal ? { signal } : {}),
      headers: {
        Authorization: `Token ${env.RECALL_API_KEY}`,
        Accept: "application/json",
      },
    },
  );

  if (!response.ok) {
    throw new RecallBotRetrievalError(response.status, response.statusText);
  }

  return response.json();
}

function buildRecallApiUrl(
  env: z.infer<typeof recallApiEnvSchema>,
  pathname: string,
) {
  return new URL(pathname, getRecallApiBaseUrl(env)).toString();
}

function buildRecallJsonHeaders(env: z.infer<typeof recallApiEnvSchema>) {
  return {
    ...buildRecallReadHeaders(env),
    "Content-Type": "application/json",
  };
}

function buildRecallReadHeaders(env: z.infer<typeof recallApiEnvSchema>) {
  return {
    Authorization: `Token ${env.RECALL_API_KEY}`,
    Accept: "application/json",
  };
}

export function findRecallRecordingMediaUrl(
  bot: unknown,
  recordingId?: string | null,
) {
  if (!bot || typeof bot !== "object") {
    return null;
  }

  const directUrl = findRecallRecordingMediaUrlInRecord(bot, recordingId);

  if (directUrl) {
    return directUrl;
  }

  const recordings = (bot as { recordings?: unknown }).recordings;

  if (!Array.isArray(recordings)) {
    return null;
  }

  for (const recording of recordings) {
    if (!recording || typeof recording !== "object") {
      continue;
    }

    const url = findRecallRecordingMediaUrlInRecord(recording, recordingId);

    if (url) {
      return url;
    }
  }

  return null;
}

export function findRecallRecordingVideoUrl(
  artifact: unknown,
  recordingId: string,
) {
  const artifactRecord = getRecord(artifact);
  const recordings = getArray(artifactRecord?.recordings);
  const recording =
    artifactRecord?.id === recordingId
      ? artifactRecord
      : getRecord(
          recordings?.find(
            (candidate) => getRecord(candidate)?.id === recordingId,
          ),
        );

  return getDownloadUrl(getRecord(recording?.media_shortcuts)?.video_mixed);
}

export function findRecallRecordingDurationMs(
  artifact: unknown,
  recordingId: string,
) {
  return findRecallRecordingTiming(artifact, recordingId)?.durationMs;
}

export function findRecallRecordingTiming(
  artifact: unknown,
  recordingId: string,
) {
  const artifactRecord = getRecord(artifact);
  const recordings = getArray(artifactRecord?.recordings);
  const recording =
    artifactRecord?.id === recordingId
      ? artifactRecord
      : getRecord(
          recordings?.find(
            (candidate) => getRecord(candidate)?.id === recordingId,
          ),
        );
  const startedAt = getString(recording?.started_at);
  const completedAt = getString(recording?.completed_at);

  if (!startedAt || !completedAt) {
    return null;
  }

  const recordingStartedAt = new Date(startedAt);
  const recordingEndedAt = new Date(completedAt);
  const durationMs = recordingEndedAt.getTime() - recordingStartedAt.getTime();

  return Number.isFinite(durationMs) && durationMs > 0
    ? {
        durationMs: Math.round(durationMs),
        endedAt: recordingEndedAt,
        startedAt: recordingStartedAt,
      }
    : null;
}

export function findRecallVideoFrameArtifacts(
  artifact: unknown,
  recordingId: string,
): {
  participantEventsUrl: string;
  recordingStartedAt: string;
  videoUrl: string;
} | null {
  const artifactRecord = getRecord(artifact);
  const recordings = getArray(artifactRecord?.recordings);
  const recording =
    artifactRecord?.id === recordingId
      ? artifactRecord
      : getRecord(
          recordings?.find(
            (candidate) => getRecord(candidate)?.id === recordingId,
          ),
        );
  const mediaShortcuts = getRecord(recording?.media_shortcuts);
  const participantEvents = getRecord(mediaShortcuts?.participant_events);
  const participantEventsData = getRecord(participantEvents?.data);
  const parsedArtifacts = recallVideoFrameArtifactsSchema.safeParse({
    participantEventsUrl: getString(
      participantEventsData?.participant_events_download_url,
    ),
    recordingStartedAt: getString(recording?.started_at),
    videoUrl: getDownloadUrl(mediaShortcuts?.video_mixed),
  });

  if (!parsedArtifacts.success) {
    return null;
  }

  return parsedArtifacts.data;
}

export function findRecallSpeakerTimelineUrl(
  bot: unknown,
  recordingId?: string | null,
) {
  if (!bot || typeof bot !== "object") {
    return null;
  }

  const directUrl = findRecallSpeakerTimelineUrlInRecord(bot, recordingId);

  if (directUrl) {
    return directUrl;
  }

  const recordings = (bot as { recordings?: unknown }).recordings;

  if (!Array.isArray(recordings)) {
    return null;
  }

  for (const recording of recordings) {
    if (!recording || typeof recording !== "object") {
      continue;
    }

    const url = findRecallSpeakerTimelineUrlInRecord(recording, recordingId);

    if (url) {
      return url;
    }
  }

  return null;
}

function findRecallRecordingMediaUrlInRecord(
  recording: unknown,
  recordingId?: string | null,
) {
  if (!recording || typeof recording !== "object") {
    return null;
  }

  const candidate = recording as {
    id?: unknown;
    media_shortcuts?: Record<string, unknown>;
  };

  if (recordingId && candidate.id !== recordingId) {
    return null;
  }

  for (const shortcut of ["audio_mixed", "video_mixed"]) {
    const url = getDownloadUrl(candidate.media_shortcuts?.[shortcut]);

    if (url) {
      return url;
    }
  }

  return null;
}

function findRecallSpeakerTimelineUrlInRecord(
  recording: unknown,
  recordingId?: string | null,
) {
  if (!recording || typeof recording !== "object") {
    return null;
  }

  const candidate = recording as {
    id?: unknown;
    media_shortcuts?: Record<string, unknown>;
    speaker_timeline_download_url?: unknown;
  };

  if (recordingId && candidate.id !== recordingId) {
    return null;
  }

  if (
    typeof candidate.speaker_timeline_download_url === "string" &&
    candidate.speaker_timeline_download_url.trim()
  ) {
    return candidate.speaker_timeline_download_url.trim();
  }

  return (
    getSpeakerTimelineDownloadUrl(
      candidate.media_shortcuts?.participant_events,
    ) ?? getDownloadUrl(candidate.media_shortcuts?.speaker_timeline)
  );
}

function getSpeakerTimelineDownloadUrl(mediaShortcut: unknown) {
  if (!mediaShortcut || typeof mediaShortcut !== "object") {
    return null;
  }

  const data = (mediaShortcut as { data?: unknown }).data;

  if (!data || typeof data !== "object") {
    return null;
  }

  const downloadUrl = (data as { speaker_timeline_download_url?: unknown })
    .speaker_timeline_download_url;

  return typeof downloadUrl === "string" && downloadUrl.trim()
    ? downloadUrl.trim()
    : null;
}

function getDownloadUrl(mediaShortcut: unknown) {
  if (!mediaShortcut || typeof mediaShortcut !== "object") {
    return null;
  }

  const data = (mediaShortcut as { data?: unknown }).data;

  if (!data || typeof data !== "object") {
    return null;
  }

  const downloadUrl = (data as { download_url?: unknown }).download_url;

  return typeof downloadUrl === "string" && downloadUrl.trim()
    ? downloadUrl.trim()
    : null;
}

function getArray(value: unknown) {
  return Array.isArray(value) ? value : null;
}

function getRecord(value: unknown) {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function getString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
