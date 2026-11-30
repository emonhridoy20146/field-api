import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync, freshPull, runDeltaSync, signWebhook } from '../../src/modules/erp-gateway/index.js';
import { ErpSyncStateModel } from '../../src/modules/erp-gateway/models/sync-state.model.js';
import { ErpWebhookEventModel } from '../../src/modules/erp-gateway/models/webhook-event.model.js';
import { CustomerModel } from '../../src/modules/customers/models/customer.model.js';
import { MemoryPushSender, setPushSender } from '../../src/modules/notifications/index.js';
import { clearSettingsCache, setSystem } from '../../src/modules/settings/index.js';
import { dispatchOutbox, OutboxModel } from '../../src/core/events/outbox.js';

// 1.56.0 (FR-ERP-010..012, ADR-074): ERP webhook, change-list catch-up, scoped force sync, fresh reloads.
const SECRET = 'test-webhook-secret-0000000000000000000000'; // fake, test only
const TOKEN_FS1 = 'fcm-token-for-tests-webhook-fs1-000001';
const TOKEN_FS2 = 'fcm-token-for-tests-webhook-fs2-000002';
const TOKEN_FSB = 'fcm-token-for-tests-webhook-fsB-000003';
const A_CUSTOMER = '100245'; // branch BRL01 (branchA)
const B_CUSTOMER = '200301'; // branch PTK01 (branchB)

let t: TestApp;
let s: Seeded;
const push = new MemoryPushSender();
let seq = 1000;

const unix = () => Math.floor(t.clock.now().getTime() / 1000);

async function webhook(body: Record<string, unknown>, opts: { ts?: number; secret?: string; sig?: string; eventId?: string } = {}) {
  const raw = JSON.stringify(body);
  const ts = String(opts.ts ?? unix());
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/v1/erp/webhook',
    headers: {
      'content-type': 'application/json',
      'x-field-timestamp': ts,
      'x-field-signature': opts.sig ?? signWebhook(opts.secret ?? SECRET, ts, raw),
      'x-field-event-id': opts.eventId ?? String(body.id),
    },
    payload: raw,
  });
  return { status: res.statusCode, body: res.json() as Record<string, any> };
}

const nextId = () => String(++seq);
const renameInErp = (erpId: string, en: string) => {
  const c = t.erp.customers.get(erpId)!;
  t.erp.upsertCustomer({ ...c, name: { en, bn: en }, updatedAt: t.clock.now().toISOString() });
};
const cached = async (erpId: string) => (await CustomerModel.findOne({ erpCustomerId: erpId }).lean()) as Record<string, any>;

async function setSetting(key: string, value: unknown) {
  await setSystem(key, value);
  clearSettingsCache();
}

beforeAll(async () => {
  t = await createTestApp({ env: { ERP_WEBHOOK_SECRET: SECRET } }); // 10:00 Dhaka
  s = await seedBasics(t);
  setPushSender(push);
  await deltaSync();
  for (const [phone, token] of [['01700000003', TOKEN_FS1], ['01700000004', TOKEN_FS2], ['01700000005', TOKEN_FSB]] as const) {
    const c = await as(t, phone);
    expect((await c.post('/devices/push-token', { deviceId: `dev-${phone}`, fcmToken: token })).status).toBe(204);
  }
});
afterAll(async () => t.close());
beforeEach(() => {
  push.sent = [];
  t.erp.getCustomerDelayMs = 0;
  t.erp.unavailable = false;
});

