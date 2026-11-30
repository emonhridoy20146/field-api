import { Schema, model } from 'mongoose';

/**
 * 1.56.0 (ADR-074): ERP webhook events already handled, by event id, so a repeat (ERP retry, replay inside the
 * 5-minute window) does nothing. Kept 7 days (TTL on expiresAt). Ids only, never customer data.
 */
const webhookEventSchema = new Schema(
  {
    _id: String, // ERP event id
    type: { type: String, required: true },
    erpCustomerId: { type: String, default: null },
    status: { type: String, enum: ['received', 'applied', 'queued', 'ignored'], default: 'received' },
    receivedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'erp_webhook_events', versionKey: false },
);
export const ErpWebhookEventModel = model('ErpWebhookEvent', webhookEventSchema);
