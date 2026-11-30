import { describe, expect, it } from 'vitest';
import { signWebhook, verifyWebhook, webhookAction, WEBHOOK_TOLERANCE_SEC } from '../domain/webhook-signature.js';
import { mapChangeEvent, mapChangePage } from '../mappers/laravel-v1.js';

// 1.56.0 (FR-ERP-010, ADR-074). Fake secret, test only.
const SECRET = 'test-webhook-secret-000000000000000000000';
const BODY = '{"id":"98123","type":"payment.created","customerId":100245}';
const NOW = 1_796_035_200;

const check = (over: Partial<Parameters<typeof verifyWebhook>[0]> = {}) =>
  verifyWebhook({ secret: SECRET, timestamp: String(NOW), signature: signWebhook(SECRET, String(NOW), BODY), rawBody: BODY, nowSec: NOW, ...over });

describe('verifyWebhook', () => {
  it('accepts the ERP signature: sha256=hex(HMAC(secret, timestamp + "." + body))', () => {
    expect(signWebhook(SECRET, '1', 'x')).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(check()).toBe('ok');
    // upper-case hex is the same signature
    expect(check({ signature: `sha256=${signWebhook(SECRET, String(NOW), BODY).slice(7).toUpperCase()}` })).toBe('ok');
  });

  it('refuses a missing header, a malformed one, another secret, a changed body or a changed timestamp', () => {
    expect(check({ signature: undefined })).toBe('missing');
    expect(check({ timestamp: undefined })).toBe('missing');
    expect(check({ signature: 'sha256=abc' })).toBe('malformed');
    expect(check({ signature: signWebhook(SECRET, String(NOW), BODY).slice(7) })).toBe('malformed');
    expect(check({ timestamp: '17960352OO' })).toBe('malformed');
    expect(check({ secret: `${SECRET}x` })).toBe('mismatch');
    expect(check({ rawBody: BODY.replace('100245', '100246') })).toBe('mismatch');
    // the timestamp is signed: moving it inside the window does not help a replay
    expect(check({ timestamp: String(NOW + 1) })).toBe('mismatch');
  });

  it('refuses a timestamp more than 5 minutes away, either way (the boundary is allowed)', () => {
    const at = (ts: number) => check({ timestamp: String(ts), signature: signWebhook(SECRET, String(ts), BODY) });
    expect(at(NOW - WEBHOOK_TOLERANCE_SEC)).toBe('ok');
    expect(at(NOW + WEBHOOK_TOLERANCE_SEC)).toBe('ok');
    expect(at(NOW - WEBHOOK_TOLERANCE_SEC - 1)).toBe('stale');
    expect(at(NOW + WEBHOOK_TOLERANCE_SEC + 1)).toBe('stale');
  });
});

describe('webhookAction', () => {
  it('refreshes the customer for customer, invoice, payment and schedule events; ignores the rest', () => {
    // the ERP's names (howlader-ERP PR #6)
    for (const t of ['sales_invoice.posted', 'sales_invoice.updated', 'sales_invoice.cancelled', 'sales_invoice.returned', 'payment.updated', 'installment_schedule.changed', 'installment_schedule.written_off'])
      expect(webhookAction(t)).toBe('refresh_customer');
    // and the aliases agreed first
    for (const t of ['customer.created', 'customer.updated', 'invoice.posted', 'invoice.updated', 'invoice.cancelled', 'invoice.returned', 'payment.created', 'payment.deleted', 'payment.reallocated', 'schedule.changed'])
      expect(webhookAction(t)).toBe('refresh_customer');
    for (const t of ['employee.created', 'employee.updated', 'something.new', '']) expect(webhookAction(t)).toBe('ignore');
  });
});

describe('mapChangeEvent / mapChangePage (ASSUMPTION E-27)', () => {
  it('reads the webhook body (camelCase) and the change list (snake_case)', () => {
    expect(mapChangeEvent({ id: 98123, type: 'payment.created', occurredAt: '2026-11-30T08:01:02Z', customerId: 100245, paymentId: 7781, branchId: 3 })).toEqual({
      eventId: '98123',
      type: 'payment.created',
      occurredAt: '2026-11-30T08:01:02Z',
      erpCustomerId: '100245',
      erpInvoiceId: null,
      erpPaymentId: '7781',
      erpEmployeeId: null,
      erpBranchId: '3',
    });
    expect(mapChangeEvent({ event_id: '5', event: 'invoice.posted', customer_id: '9', sales_invoice_id: 44, occurred_at: null })).toMatchObject({ eventId: '5', type: 'invoice.posted', erpCustomerId: '9', erpInvoiceId: '44' });
  });

  it('drops a notice without id or type, or with an over-long id', () => {
    expect(mapChangeEvent({ type: 'customer.updated' })).toBeNull();
    expect(mapChangeEvent({ id: 1 })).toBeNull();
    expect(mapChangeEvent({ id: 'x'.repeat(101), type: 'customer.updated' })).toBeNull();
    expect(mapChangeEvent('nope')).toBeNull();
    expect(mapChangeEvent({ id: 1, type: 'customer.updated', customerId: { bad: true } })).toBeNull();
  });

  it('a page: unreadable notices are dropped, next comes from meta.next or meta.next_since', () => {
    expect(mapChangePage({ data: [{ id: 1, type: 'customer.updated', customerId: 1 }, { type: 'x' }], meta: { next: 1 } })).toEqual({
      items: [expect.objectContaining({ eventId: '1' })],
      next: '1',
    });
    expect(mapChangePage({ data: [], meta: { next_since: '7' } }).next).toBe('7');
    expect(mapChangePage({ data: [], meta: { next: null, has_more: false } })).toEqual({ items: [], next: null, hasMore: false });
    expect(mapChangePage({}).items).toEqual([]);
    expect(mapChangePage(null).next).toBeNull();
  });
});
