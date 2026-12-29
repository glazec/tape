import { ConsoleLogger } from "inngest";

import { emitTelemetryLog } from "@/lib/telemetry/server";

class InngestSdkLogger extends ConsoleLogger {
  override error(...args: Parameters<ConsoleLogger["error"]>) {
    if (isUnsignedStatusProbe(args)) {
      // Railway classifies console.warn on stderr as an error.
      process.stdout.write(JSON.stringify({
        level: "warn", message: "Rejected unsigned Inngest status request",
      }) + "\n");
      emitTelemetryLog({ eventName: "inngest.status.unsigned", severity: "WARN" });
      return;
    }

    super.error(...args);
  }
}

function isUnsignedStatusProbe([fields, message]: unknown[]) {
  if (
    message !== "Signature validation failed" ||
    !fields ||
    typeof fields !== "object"
  ) {
    return false;
  }

  const { err, method } = fields as { err?: unknown; method?: unknown };

  return (
    method === "GET" &&
    err instanceof Error &&
    err.message === "No x-inngest-signature provided"
  );
}

export const inngestSdkLogger = new InngestSdkLogger();
