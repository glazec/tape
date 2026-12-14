import type {
  Breadcrumb,
  ErrorEvent,
  ReplayFrameEvent,
} from "@sentry/nextjs";

import {
  sanitizeTelemetryAttributes,
  sanitizeTelemetryRoute,
  sanitizeTelemetryText,
} from "@/lib/telemetry/sanitize";

type SentryInitOptions = Parameters<
  typeof import("@sentry/nextjs").init
>[0];
type SentryLog = Parameters<
  NonNullable<SentryInitOptions["beforeSendLog"]>
>[0];

type SentryRuntimeConfigInput = {
  development: boolean;
  dsn?: string;
  environment?: string;
};

export const sentryDataCollection = {
  cookies: false,
  databaseQueryData: false,
  frameContextLines: 0,
  genAI: { inputs: false, outputs: false },
  graphQL: { document: false, variables: false },
  httpBodies: [],
  httpHeaders: { request: false, response: false },
  stackFrameVariables: false,
  urlQueryParams: false,
  userInfo: false,
} satisfies NonNullable<SentryInitOptions["dataCollection"]>;

type SentryReplayOptions = NonNullable<
  Parameters<typeof import("@sentry/nextjs").replayIntegration>[0]
>;

// Replay shows on-screen text so UI bugs can be reviewed, including meeting
// titles, transcripts, and notes. Typed input values stay masked, audio and
// video are blocked, and network request and response details are never
// recorded. Mark an element `data-sentry-mask` or `data-sentry-block` to hide it.
export const sentryReplayPrivacy = {
  block: ["audio", "video", "[data-sentry-block]", "[data-amplitude-block]"],
  blockAllMedia: false,
  mask: ["[data-sentry-mask]"],
  maskAllInputs: true,
  maskAllText: false,
  networkCaptureBodies: false,
  networkDetailAllowUrls: [],
  networkRequestHeaders: [],
  networkResponseHeaders: [],
} satisfies SentryReplayOptions;

export function getSentryReplayOptions() {
  return {
    ...sentryReplayPrivacy,
    beforeAddRecordingEvent: sanitizeSentryReplayEvent,
  } satisfies SentryReplayOptions;
}

export function getSentryReplaySampleRates({
  development,
}: Pick<SentryRuntimeConfigInput, "development">) {
  return {
    replaysOnErrorSampleRate: 1,
    replaysSessionSampleRate: development ? 1 : 0.1,
  } satisfies SentryInitOptions;
}

export function getSentryInitOptions({
  development,
  dsn: rawDsn,
  environment: rawEnvironment,
}: SentryRuntimeConfigInput) {
  const dsn = rawDsn?.trim() || undefined;
  const environment =
    rawEnvironment?.trim() || (development ? "development" : "production");

  return {
    beforeBreadcrumb: sanitizeSentryBreadcrumb,
    beforeSend: sanitizeSentryEvent,
    beforeSendLog: sanitizeSentryLog,
    dataCollection: sentryDataCollection,
    dsn,
    enabled: Boolean(dsn),
    enableLogs: true,
    environment,
    sampleRate: 1,
    sendDefaultPii: false,
    tracesSampleRate: development ? 1 : 0.1,
  } satisfies SentryInitOptions;
}

export function sanitizeSentryBreadcrumb(
  breadcrumb: Breadcrumb,
): Breadcrumb | null {
  if (
    breadcrumb.category === "console" ||
    breadcrumb.category?.startsWith("ui.")
  ) {
    return null;
  }

  return {
    ...breadcrumb,
    data: breadcrumb.data
      ? sanitizeTelemetryAttributes(breadcrumb.data)
      : undefined,
    message: breadcrumb.message
      ? sanitizeTelemetryText(breadcrumb.message)
      : undefined,
  };
}

export function sanitizeSentryEvent(event: ErrorEvent): ErrorEvent {
  return {
    ...event,
    exception: event.exception
      ? {
          ...event.exception,
          values: event.exception.values?.map((value) => ({
            ...value,
            value: value.value
              ? sanitizeTelemetryText(value.value)
              : value.value,
          })),
        }
      : undefined,
    extra: undefined,
    message: event.message
      ? sanitizeTelemetryText(event.message)
      : undefined,
    request: event.request
      ? {
          method: event.request.method,
          url: event.request.url
            ? sanitizeSentryUrl(event.request.url)
            : undefined,
        }
      : undefined,
    transaction: event.transaction
      ? sanitizeTelemetryRoute(event.transaction)
      : undefined,
    user: undefined,
  };
}

export function sanitizeSentryLog(log: SentryLog): SentryLog {
  if (log.message === "tape.operation") {
    const allowed = new Set([
      "tape.operation", "tape.operation_key", "tape.result", "tape.retry", "tape.reason",
      "sentry.release", "sentry.environment", "sentry.sdk.name", "sentry.sdk.version",
    ]);
    return {
      ...log,
      attributes: sanitizeTelemetryAttributes(Object.fromEntries(
        Object.entries(log.attributes ?? {}).filter(([key]) => allowed.has(key)),
      )),
    };
  }
  return {
    ...log,
    attributes: log.attributes
      ? sanitizeTelemetryAttributes(log.attributes)
      : undefined,
    message: sanitizeTelemetryText(log.message),
  };
}

export function sanitizeSentryUrl(value: string) {
  try {
    const url = new URL(value, "https://tape.invalid");
    const route = sanitizeTelemetryRoute(url.pathname);

    return url.origin === "https://tape.invalid"
      ? route
      : `${url.origin}${route}`;
  } catch {
    return "/";
  }
}

const replayUrlSpanOps = /^(navigation|resource|request|history)\./;

export function sanitizeSentryReplayEvent(
  event: ReplayFrameEvent,
): ReplayFrameEvent | null {
  if (event.data.tag === "breadcrumb") {
    const { payload } = event.data;

    if (payload.category === "console") {
      return null;
    }

    return {
      ...event,
      data: {
        ...event.data,
        payload: {
          ...payload,
          message: payload.message
            ? sanitizeTelemetryText(payload.message)
            : payload.message,
        },
      },
    } as ReplayFrameEvent;
  }

  if (
    event.data.tag === "performanceSpan" &&
    replayUrlSpanOps.test(event.data.payload.op)
  ) {
    return {
      ...event,
      data: {
        ...event.data,
        payload: {
          ...event.data.payload,
          description: sanitizeSentryUrl(event.data.payload.description),
        },
      },
    } as ReplayFrameEvent;
  }

  return event;
}
