import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db/client";
import { vendorWebhookEvents } from "@/db/schema";
import { inngest } from "@/inngest/client";
import { normalizeRecallCalendarWebhook, processRecallCalendarWebhook } from "@/lib/recall-calendar";
import { markVendorWebhookEventProcessed, releaseVendorWebhookEventClaim } from "@/lib/vendor-webhook-events";

const deliverySchema = z.object({ deliveryId: z.uuid(), calendarId: z.string().min(1) });
const CALENDAR_DELIVERY_RETRIES = 4;

export const processRecallCalendarDelivery = inngest.createFunction(
  {
    id: "process-recall-calendar-delivery",
    triggers: [{ event: "calendar/recall.delivery" }],
    concurrency: [{ limit: 1, key: "event.data.calendarId" }],
    retries: CALENDAR_DELIVERY_RETRIES,
  },
  async ({ event, attempt = 0 }) => {
    const { deliveryId, calendarId } = deliverySchema.parse(event.data);
    const [receipt] = await db.select({
      idempotencyKey: vendorWebhookEvents.idempotencyKey,
      eventType: vendorWebhookEvents.eventType,
      payload: vendorWebhookEvents.payload,
      processingStartedAt: vendorWebhookEvents.processingStartedAt,
    }).from(vendorWebhookEvents).where(and(
      eq(vendorWebhookEvents.id, deliveryId),
      eq(vendorWebhookEvents.provider, "recall"),
      isNull(vendorWebhookEvents.processedAt),
    )).limit(1);
    if (!receipt) return { action: "skipped", reason: "not_pending" };

    const webhook = normalizeRecallCalendarWebhook(receipt.payload);
    if (webhook.calendarId !== calendarId || webhook.eventType !== receipt.eventType) {
      throw new Error("Calendar delivery does not match its stored receipt");
    }

    const claim = { provider: "recall" as const, idempotencyKey: receipt.idempotencyKey };
    try {
      const result = await processRecallCalendarWebhook(webhook);
      await markVendorWebhookEventProcessed(claim);
      console.info("calendar.webhook.processed", { deliveryId, action: result.action, attempt });
      return result;
    } catch (error) {
      if (attempt >= CALENDAR_DELIVERY_RETRIES && receipt.processingStartedAt) {
        await releaseVendorWebhookEventClaim({ ...claim, processingStartedAt: receipt.processingStartedAt });
      }
      throw error;
    }
  },
);