describe('POST /erp/webhook (FR-ERP-010)', () => {
  it('a signed event: the customer is fetched now, cached, in the change feed, and its phones get a data-only sync push', async () => {
    const fs1 = await as(t, '01700000003');
    const before = await fs1.get('/sync/pull?cursor=s_0');
    const cursor = before.body.nextCursor as string;
    t.clock.advance(60_000);
    renameInErp(A_CUSTOMER, 'Karim Uddin (renamed in ERP)');
    const id = nextId();
    const r = await webhook({ id, type: 'payment.created', occurredAt: t.clock.now().toISOString(), customerId: Number(A_CUSTOMER), paymentId: 7781, branchId: 3 });
    expect(r.status).toBe(200);
    expectConforms('POST', '/erp/webhook', 200, r.body);
    expect(r.body).toEqual({ received: true, eventId: id, status: 'applied' });
    // cache updated, with the time it was fetched (CLAUDE.md §2.1)
    const c = await cached(A_CUSTOMER);
    expect(c.name.en).toBe('Karim Uddin (renamed in ERP)');
    expect((c.erpFetchedAt as Date).toISOString()).toBe(t.clock.now().toISOString());
    // change feed: the phone's next pull returns it
    const pull = await fs1.get(`/sync/pull?cursor=${cursor}`);
    const ch = pull.body.changes.find((x: { entity: string; id: string }) => x.entity === 'customer' && x.id === c._id.toHexString());
    expect(ch?.data.name.en).toBe('Karim Uddin (renamed in ERP)');
    // one data-only push to the branch's field staff (whole-branch visibility), not to branch B
    expect(push.sent).toHaveLength(1);
    const msg = push.sent[0]!;
    expect(msg.message).toMatchObject({ type: 'sync', title: '', body: '', dataOnly: true, collapseKey: 'sync', data: { type: 'sync', reason: 'erp', customerId: c._id.toHexString() } });
    expect(msg.tokens.sort()).toEqual([TOKEN_FS1, TOKEN_FS2].sort());
    expect(msg.tokens).not.toContain(TOKEN_FSB);
    // the push is not a stored notification
    expect((await fs1.get('/notifications')).body.items.some((n: { type: string }) => n.type === 'sync')).toBe(false);
  });

  it('the ERP\'s own type names and uuid event ids (howlader-ERP PR #6)', async () => {
    const id = '0193a1c2-7d4e-7a10-9b2c-3f4e5d6c7b8a';
    renameInErp(A_CUSTOMER, 'Via sales_invoice.posted');
    const r = await webhook({ id, type: 'sales_invoice.posted', occurredAt: '2026-11-15T04:00:00.123Z', customerId: Number(A_CUSTOMER), salesInvoiceId: 991, branchId: 3 });
    expect(r.body).toEqual({ received: true, eventId: id, status: 'applied' });
    expect((await cached(A_CUSTOMER)).name.en).toBe('Via sales_invoice.posted');
    expect((await webhook({ id: nextId(), type: 'installment_schedule.written_off', customerId: A_CUSTOMER })).body.status).toBe('applied');
    expect((await webhook({ id: nextId(), type: 'payment.updated', customerId: A_CUSTOMER })).body.status).toBe('applied');
  });

  it('a repeat of the same event id (ERP retry or replay) answers duplicate and does nothing', async () => {
    const id = nextId();
    const body = { id, type: 'customer.updated', customerId: A_CUSTOMER };
    expect((await webhook(body)).body.status).toBe('applied');
    push.sent = [];
    renameInErp(A_CUSTOMER, 'Changed after the first delivery');
    const again = await webhook(body);
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('duplicate');
    expect(push.sent).toHaveLength(0);
    expect((await cached(A_CUSTOMER)).name.en).not.toBe('Changed after the first delivery');
    // kept with a 7-day expiry (TTL index)
    const ev = await ErpWebhookEventModel.findById(id).lean();
    expect(ev!.expiresAt.getTime() - t.clock.now().getTime()).toBe(7 * 86_400_000);
  });

  it('401 for a bad signature, another secret, a changed body, a missing header or a stale timestamp; nothing recorded', async () => {
    const body = { id: nextId(), type: 'customer.updated', customerId: A_CUSTOMER };
    const raw = JSON.stringify(body);
    expect((await webhook(body, { secret: `${SECRET}-other` })).status).toBe(401);
    expect((await webhook(body, { sig: 'sha256=' + '0'.repeat(64) })).status).toBe(401);
    expect((await webhook(body, { sig: signWebhook(SECRET, String(unix()), raw.replace(A_CUSTOMER, B_CUSTOMER)) })).status).toBe(401);
    const stale = unix() - 301;
    const r = await webhook(body, { ts: stale });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('UNAUTHENTICATED');
    expect((await webhook(body, { ts: unix() + 301 })).status).toBe(401);
    const noSig = await t.app.inject({ method: 'POST', url: '/api/v1/erp/webhook', headers: { 'content-type': 'application/json' }, payload: raw });
    expect(noSig.statusCode).toBe(401);
    expect(await ErpWebhookEventModel.findById(body.id)).toBeNull();
    expect(push.sent).toHaveLength(0);
  });

  it('400 when the body has no id/type or the header id differs; unknown and employee types answer ignored', async () => {
    expect((await webhook({ type: 'customer.updated' }, { eventId: 'x' })).status).toBe(400);
    expect((await webhook({ id: nextId(), type: 'customer.updated', customerId: A_CUSTOMER }, { eventId: 'other' })).status).toBe(400);
    expect((await webhook({ id: nextId(), type: 'employee.updated', employeeId: 7 })).body.status).toBe('ignored');
    expect((await webhook({ id: nextId(), type: 'warehouse.moved' })).body.status).toBe('ignored');
    expect(push.sent).toHaveLength(0);
  });

  it('no customer id: queued for the next delta sync, answered at once', async () => {
    const r = await webhook({ id: nextId(), type: 'invoice.posted', salesInvoiceId: 55 });
    expect(r.body.status).toBe('queued');
  });

  it('a slow ERP: answers 200 queued within the timeout, the outbox finishes the refresh and pushes', async () => {
    await setSetting('erp.freshFetchTimeoutSec', 1);
    t.erp.getCustomerDelayMs = 1500;
    renameInErp(A_CUSTOMER, 'Renamed while the ERP was slow');
    const started = Date.now();
    const r = await webhook({ id: nextId(), type: 'customer.updated', customerId: A_CUSTOMER });
    expect(Date.now() - started).toBeLessThan(1400);
    expect(r.body.status).toBe('queued');
    expect(await OutboxModel.countDocuments({ type: 'erp.refresh_customer', status: 'pending' })).toBe(1);
    t.erp.getCustomerDelayMs = 0;
    push.sent = [];
    const st = await dispatchOutbox(10);
    expect(st.done).toBeGreaterThanOrEqual(1);
    expect((await cached(A_CUSTOMER)).name.en).toBe('Renamed while the ERP was slow');
    expect(push.sent.length).toBeGreaterThanOrEqual(1);
    await setSetting('erp.freshFetchTimeoutSec', 8);
  });

  it('ERP down: queued; the webhook still answers 200', async () => {
    t.erp.unavailable = true;
    const r = await webhook({ id: nextId(), type: 'payment.deleted', customerId: A_CUSTOMER });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('queued');
    t.erp.unavailable = false;
    await dispatchOutbox(10);
  });

  it('404 while ERP_WEBHOOK_SECRET is not set (webhook off)', async () => {
    const cfg = t.ctx.config as { ERP_WEBHOOK_SECRET?: string };
    cfg.ERP_WEBHOOK_SECRET = undefined;
    try {
      expect((await webhook({ id: nextId(), type: 'customer.updated', customerId: A_CUSTOMER })).status).toBe(404);
      const h = await t.app.inject({ method: 'GET', url: '/api/v1/system/health' });
      expect(h.json().erpWebhook).toMatchObject({ enabled: false });
    } finally {
      cfg.ERP_WEBHOOK_SECRET = SECRET;
    }
  });

  it('health and status show the webhook on and when it last delivered', async () => {
    const h = await t.app.inject({ method: 'GET', url: '/api/v1/system/health' });
    expectConforms('GET', '/system/health', 200, h.json());
    expect(h.json().erpWebhook.enabled).toBe(true);
    expect(h.json().erpWebhook.lastReceivedAt).toBe(t.clock.now().toISOString());
  });

  it('Dhaka business date is unaffected: an event at 18:30 UTC derives the next Dhaka day', async () => {
    const saved = t.clock.now();
    t.clock.set('2026-11-15T18:30:00Z'); // 00:30 Dhaka on the 16th
    try {
      const r = await webhook({ id: nextId(), type: 'schedule.changed', customerId: A_CUSTOMER });
      expect(r.body.status).toBe('applied');
      expect((await cached(A_CUSTOMER)).derived.computedFor).toBe('2026-11-16');
      t.clock.set('2026-11-15T17:59:00Z'); // 23:59 Dhaka on the 15th
      await webhook({ id: nextId(), type: 'schedule.changed', customerId: A_CUSTOMER });
      expect((await cached(A_CUSTOMER)).derived.computedFor).toBe('2026-11-15');
    } finally {
      t.clock.set(saved.toISOString());
    }
  });
});

