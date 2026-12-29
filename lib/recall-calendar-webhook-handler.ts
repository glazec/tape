import { inngest } from "@/inngest/client";
import { normalizeRecallCalendarWebhook } from "@/lib/recall-calendar";
import {
  MissingWebhookIdempotencyKeyError,
  recordVendorWebhookEvent,
  releaseVendorWebhookEventClaim,
} from "@/lib/vendor-webhook-events";
import {
  verifyRecallWebhook,
  webhookVerificationResponse,
} from "@/lib/webhook-signatures";
import { logWebhookProcessingError } from "@/lib/webhook-error-logging";

const CALENDAR_DISPATCH_TIMEOUT_MS = 8_000;

export async function handleRecallCalendarWebhook(request: Request) {
  const rawBody = await request.text();
  let body: unknown;

  try {
    verifyRecallWebhook(rawBody, request.headers);
    body = JSON.parse(rawBody);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return Response.json(
        { error: "Invalid webhook payload" },
        { status: 400 },
      );
    }

    return webhookVerificationResponse(error);
  }

  return queueVerifiedRecallCalendarWebhook(body, request.headers);
}

export async function queueVerifiedRecallCalendarWebhook(body: unknown, headers: Headers) {
  let event: ReturnType<typeof normalizeRecallCalendarWebhook>;

  try {
    event = normalizeRecallCalendarWebhook(body);
  } catch {
    return Response.json({ error: "Invalid webhook payload" }, { status: 400 });
  }

  const idempotencyKey = headers.get("webhook-id") ?? headers.get("svix-id") ?? "";
  let processingStartedAt: Date | null = null;

  try {
    const recorded = await recordVendorWebhookEvent({
      provider: "recall",
      eventType: event.eventType,
      idempotencyKey,
      payload: body,
    });
    if (!recorded.shouldProcess) {
      if (recorded.processed) {
        return Response.json({ received: true, result: { action: "duplicate" } });
      }
      return Response.json(
        {
          received: false,
          result: { action: "retry", reason: "processing" },
        },
        { status: 503 },
      );
    }

    if (!recorded.processingStartedAt || !recorded.id) {
      throw new Error("Recall calendar webhook processing claim is missing");
    }

    processingStartedAt = recorded.processingStartedAt;
    await dispatchCalendarDelivery(recorded.id, event.calendarId, processingStartedAt);
    const requestId = headers.get("x-railway-request-id");
    console.info("calendar.webhook.queued", {
      deliveryId: recorded.id,
      requestId: requestId && /^[\w-]{1,128}$/.test(requestId) ? requestId : undefined,
    });
    return Response.json({ received: true, result: { action: "queued" } });
  } catch (error) {
    if (idempotencyKey && processingStartedAt) {
      await releaseVendorWebhookEventClaim({
        provider: "recall",
        idempotencyKey,
        processingStartedAt,
      }).catch(() => undefined);
    }

    if (error instanceof MissingWebhookIdempotencyKeyError) {
      return Response.json(
        { error: "Invalid webhook payload" },
        { status: 400 },
      );
    }

    logWebhookProcessingError("Recall calendar webhook processing failed", {
      eventType: event.eventType,
      idempotencyKey,
      error,
    });

    return Response.json(
      { error: "Webhook processing failed" },
      { status: 500 },
    );
  }
}

async function dispatchCalendarDelivery(deliveryId: string, calendarId: string, claimedAt: Date) {
  // A timed-out send may still arrive. Workers serialize by calendar and recheck the stored receipt.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const { ids } = await Promise.race([
      inngest.send({
        id: `recall-calendar:${deliveryId}:${claimedAt.getTime()}`,
        name: "calendar/recall.delivery",
        data: { deliveryId, calendarId },
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Calendar dispatch timed out")), CALENDAR_DISPATCH_TIMEOUT_MS);
      }),
    ]);
    if (!ids[0]) throw new Error("Calendar dispatch was not confirmed");
  } finally {
    clearTimeout(timeout);
  }
}
