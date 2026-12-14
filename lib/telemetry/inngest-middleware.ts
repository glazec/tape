import { Middleware } from "inngest";
import { captureProcessingOutcome } from "@/lib/telemetry/processing-outcomes";

import {
  createTelemetryErrorContext,
  getTelemetryErrorAttributes,
} from "@/lib/telemetry/error-context";
import {
  emitTelemetryLog,
  flushTelemetry,
} from "@/lib/telemetry/server";

export class TapeTelemetryMiddleware extends Middleware.BaseMiddleware {
  readonly id = "tape-telemetry";

  async onStepError({ ctx, error, isFinalAttempt, stepInfo }: Middleware.OnStepErrorArgs) {
    if (isFinalAttempt || stepInfo.memoized) return;
    const step = stepInfo.options.id;
    const key = `${ctx.runId}:${stepInfo.hashedId}:${ctx.attempt}`;
    if (step === "send-team-meeting-email") {
      await captureProcessingOutcome("meeting_email", key, "retry", error);
    } else if (/^(prepare-transcript-translation|translate-transcript-batch-\d+|complete-transcript-translation)$/.test(step)) {
      await captureProcessingOutcome("translation", key, "retry", error);
    } else if (/^(create-elevenlabs-transcript-job|prepare-empty-transcript-recovery|prepare-audio-chunks|transcribe-audio-chunk-\d+|persist-chunked-transcript)$/.test(step)) {
      await captureProcessingOutcome("transcription", key, "retry", error);
    }
  }

  async onRunError({
    ctx,
    error,
    fn,
    isFinalAttempt,
  }: Middleware.OnRunErrorArgs) {
    if (!isFinalAttempt) {
      return;
    }

    const functionId = fn.id();

    emitTelemetryLog({
      attributes: {
        ...getTelemetryErrorAttributes(
          createTelemetryErrorContext({
            error,
            eventName: "inngest.function.failure",
            handled: false,
            operation: "inngest.function.run",
            scope: functionId,
            source: "inngest",
          }),
        ),
        "inngest.attempt": ctx.attempt,
        "inngest.function.id": functionId,
        "inngest.function.name": fn.name,
        "inngest.run.id": ctx.runId,
      },
      error,
      eventName: "inngest.function.failure",
      severity: "ERROR",
    });
    await flushTelemetry();
  }
}
