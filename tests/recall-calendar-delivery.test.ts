import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

const { select, where, processRecallCalendarWebhook, markVendorWebhookEventProcessed, releaseVendorWebhookEventClaim } =
  vi.hoisted(() => ({
    select: vi.fn(), where: vi.fn(),
    processRecallCalendarWebhook: vi.fn(),
    markVendorWebhookEventProcessed: vi.fn(), releaseVendorWebhookEventClaim: vi.fn(),
  }));
vi.mock("@/db/client", () => ({ db: { select } }));
vi.mock("@/lib/google-calendar-oauth", () => ({}));
vi.mock("@/lib/calendar-auto-join", () => ({}));
vi.mock("@/lib/recall-calendar", async original => ({
  ...await original<typeof import("@/lib/recall-calendar")>(),
  processRecallCalendarWebhook,
}));
vi.mock("@/lib/vendor-webhook-events", () => ({
  markVendorWebhookEventProcessed, releaseVendorWebhookEventClaim,
}));

import { processRecallCalendarDelivery } from "@/inngest/recall-calendar-webhook";

const data = {
  deliveryId: "11111111-1111-4111-8111-111111111111",
  calendarId: "44444444-4444-4444-8444-444444444444",
};
const receipt = {
  idempotencyKey: "msg_calendar_sync",
  processingStartedAt: new Date("2026-07-22T18:04:25Z"),
  eventType: "calendar.sync_events",
  payload: {
    event: "calendar.sync_events",
    data: { calendar_id: data.calendarId, last_updated_ts: "2026-06-30T11:00:00.000Z" },
  },
};
const { fn, opts } = processRecallCalendarDelivery as unknown as {
  fn: (input: { event: { data: typeof data }; attempt: number }) => Promise<unknown>;
  opts: { retries: number; concurrency: unknown };
};
const run = (attempt = 0) => fn({ event: { data }, attempt });

describe("Recall calendar background delivery", () => {
  beforeEach(() => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    select.mockReturnValue({ from: () => ({ where }) });
    where.mockReturnValue({ limit: async () => [receipt] });
    processRecallCalendarWebhook.mockResolvedValue({ action: "synced", count: 1 });
    markVendorWebhookEventProcessed.mockResolvedValue(undefined);
    releaseVendorWebhookEventClaim.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it("serializes each calendar and runs only the verified, still pending receipt", async () => {
    expect(opts.concurrency).toEqual([{ limit: 1, key: "event.data.calendarId" }]);
    await expect(run()).resolves.toEqual({ action: "synced", count: 1 });
    const query = new PgDialect().sqlToQuery(where.mock.calls[0][0]);
    expect(query.params).toEqual(expect.arrayContaining([data.deliveryId, "recall"]));
    expect(query.sql).toContain('"processed_at" is null');
    expect(processRecallCalendarWebhook).toHaveBeenCalledWith({
      eventType: "calendar.sync_events",
      calendarId: data.calendarId,
      lastUpdatedTs: receipt.payload.data.last_updated_ts,
    });
    expect(processRecallCalendarWebhook).toHaveBeenCalledBefore(markVendorWebhookEventProcessed);
    expect(markVendorWebhookEventProcessed).toHaveBeenCalledWith({
      provider: "recall", idempotencyKey: receipt.idempotencyKey,
    });
    expect(console.info).toHaveBeenCalledWith("calendar.webhook.processed", expect.objectContaining({
      deliveryId: data.deliveryId, action: "synced",
    }));
  });

  it("ignores a late second delivery after an ambiguous enqueue", async () => {
    where.mockReturnValue({ limit: async () => [] });
    await expect(run()).resolves.toMatchObject({ action: "skipped" });
    expect(processRecallCalendarWebhook).not.toHaveBeenCalled();
    expect(markVendorWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it("does not let a forged concurrency key run a different calendar", async () => {
    await expect(fn({ event: { data: { ...data, calendarId: "other" } }, attempt: 0 })).rejects.toThrow();
    expect(processRecallCalendarWebhook).not.toHaveBeenCalled();
    expect(markVendorWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it("propagates transient failures and retries the original receipt before marking it complete", async () => {
    processRecallCalendarWebhook.mockRejectedValueOnce(new Error("calendar unavailable"));
    await expect(run()).rejects.toThrow("calendar unavailable");
    expect(markVendorWebhookEventProcessed).not.toHaveBeenCalled();
    expect(releaseVendorWebhookEventClaim).not.toHaveBeenCalled();
    await run(1);
    expect(processRecallCalendarWebhook).toHaveBeenCalledTimes(2);
    expect(markVendorWebhookEventProcessed).toHaveBeenCalledOnce();
  });

  it("allows redelivery without marking a failed sync complete after the last retry", async () => {
    processRecallCalendarWebhook.mockRejectedValueOnce(new Error("calendar unavailable"));
    await expect(run(opts.retries)).rejects.toThrow("calendar unavailable");
    expect(markVendorWebhookEventProcessed).not.toHaveBeenCalled();
    expect(releaseVendorWebhookEventClaim).toHaveBeenCalledWith({
      provider: "recall", idempotencyKey: receipt.idempotencyKey, processingStartedAt: receipt.processingStartedAt,
    });
  });

  it("releases only the current claim if the final acknowledgement write fails", async () => {
    markVendorWebhookEventProcessed.mockRejectedValueOnce(new Error("write failed"));
    await expect(run(opts.retries)).rejects.toThrow("write failed");
    expect(releaseVendorWebhookEventClaim).toHaveBeenCalledWith({
      provider: "recall", idempotencyKey: receipt.idempotencyKey, processingStartedAt: receipt.processingStartedAt,
    });
  });
});
