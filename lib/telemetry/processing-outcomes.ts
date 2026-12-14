import { createHash } from "node:crypto";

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

export async function captureProcessingOutcome(
  operation: Operation,
  key: string,
  outcome: "success" | "failure" | "retry",
  error?: unknown,
) {
  const apiKey = process.env.AMPLITUDE_SERVER_API_KEY?.trim();
  if (!apiKey || !key) return;
  try {
    const retry = outcome === "retry";
    const insertId = createHash("sha256")
      .update(`tape:${operation}:${retry ? "retry" : "terminal"}:${key}`)
      .digest("hex");
    await fetch("https://api2.amplitude.com/2/httpapi", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(1000),
      body: JSON.stringify({
        api_key: apiKey,
        events: [{
          device_id: "tape-processing",
          insert_id: insertId,
          ip: "0.0.0.0",
          event_type: retry ? "tape_operation_retry" : "tape_operation_outcome",
          event_properties: {
            operation,
            ...(retry ? {} : { outcome }),
            reason: outcome === "success" ? "none" : failureReason(error),
          },
        }],
      }),
    });
  } catch {
    return;
  }
}