describe('ERP change list catch-up (FR-ERP-010)', () => {
  it('an ERP without /changes (404): the delta sync runs as before and the status says unavailable', async () => {
    t.erp.changes = null;
    const out = await runDeltaSync();
    expect(out.changes).toBe(0);
    expect(out.partial).toBe(false);
    const sa = await as(t, '01700000001');
    expect((await sa.get('/system/erp-sync/status')).body.changesFeed).toBe('unavailable');
  });

  it('with /changes: each named customer is refreshed once (pushed), and the next run continues after the last event id', async () => {
    await ErpSyncStateModel.deleteOne({ _id: 'changes' });
    renameInErp(B_CUSTOMER, 'Jamal (changed, webhook missed)');
    t.erp.changes = [
      { eventId: '1', type: 'payment.created', occurredAt: null, erpCustomerId: B_CUSTOMER, erpInvoiceId: null, erpPaymentId: '9', erpEmployeeId: null, erpBranchId: '4' },
      { eventId: '2', type: 'invoice.updated', occurredAt: null, erpCustomerId: B_CUSTOMER, erpInvoiceId: '5', erpPaymentId: null, erpEmployeeId: null, erpBranchId: '4' },
      { eventId: '3', type: 'employee.updated', occurredAt: null, erpCustomerId: null, erpInvoiceId: null, erpPaymentId: null, erpEmployeeId: '7', erpBranchId: null },
    ];
    const out = await runDeltaSync();
    expect(out.changes).toBe(1);
    expect((await cached(B_CUSTOMER)).name.en).toBe('Jamal (changed, webhook missed)');
    expect(push.sent.some((m) => m.tokens.includes(TOKEN_FSB) && m.message.type === 'sync')).toBe(true);
    expect((await ErpSyncStateModel.findById('changes').lean())!.cursor).toBe('3');
    // nothing new → nothing refreshed
    expect((await runDeltaSync()).changes).toBe(0);
    t.erp.changes.push({ eventId: '4', type: 'customer.updated', occurredAt: null, erpCustomerId: A_CUSTOMER, erpInvoiceId: null, erpPaymentId: null, erpEmployeeId: null, erpBranchId: '3' });
    expect((await runDeltaSync()).changes).toBe(1);
    const sa = await as(t, '01700000001');
    expect((await sa.get('/system/erp-sync/status')).body.changesFeed).toBe('available');
  });

  it('410 CURSOR_EXPIRED: starts again from a time, and the delta sync still runs', async () => {
    t.erp.changesPrunedBefore = '100';
    t.erp.changes = [{ eventId: '150', type: 'sales_invoice.updated', occurredAt: null, erpCustomerId: B_CUSTOMER, erpInvoiceId: '5', erpPaymentId: null, erpEmployeeId: null, erpBranchId: '4' }];
    const out = await runDeltaSync(); // saved cursor '4' < '100' → expired
    expect(out.changes).toBe(1);
    expect(out.partial).toBe(false);
    expect((await ErpSyncStateModel.findById('changes').lean())!.cursor).toBe('150');
    t.erp.changesPrunedBefore = null;
  });
});

