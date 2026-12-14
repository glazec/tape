import { createHash } from "node:crypto";
import { Sentry } from "@/lib/sentry/server-sdk";

type Operation = "transcription" | "translation" | "meeting_email";

function failureReason(error: unknown) {
  const message = error instanceof Error ? `${error.name} ${error.message}` : typeof error === "string" ? error : "";
  if (/rate.?limit|\b429\b/i.test(message)) return "rate_limit";
  if (/credit|quota/i.test(message)) return "credit";
  if (/timeout|timed out|deadline/i.test(message)) return "timeout";
  if (/empty transcript|no text|incomplete/i.test(message)) return "incomplete";
  if (/network|fetch failed|ECONN/i.test(message)) return "network";
  if (/provider|resend|elevenlabs|openrouter|\b5\d\d\b/i.test(message)) return "provider";
  return "unknown";
}

export function captureProcessingOutcome(
  operation: Operation,
  key: string,
  outcome: "success" | "failure" | "retry",
  error?: unknown,
) {
  if (!key) return;
  try {
    if (!Sentry.isEnabled()) return;
    const retry = outcome === "retry";
    const operationKey = createHash("sha256")
      .update(`tape:${operation}:${retry ? "retry" : "terminal"}:${key}`)
      .digest("hex");
    Sentry.logger.info("tape.operation", {
      "tape.operation": operation,
      "tape.operation_key": operationKey,
      "tape.result": outcome,
      "tape.reason": outcome === "success" ? "none" : failureReason(error),
    });
  } catch {
    return;
  }
}
