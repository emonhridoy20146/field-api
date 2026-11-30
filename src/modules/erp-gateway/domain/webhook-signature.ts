import { createHmac, timingSafeEqual } from 'node:crypto';

/** 1.56.0 (ADR-074): how far the ERP's `X-Field-Timestamp` may be from the server time. */
export const WEBHOOK_TOLERANCE_SEC = 300;

export type SignatureVerdict = 'ok' | 'missing' | 'malformed' | 'stale' | 'mismatch';

/** `sha256=` + hex HMAC-SHA256(secret, timestamp + "." + rawBody), the value the ERP sends in `X-Field-Signature`. */
export function signWebhook(secret: string, timestamp: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}

/**
 * Checks an ERP webhook call. The timestamp is part of the signed text, so a captured call cannot be replayed with a
 * new timestamp; within the 5-minute window the event id makes a replay a no-op (the caller dedupes).
 * The comparison is constant-time over equal-length buffers.
 */
export function verifyWebhook(p: {
  secret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  nowSec: number;
  toleranceSec?: number;
}): SignatureVerdict {
  if (!p.timestamp || !p.signature) return 'missing';
  if (!/^\d{1,12}$/.test(p.timestamp) || !/^sha256=[0-9a-fA-F]{64}$/.test(p.signature)) return 'malformed';
  if (Math.abs(p.nowSec - Number(p.timestamp)) > (p.toleranceSec ?? WEBHOOK_TOLERANCE_SEC)) return 'stale';
  const want = Buffer.from(signWebhook(p.secret, p.timestamp, p.rawBody).slice(7), 'hex');
  const got = Buffer.from(p.signature.slice(7), 'hex');
  return want.length === got.length && timingSafeEqual(want, got) ? 'ok' : 'mismatch';
}

/**
 * What a webhook event type asks FOS to do. Employees are read live (nothing cached), so they need nothing.
 * 1.59.0 (ADR-077): `hr` = an HR or payroll change, handed to the hr module (caches, change feed).
 */
export type WebhookAction = 'refresh_customer' | 'hr' | 'ignore';

/** 1.59.0: the ERP's HR attendance v2 / payroll v2 events (E-38). */
export const HR_EVENT_TYPES = new Set(['attendance.changed', 'hr_settings.changed', 'payroll.changed']);

// The ERP's names (howlader-ERP PR #6, E-27), plus the short aliases agreed first (invoice.*, schedule.changed).
const CUSTOMER_TYPES = new Set([
  'customer.created',
  'customer.updated',
  'sales_invoice.posted',
  'sales_invoice.updated',
  'sales_invoice.cancelled',
  'sales_invoice.returned',
  'payment.updated',
  'installment_schedule.changed',
  'installment_schedule.written_off',
  'invoice.posted',
  'invoice.updated',
  'invoice.cancelled',
  'invoice.returned',
  'payment.created',
  'payment.deleted',
  'payment.reallocated',
  'schedule.changed',
]);

export function webhookAction(type: string): WebhookAction {
  if (HR_EVENT_TYPES.has(type)) return 'hr';
  return CUSTOMER_TYPES.has(type) ? 'refresh_customer' : 'ignore';
}
