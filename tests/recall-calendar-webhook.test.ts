import { createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { send, recordVendorWebhookEvent, releaseVendorWebhookEventClaim, processRecallCalendarWebhook } = vi.hoisted(() => ({
  send: vi.fn(),
  recordVendorWebhookEvent: vi.fn(),
  releaseVendorWebhookEventClaim: vi.fn(),
  processRecallCalendarWebhook: vi.fn(),
}));

vi.mock("@/inngest/client", () => ({ inngest: { send } }));
vi.mock("@/db/client", () => ({ db: {} }));
vi.mock("@/lib/google-calendar-oauth", () => ({}));
vi.mock("@/lib/calendar-auto-join", () => ({}));
vi.mock("@/lib/recall-calendar", async original => ({
  ...await original<typeof import("@/lib/recall-calendar")>(),
  processRecallCalendarWebhook,
}));
vi.mock("@/lib/vendor-webhook-events", async original => ({
  ...await original<typeof import("@/lib/vendor-webhook-events")>(),
  recordVendorWebhookEvent, releaseVendorWebhookEventClaim,
}));
vi.mock("@/lib/recall-meetings", () => ({ applyRecallMeetingEvent: vi.fn() }));

import { POST as calendarPost } from "@/app/api/recall/calendar/webhook/route";
import { POST as generalPost } from "@/app/api/recall/webhook/route";

const recallWebhookSecret = "whsec_cmVjYWxsLXdlYmhvb2stc2VjcmV0";
const deliveryId = "11111111-1111-4111-8111-111111111111";
const processingStartedAt = new Date("2026-07-22T18:04:25.000Z");
const calendarId = "44444444-4444-4444-8444-444444444444";
const payload = {
  event: "calendar.sync_events",
  data: { calendar_id: calendarId, last_updated_ts: "2026-06-30T11:00:00.000Z" },
};
const claim = { provider: "recall", idempotencyKey: "msg_calendar_sync" };

function request(body: unknown = payload, signed = true, ageSeconds = 0) {
  const rawBody = JSON.stringify(body);
  const headers = new Headers({ "content-type": "application/json", "x-railway-request-id": "test-request" });
  if (signed) {
    const timestamp = (Math.floor(Date.now() / 1000) - ageSeconds).toString();
    const signature = createHmac("sha256", Buffer.from(recallWebhookSecret.slice("whsec_".length), "base64"))
      .update(`${claim.idempotencyKey}.${timestamp}.${rawBody}`)
      .digest("base64");
    headers.set("webhook-id", claim.idempotencyKey);
    headers.set("webhook-timestamp", timestamp);
    headers.set("webhook-signature", `v1,${signature}`);
  }
  return new Request("https://app.example.com/api/recall/calendar/webhook", {
    method: "POST", body: rawBody, headers,
  });
}

describe("signed Recall calendar delivery", () => {
  beforeEach(() => {
    vi.stubEnv("RECALL_WEBHOOK_SECRET", recallWebhookSecret);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    recordVendorWebhookEvent.mockResolvedValue({
      id: deliveryId, inserted: true, processingStartedAt, shouldProcess: true,
    });
    send.mockResolvedValue({ ids: ["accepted"] });
    releaseVendorWebhookEventClaim.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([calendarPost, generalPost])("checks signatures and payloads before recording or queueing", async post => {
    expect((await post(request(payload, false))).status).toBe(401);
    expect((await post(request(payload, true, 360))).status).toBe(401);
    const tampered = request();
    tampered.headers.set("webhook-id", "different_message");
    expect((await post(tampered)).status).toBe(401);
    expect((await post(request({ event: payload.event, data: { calendar_id: calendarId } }))).status).toBe(400);
    expect(recordVendorWebhookEvent).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([calendarPost, generalPost])("persists the receipt and waits only for the queue to confirm", async post => {
    let accept!: () => void;
    send.mockImplementationOnce(() => new Promise(resolve => {
      accept = () => resolve({ ids: ["accepted"] });
    }));
    let acknowledged = false;
    const response = post(request()).then(result => { acknowledged = true; return result; });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(acknowledged).toBe(false);
    expect(recordVendorWebhookEvent).toHaveBeenCalledBefore(send);
    expect(recordVendorWebhookEvent).toHaveBeenCalledWith({ ...claim, eventType: payload.event, payload });
    expect(send).toHaveBeenCalledWith({
      id: expect.stringContaining(deliveryId),
      name: "calendar/recall.delivery",
      data: { deliveryId, calendarId },
    });
    accept();
    const result = await response;
    expect(result.status).toBe(200);
    await expect(result.json()).resolves.toEqual({ received: true, result: { action: "queued" } });
    expect(processRecallCalendarWebhook).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledWith("calendar.webhook.queued", expect.objectContaining({
      deliveryId, requestId: "test-request",
    }));
  });

  it("also queues signed calendar status changes", async () => {
    const response = await calendarPost(request({ event: "calendar.update", data: { calendar_id: calendarId } }));
    expect(response.status).toBe(200);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([true, false])("does not queue a second worker for duplicates, processed=%s", async processed => {
    recordVendorWebhookEvent.mockResolvedValue({ inserted: false, processed, shouldProcess: false });
    const response = await calendarPost(request());
    expect(response.status).toBe(processed ? 200 : 503);
    expect(await response.json()).toEqual({
      received: processed,
      result: processed ? { action: "duplicate" } : { action: "retry", reason: "processing" },
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("does not acknowledge a database failure", async () => {
    recordVendorWebhookEvent.mockRejectedValueOnce(new Error("write failed"));
    expect((await calendarPost(request())).status).toBe(500);
    expect(send).not.toHaveBeenCalled();
    expect(releaseVendorWebhookEventClaim).not.toHaveBeenCalled();
  });

  it("releases the claim on failed dispatch and allows a new attempt with the same stored delivery", async () => {
    send.mockRejectedValueOnce(new Error("queue failed"));
    const response = await calendarPost(request());
    expect(response.status).toBe(500);
    expect(releaseVendorWebhookEventClaim).toHaveBeenCalledWith({ ...claim, processingStartedAt });
    expect(console.error).toHaveBeenCalledWith("Recall calendar webhook processing failed", expect.objectContaining({
      eventType: payload.event, idempotencyKey: claim.idempotencyKey,
    }));
    recordVendorWebhookEvent.mockResolvedValueOnce({
      id: deliveryId, inserted: false, shouldProcess: true,
      processingStartedAt: new Date(processingStartedAt.getTime() + 1_000),
    });
    expect((await calendarPost(request())).status).toBe(200);
    expect(send.mock.calls[0][0].data).toEqual(send.mock.calls[1][0].data);
  });

  it("does not acknowledge an empty queue receipt", async () => {
    send.mockResolvedValueOnce({ ids: [] });
    expect((await calendarPost(request())).status).toBe(500);
    expect(releaseVendorWebhookEventClaim).toHaveBeenCalledWith({ ...claim, processingStartedAt });
  });

  it("returns a retryable failure before the sender times out if the queue stalls", async () => {
    vi.useFakeTimers();
    send.mockImplementationOnce(() => new Promise(() => {}));
    const response = calendarPost(request());
    await vi.advanceTimersByTimeAsync(12_000);
    expect((await response).status).toBe(500);
    expect(releaseVendorWebhookEventClaim).toHaveBeenCalledWith({ ...claim, processingStartedAt });
  });
});
