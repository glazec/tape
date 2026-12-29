import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serve } from "inngest/edge";

const emitTelemetryLog = vi.hoisted(() => vi.fn());
vi.mock("@/lib/telemetry/server", () => ({ emitTelemetryLog }));

async function sendInngestRequest(
  clientName: "web" | "worker",
  method: string,
  signature?: string,
) {
  const client =
    clientName === "web"
      ? (await import("@/inngest/client")).inngest
      : (await import("@/services/image-worker/client")).imageWorkerInngest;
  const handler = serve({ client, functions: [] });

  return handler(
    new Request("https://tape.example.com/api/inngest?fnId=test&stepId=step", {
      method,
      ...(method === "GET" ? {} : { body: "{}" }),
      headers: {
        host: "tape.example.com",
        ...(signature ? { "x-inngest-signature": signature } : {}),
      },
    }),
  );
}

describe.each(["web", "worker"] as const)("%s Inngest request logging", (client) => {
  const error = vi.spyOn(console, "error");
  const warn = vi.spyOn(console, "warn");

  beforeEach(() => {
    vi.resetModules();
    emitTelemetryLog.mockClear();
    error.mockReset().mockImplementation(() => undefined);
    warn.mockReset().mockImplementation(() => undefined);
    vi.stubEnv("INNGEST_DEV", "0");
    vi.stubEnv("INNGEST_ENABLE_UNAUTHED_SYNC", "false");
    vi.stubEnv("INNGEST_SIGNING_KEY", "signkey-prod-0123456789abcdef");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects an unsigned status probe and logs a structured warning to stdout", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      const response = await sendInngestRequest(client, "GET");
      expect(response.status).toBe(401);
      expect(stdout).toHaveBeenCalledWith(
        JSON.stringify({ level: "warn", message: "Rejected unsigned Inngest status request" }) + "\n",
      );
    } finally {
      stdout.mockRestore();
    }
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(emitTelemetryLog).toHaveBeenCalledWith({
      eventName: "inngest.status.unsigned",
      severity: "WARN",
    });
  });

  it.each(["POST", "PUT"])("reports an unsigned %s as an error", async (method) => {
    const response = await sendInngestRequest(client, method);

    expect(response.status).toBe(401);
    expect(error).toHaveBeenCalledWith("Signature validation failed");
  });

  it("reports a status request with an invalid signature as an error", async () => {
    const response = await sendInngestRequest(client, "GET", "t=1&s=invalid");

    expect(response.status).toBe(401);
    expect(error).toHaveBeenCalledWith("Signature validation failed");
  });
});
