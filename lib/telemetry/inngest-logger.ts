import { ConsoleLogger } from "inngest";

// An unsigned GET is a rejected status probe, not a failed job. Rejected POST
// and PUT requests stay errors because they can mean the engine lost its key.
class InngestSdkLogger extends ConsoleLogger {
  override error(...args: Parameters<ConsoleLogger["error"]>) {
    if (isUnsignedStatusProbe(args)) {
      this.warn("Rejected unsigned Inngest status request");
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