describe('POST /system/erp-sync scopes and GET /system/erp-sync/status (FR-ERP-007, FR-ERP-011)', () => {
  it('branch scope syncs that branch only; customer scope fetches that customer live', async () => {
    const sa = await as(t, '01700000001');
    const b = await sa.post('/system/erp-sync', { branchId: s.branchA });
    expect(b.status).toBe(200);
    expectConforms('POST', '/system/erp-sync', 200, b.body);
    expect(b.body).toMatchObject({ scope: 'branch', branches: 1, partial: false });
    const branchCustomers = await CustomerModel.countDocuments({ branchId: s.branchA });
    expect(b.body.customers).toBeLessThanOrEqual(branchCustomers);
    expect(typeof b.body.lastSyncAt).toBe('string');

    const c = await cached(A_CUSTOMER);
    renameInErp(A_CUSTOMER, 'Forced one customer');
    const one = await sa.post('/system/erp-sync', { customerId: c._id.toHexString() });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ scope: 'customer', customers: 1 });
    expect((await cached(A_CUSTOMER)).name.en).toBe('Forced one customer');
    // the button without a body is unchanged
    const all = await sa.post('/system/erp-sync', {});
    expect(all.body.scope).toBe('all');
  });

  it('scope: a branch manager of A gets 404 for branch B and for a customer of B; both ids is 400', async () => {
    const bm = await as(t, '01700000002');
    expect((await bm.post('/system/erp-sync', { branchId: s.branchA })).status).toBe(200);
    expect((await bm.post('/system/erp-sync', { branchId: s.branchB })).status).toBe(404);
    const bCustomer = await cached(B_CUSTOMER);
    expect((await bm.post('/system/erp-sync', { customerId: bCustomer._id.toHexString() })).status).toBe(404);
    expect((await bm.post('/system/erp-sync', { customerId: 'not-an-id' })).status).toBe(404);
    expect((await bm.post('/system/erp-sync', { branchId: s.branchA, customerId: bCustomer._id.toHexString() })).status).toBe(400);
    expect((await bm.post('/system/erp-sync', { wait: 'yes' })).status).toBe(400);
    expect((await bm.post('/system/erp-sync', { other: 1 })).status).toBe(400);
  });

  it('wait: false answers 202 and the outbox runs it', async () => {
    const sa = await as(t, '01700000001');
    const q = await sa.post('/system/erp-sync', { branchId: s.branchB, wait: false });
    expect(q.status).toBe(202);
    expectConforms('POST', '/system/erp-sync', 202, q.body);
    expect(q.body).toMatchObject({ queued: true, scope: 'branch' });
    expect((await sa.get('/system/erp-sync/status')).body.pending.syncRequests).toBe(1);
    await dispatchOutbox(10);
    expect((await sa.get('/system/erp-sync/status')).body.pending.syncRequests).toBe(0);
  });

  it('status: fields for the admin; 403 for field staff and viewers; 401 without a token', async () => {
    const sa = await as(t, '01700000001');
    const st = await sa.get('/system/erp-sync/status');
    expect(st.status).toBe(200);
    expectConforms('GET', '/system/erp-sync/status', 200, st.body);
    expect(st.body).toMatchObject({ webhookEnabled: true, pending: { refreshes: 0 } });
    expect(st.body.lagSec).toBeGreaterThanOrEqual(0);
    expect(st.body.lastWebhookAt).not.toBeNull();
    expect((await (await as(t, '01700000002')).get('/system/erp-sync/status')).status).toBe(200);
    expect((await (await as(t, '01700000003')).get('/system/erp-sync/status')).status).toBe(403);
    expect((await (await as(t, '01700000006')).get('/system/erp-sync/status')).status).toBe(403);
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/system/erp-sync/status' })).statusCode).toBe(401);
    expect((await (await as(t, '01700000003')).post('/system/erp-sync', { branchId: s.branchA })).status).toBe(403);
  });

  it('status lists a failing branch', async () => {
    await ErpSyncStateModel.updateOne({ _id: 'customers:branch:4' }, { $set: { lastError: 'customers: ERP 500', lastErrorAt: t.clock.now(), consecutiveFailures: 2 } });
    const st = await (await as(t, '01700000001')).get('/system/erp-sync/status');
    expect(st.body.errors[0]).toMatchObject({ scope: 'branch:4', message: 'customers: ERP 500', consecutiveFailures: 2 });
    await ErpSyncStateModel.updateOne({ _id: 'customers:branch:4' }, { $set: { lastError: null, consecutiveFailures: 0 } });
  });
});

describe('fresh reloads (FR-ERP-012)', () => {
  it('GET /customers/{id}?fresh=true fetches from the ERP; slow or down ERP → the cache with erpFetchedAt', async () => {
    const fs1 = await as(t, '01700000003');
    const id = (await cached(A_CUSTOMER))._id.toHexString();
    t.clock.advance(5_000);
    renameInErp(A_CUSTOMER, 'Fresh from the ERP');
    const r = await fs1.get(`/customers/${id}?fresh=true`);
    expect(r.status).toBe(200);
    expectConforms('GET', '/customers/{id}', 200, r.body);
    expect(r.body.name.en).toBe('Fresh from the ERP');
    expect(r.body.freshness).toEqual({ source: 'erp', erpFetchedAt: t.clock.now().toISOString() });
    // plain GET has no freshness block
    expect((await fs1.get(`/customers/${id}`)).body.freshness).toBeUndefined();

    await setSetting('erp.freshFetchTimeoutSec', 1);
    t.erp.getCustomerDelayMs = 1500;
    const fetchedBefore = (await cached(A_CUSTOMER)).erpFetchedAt.toISOString();
    t.clock.advance(5_000);
    const slow = await fs1.get(`/customers/${id}?fresh=true`);
    expect(slow.status).toBe(200);
    expect(slow.body.freshness).toEqual({ source: 'cache', reason: 'timeout', erpFetchedAt: fetchedBefore });
    t.erp.getCustomerDelayMs = 0;
    await setSetting('erp.freshFetchTimeoutSec', 8);
    await new Promise((res) => setTimeout(res, 600)); // let the background fetch finish before the next case

    t.erp.unavailable = true;
    const down = await fs1.get(`/customers/${id}?fresh=true`);
    expect(down.body.freshness).toMatchObject({ source: 'cache', reason: 'erp_unavailable' });
    t.erp.unavailable = false;
  });

  it('fresh=true respects scope (404), auth (401) and validates (400)', async () => {
    const bId = (await cached(B_CUSTOMER))._id.toHexString();
    expect((await (await as(t, '01700000003')).get(`/customers/${bId}?fresh=true`)).status).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: `/api/v1/customers/${bId}?fresh=true` })).statusCode).toBe(401);
    expect((await (await as(t, '01700000005')).get(`/customers/${bId}?fresh=maybe`)).status).toBe(400);
  });

  it('GET /sync/pull?fresh=true: runs when the last run is old, skips when recent, never fails on the ERP; requests share a run', async () => {
    const fs1 = await as(t, '01700000003');
    const head = (await fs1.get('/sync/pull?cursor=s_0')).body.nextCursor as string;
    await ErpSyncStateModel.deleteOne({ _id: 'delta-run' });
    t.erp.changes = null;
    const first = await fs1.get(`/sync/pull?cursor=${head}&fresh=true`);
    expect(first.status).toBe(200);
    expectConforms('GET', '/sync/pull', 200, first.body);
    expect(first.body.erpSync).toMatchObject({ ran: true, partial: false });
    expect(first.body.erpSync.lastSyncAt).toBe(t.clock.now().toISOString());
    // within erp.freshPullMaxAgeSec (60): no new run
    t.clock.advance(30_000);
    const recent = await fs1.get(`/sync/pull?cursor=${head}&fresh=true`);
    expect(recent.body.erpSync).toMatchObject({ ran: false, skipped: 'recent' });
    // a plain pull has no erpSync
    expect((await fs1.get(`/sync/pull?cursor=${head}`)).body.erpSync).toBeUndefined();
    // older than the setting: runs again; two at once share one run
    t.clock.advance(31_000);
    const [a, b] = await Promise.all([freshPull(), freshPull()]);
    expect(a).toMatchObject({ ran: true });
    expect(b).toMatchObject({ ran: true, coalesced: true });
    // a run holding the lock on another instance: this one does not wait
    t.clock.advance(61_000);
    await ErpSyncStateModel.updateOne({ _id: 'manual-sync' }, { $set: { lockedUntil: new Date(t.clock.now().getTime() + 30_000) } });
    expect((await fs1.get(`/sync/pull?cursor=${head}&fresh=true`)).body.erpSync).toMatchObject({ ran: false, skipped: 'busy' });
    await ErpSyncStateModel.updateOne({ _id: 'manual-sync' }, { $set: { lockedUntil: null } });
    // ERP down: the pull still works
    t.clock.advance(61_000);
    t.erp.unavailable = true;
    const down = await fs1.get(`/sync/pull?cursor=${head}&fresh=true`);
    expect(down.status).toBe(200);
    expect(down.body.erpSync).toMatchObject({ ran: false, skipped: 'erp_unavailable' });
    t.erp.unavailable = false;
    // a customer changed in the ERP arrives in the same pull
    t.clock.advance(61_000);
    renameInErp(A_CUSTOMER, 'Arrives with pull-to-refresh');
    t.erp.customers.get(A_CUSTOMER)!.updatedAt = t.clock.now().toISOString();
    const withIt = await fs1.get(`/sync/pull?cursor=${head}&fresh=true`);
    expect(withIt.body.changes.some((c: { entity: string; data?: { name?: { en?: string } } }) => c.entity === 'customer' && c.data?.name?.en === 'Arrives with pull-to-refresh')).toBe(true);
    // validation and auth
    expect((await fs1.get(`/sync/pull?cursor=${head}&fresh=1`)).status).toBe(400);
    expect((await t.app.inject({ method: 'GET', url: `/api/v1/sync/pull?cursor=${head}&fresh=true` })).statusCode).toBe(401);
  });

  it('erp.freshPullMaxAgeSec is a setting with a range', async () => {
    const sa = await as(t, '01700000001');
    expect((await sa.patch('/settings', { changes: { 'erp.freshPullMaxAgeSec': 5000 }, reason: 'range test' })).status).toBe(400);
    expect((await sa.patch('/settings', { changes: { 'erp.freshPullMaxAgeSec': 120 }, reason: 'range test' })).status).toBe(200);
    expect((await sa.patch('/settings', { changes: { 'erp.freshPullMaxAgeSec': 60 }, reason: 'range test' })).status).toBe(200);
  });
});
