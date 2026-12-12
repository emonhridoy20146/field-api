import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, handIn, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { dispatchOutbox } from '../../src/core/events/outbox.js';
import { setSystem } from '../../src/modules/settings/index.js';
import { verifyChain } from '../../src/modules/audit/index.js';

let t: TestApp;
let s: Seeded;
const ids: Record<string, string> = {};
let seq = 0;
const receipt = () => `BRL01-FS014-261115-${String(++seq).padStart(4, '0')}`;
const body = (over: Record<string, unknown> = {}) => ({
  clientId: randomUUID(),
  customerId: ids['100246'],
  amountPoisha: 350000,
  method: 'cash',
  receiptNo: receipt(),
  recordedAt: '2026-11-15T03:55:00Z',
  deviceTime: '2026-11-15T03:55:05Z',
  geo: { lat: 22.7053, lng: 90.3651, accuracyM: 12 },
  ...over,
});
// 1.35.0 (FR-CASH-010): a collection goes to the ERP once it is deposited, so these journeys hand it in right away.
const post = async (c: Awaited<ReturnType<typeof as>>, b: Record<string, unknown>, key = randomUUID()) => {
  const res = await c.post('/collections', b, { 'idempotency-key': key });
  if (res.status === 201) await handIn(c);
  return { key, res };
};

beforeAll(async () => {
  t = await createTestApp();
  // These journeys post several collections on one invoice in a day: OD-27 granted here.
  // The ERP default (one per day → DUPLICATE_SAME_DAY) has its own test below.
  t.erp.allowSameDay = true;
  s = await seedBasics(t);
  await deltaSync();
  for (const e of ['100245', '100246', '100247', '100248', '200301']) ids[e] = (await getByErpId(e))!.id;
  await applyAssignments([
    { customerId: ids['100245']!, assigneeId: s.fs1.id },
    { customerId: ids['100246']!, assigneeId: s.fs1.id },
    { customerId: ids['100248']!, assigneeId: s.fs1.id },
  ]);
});
afterAll(async () => t.close());

describe('record + post (FR-COL-001..005, 008)', () => {
  let id = '';
  let key = '';
  let first: Record<string, unknown> = {};
  it('records a cash collection (201), then the worker posts it to ERP', async () => {
    const fs = await as(t, '01700000003');
    first = body();
    const r = await post(fs, first);
    key = r.key;
    expect(r.res.status).toBe(201);
    expectConforms('POST', '/collections', 201, r.res.body);
    expect(r.res.body.status).toBe('received');
    expect(r.res.body.erpPlanId).toBe('55100'); // only active plan auto-chosen
    expect(r.res.body.flags).toEqual([]);
    id = r.res.body.id;
    await dispatchOutbox();
    const g = await fs.get(`/collections/${id}`);
    expect(g.body.status).toBe('posted');
    expect(g.body.erpReceiptNo).toMatch(/^PAY-20261115-/);
    // customer balance refreshed from ERP
    expect((await fs.get(`/customers/${ids['100246']}`)).body.totalOutstandingPoisha).toBe(2100000);
  });

  it('same key + same payload replays (200); different payload → 409; same receipt with new key → 409', async () => {
    const fs = await as(t, '01700000003');
    const again = await fs.post('/collections', first, { 'idempotency-key': key });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(id);
    expect(again.body.replayed).toBe(true);
    const diff = await fs.post('/collections', { ...first, amountPoisha: 1 }, { 'idempotency-key': key });
    expect(diff.status).toBe(409);
    expect(diff.body.code).toBe('IDEMPOTENCY_MISMATCH');
    const dupReceipt = await fs.post('/collections', { ...first, clientId: randomUUID() }, { 'idempotency-key': randomUUID() });
    expect(dupReceipt.status).toBe(409);
    expect(dupReceipt.body.code).toBe('DUPLICATE_RECEIPT_NO');
    expect(t.erp.postCalls).toBe(1);
  });

  it('validates: header, txn ref for mobile, receipt prefix, plan choice when several active', async () => {
    const fs = await as(t, '01700000003');
    expect((await fs.post('/collections', body())).status).toBe(400); // no Idempotency-Key
    const noRef = await post(fs, body({ method: 'bkash' }));
    expect(noRef.res.status).toBe(400);
    expect(noRef.res.body.details.fields[0].path).toBe('transactionRef');
    expect((await post(fs, body({ receiptNo: 'BRL01-FS015-261115-0001' }))).res.status).toBe(400);
    expect((await post(fs, body({ customerId: ids['100248'] }))).res.body.details.fields[0].path).toBe('erpPlanId');
    expect((await post(fs, body({ customerId: ids['200301'] }))).res.status).toBe(404);
  });

  it('flags far_from_pin, mock, late sync and duplicate txn ref but never blocks', async () => {
    const fs = await as(t, '01700000003');
    await post(fs, body({ method: 'bkash', transactionRef: 'ab12cd34ef', amountPoisha: 1000 }));
    const r = await post(fs, body({ customerId: ids['100245'], method: 'bkash', transactionRef: 'AB12CD34EF', amountPoisha: 1000, recordedAt: '2026-11-14T10:00:00Z', deviceTime: '2026-11-14T10:00:00Z', geo: { lat: 22.75, lng: 90.40, accuracyM: 8, mock: true } }));
    expect(r.res.status).toBe(201);
    expect(r.res.body.flags.sort()).toEqual(['duplicate_txn_ref', 'far_from_pin', 'late_sync', 'mock_location']);
  });
});

describe('no GPS fix (contract 1.2.0)', () => {
  it('accepts geo: null and flags no_location', async () => {
    const fs = await as(t, '01700000003');
    const r = await post(fs, body({ geo: null, geoUnavailableReason: 'location_off', amountPoisha: 500 }));
    expect(r.res.status).toBe(201);
    expectConforms('POST', '/collections', 201, r.res.body);
    expect(r.res.body.flags).toContain('no_location');
    expect(r.res.body.distanceToPinM).toBeNull();
  });
});

describe('ERP failures (07-test-plan §3)', () => {
  it('timeout after store: second attempt finds the payment by key, no double post', async () => {
    const fs = await as(t, '01700000003');
    await dispatchOutbox(); // drain earlier jobs so the injected failure hits ours
    const r = await post(fs, body({ amountPoisha: 100000 }));
    t.erp.failNext('timeout_after_store');
    await dispatchOutbox();
    expect((await fs.get(`/collections/${r.res.body.id}`)).body.status).toBe('posting');
    t.clock.advance(31_000);
    await dispatchOutbox();
    expect((await fs.get(`/collections/${r.res.body.id}`)).body.status).toBe('posted');
  });

  it('plan settled → conflict; manager resolves post_to_plan with the request key', async () => {
    const fs = await as(t, '01700000003');
    const r = await post(fs, body({ customerId: ids['100248'], erpPlanId: '54500', amountPoisha: 5000 }));
    t.erp.officePayment('100248', '54500', 1); // settled in office meanwhile
    await dispatchOutbox();
    const c = await fs.get(`/collections/${r.res.body.id}`);
    expect(c.body.status).toBe('conflict');
    expect(['PLAN_SETTLED', 'AMOUNT_EXCEEDS_OUTSTANDING']).toContain(c.body.conflict.code);
    const bm = await as(t, '01700000002');
    const list = await bm.get('/collections/conflicts');
    expect(list.body.items.map((x: { id: string }) => x.id)).toContain(r.res.body.id);
    expect((await fs.post(`/collections/${r.res.body.id}/resolve`, { action: 'void', reason: 'nope nope' }, { 'idempotency-key': randomUUID() })).status).toBe(403);
    const rk = randomUUID();
    const res = await bm.post(`/collections/${r.res.body.id}/resolve`, { action: 'post_to_plan', erpPlanId: '55300', reason: 'Customer agreed: apply to AC plan' }, { 'idempotency-key': rk });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('received');
    // replay of the same resolve request is harmless
    expect((await bm.post(`/collections/${r.res.body.id}/resolve`, { action: 'post_to_plan', erpPlanId: '55300', reason: 'Customer agreed: apply to AC plan' }, { 'idempotency-key': rk })).status).toBe(200);
    await dispatchOutbox();
    const done = await fs.get(`/collections/${r.res.body.id}`);
    expect(done.body.status).toBe('resolved_posted');
    expect(done.body.erpPlanId).toBe('55300');
  });

  it('void before posting cancels the ERP post', async () => {
    const fs = await as(t, '01700000003');
    const r = await post(fs, body({ amountPoisha: 2000 }));
    const bm = await as(t, '01700000002');
    const v = await bm.post(`/collections/${r.res.body.id}/void`, { reason: 'Entered twice by mistake' });
    expect(v.status).toBe(200);
    expect(v.body.status).toBe('voided');
    const calls = t.erp.postCalls;
    await dispatchOutbox();
    expect(t.erp.postCalls).toBe(calls);
    expect((await bm.post(`/collections/${r.res.body.id}/void`, { reason: 'again again' })).status).toBe(409);
  });

  it('record-only mode defers posting; requeue after it is switched off', async () => {
    await setSystem('erp.recordOnly', true);
    const fs = await as(t, '01700000003');
    const r = await post(fs, body({ amountPoisha: 3000 }));
    await dispatchOutbox();
    expect((await fs.get(`/collections/${r.res.body.id}`)).body.status).toBe('received');
    await setSystem('erp.recordOnly', false);
    t.clock.advance(11 * 60_000);
    const { requeueStuck } = await import('../../src/modules/collections/service.js');
    expect(await requeueStuck()).toBeGreaterThanOrEqual(1);
    await dispatchOutbox();
    expect((await (await as(t, '01700000003')).get(`/collections/${r.res.body.id}`)).body.status).toBe('posted');
  });

  it('1.35.0: a collection not deposited yet is never sent, not even when ERP posting is switched on again', async () => {
    const fs = await as(t, '01700000003');
    const calls = t.erp.postCalls;
    const held = await fs.post('/collections', body({ amountPoisha: 2500 }), { 'idempotency-key': randomUUID() });
    expect(held.status).toBe(201);
    expect(held.body.depositId).toBeNull();
    await dispatchOutbox();
    t.clock.advance(11 * 60_000);
    const { requeueStuck } = await import('../../src/modules/collections/service.js');
    await requeueStuck();
    await dispatchOutbox();
    expect(t.erp.postCalls).toBe(calls);
    expect((await fs.get(`/collections/${held.body.id}`)).body.status).toBe('received');
    // handed in while the ERP is read-only: it waits, then goes by itself once posting is on
    await setSystem('erp.recordOnly', true);
    const dep = await handIn(fs);
    await dispatchOutbox();
    expect((await fs.get(`/collections/${held.body.id}`)).body).toMatchObject({ status: 'received', depositId: dep.body.id });
    await setSystem('erp.recordOnly', false);
    t.clock.advance(11 * 60_000);
    expect(await requeueStuck()).toBe(1);
    await dispatchOutbox();
    expect((await (await as(t, '01700000003')).get(`/collections/${held.body.id}`)).body.status).toBe('posted');
    expect(t.erp.postCalls).toBe(calls + 1);
  });

  it('a collection left in `posting` after a lost ERP answer is settled by the requeue job without posting twice', async () => {
    const fs = await as(t, '01700000003');
    const r = await post(fs, body({ amountPoisha: 2700 }));
    await dispatchOutbox();
    const posted = await fs.get(`/collections/${r.res.body.id}`);
    expect(posted.body.status).toBe('posted');
    // The ERP stored the payment, but applying its answer failed: the outbox item is done, the row still `posting`.
    const { CollectionModel } = await import('../../src/modules/collections/models/collection.model.js');
    await CollectionModel.updateOne({ _id: r.res.body.id }, { $set: { status: 'posting' }, $unset: { 'erp.paymentId': 1, 'erp.receiptNo': 1, 'erp.postedAt': 1 } });
    const { requeueStuck } = await import('../../src/modules/collections/service.js');
    // Too fresh: a post that is simply running is left alone.
    t.clock.advance(11 * 60_000);
    await CollectionModel.updateOne({ _id: r.res.body.id }, { $push: { statusHistory: { status: 'posting', at: t.clock.now(), by: 'system' } } });
    expect(await requeueStuck()).toBe(0);
    t.clock.advance(16 * 60_000);
    const calls = t.erp.postCalls;
    expect(await requeueStuck()).toBe(1);
    expect(await requeueStuck()).toBe(0); // a live job exists now
    await dispatchOutbox();
    const done = await (await as(t, '01700000003')).get(`/collections/${r.res.body.id}`);
    expect(done.body.status).toBe('posted');
    expect(done.body.erpReceiptNo).toBe(posted.body.erpReceiptNo);
    expect(t.erp.postCalls).toBe(calls); // found by its key, not posted again
  });

  it('a `posting` collection the ERP never received is posted once by the requeue job', async () => {
    await setSystem('erp.recordOnly', true);
    const fs = await as(t, '01700000003');
    const r = await post(fs, body({ amountPoisha: 2800 }));
    await dispatchOutbox();
    await setSystem('erp.recordOnly', false);
    const { CollectionModel } = await import('../../src/modules/collections/models/collection.model.js');
    await CollectionModel.updateOne({ _id: r.res.body.id }, { $set: { status: 'posting' } });
    t.clock.advance(16 * 60_000);
    const calls = t.erp.postCalls;
    const { requeueStuck } = await import('../../src/modules/collections/service.js');
    expect(await requeueStuck()).toBeGreaterThanOrEqual(1);
    await dispatchOutbox();
    expect((await (await as(t, '01700000003')).get(`/collections/${r.res.body.id}`)).body.status).toBe('posted');
    expect(t.erp.postCalls).toBe(calls + 1);
  });

  it('office reversal of a field payment is reflected after sync', async () => {
    const bm = await as(t, '01700000002');
    const list = await bm.get('/collections?status=posted');
    const target = list.body.items[0];
    const full = await bm.get(`/collections/${target.id}`);
    const cust = (await t.erp.getCustomer('100246'))!;
    const pay = cust.recentPayments.find((p) => p.receiptNo === full.body.erpReceiptNo)!;
    t.erp.reversePayment(pay.erpPaymentId);
    await deltaSync();
    expect((await bm.get(`/collections/${target.id}`)).body.erpReversed).toBe(true);
  });
});

describe('list & scope (FR-COL-010)', () => {
  it('field staff see the branch (with who collected); other branches see nothing; managers see totals by method', async () => {
    // ADR-046: a colleague of the same branch reads every collection, each with the collector's name.
    const fs2 = await as(t, '01700000004');
    const mineAndTheirs = (await fs2.get('/collections')).body.items as { id: string; collector: { id: string; name: string } }[];
    expect(mineAndTheirs.length).toBeGreaterThan(0);
    expect(mineAndTheirs.every((c) => c.collector.name !== '')).toBe(true);
    expect(mineAndTheirs.some((c) => c.collector.id === s.fs1.id)).toBe(true);
    expect(((await fs2.get(`/collections/${mineAndTheirs[0]!.id}`)).status)).toBe(200);
    const otherBranch = await as(t, '01700000005');
    expect((await otherBranch.get('/collections')).body.items).toHaveLength(0);
    const bm = await as(t, '01700000002');
    const r = await bm.get('/collections?from=2026-11-14&to=2026-11-30');
    expect(r.status).toBe(200);
    expectConforms('GET', '/collections', 200, r.body);
    expect(r.body.totals.cash).toBeGreaterThan(0);
    expect(r.body.totals.bkash).toBe(2000);
    const fsB = await as(t, '01700000005');
    expect((await fsB.get(`/collections/${r.body.items[0].id}`)).status).toBe(404);
  });

  it('customer detail shows pending field money; timeline shows field collections', async () => {
    const fs = await as(t, '01700000003');
    const d = await fs.get(`/customers/${ids['100246']}`);
    expect(Array.isArray(d.body.pendingCollections)).toBe(true);
    const tl = await fs.get(`/customers/${ids['100246']}/timeline`);
    expect(tl.body.items.some((i: { kind: string }) => i.kind === 'field_collection')).toBe(true);
  });

  it('receipt blocks never overlap', async () => {
    const fs = await as(t, '01700000003');
    const a = await fs.post('/receipts/blocks', { deviceId: 'dev-01700000003', businessDate: '2026-11-17', size: 100 });
    const b = await fs.post('/receipts/blocks', { deviceId: 'dev-other', businessDate: '2026-11-17', size: 100 });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ prefix: 'BRL01-FS014', from: 1, to: 100 });
    expect(b.body).toMatchObject({ from: 101, to: 200 });
  });

  it('audit chain is intact after money actions', async () => {
    expect((await verifyChain()).ok).toBe(true);
  });
});

describe('rules of the real ERP (1.13.0, ADR-033)', () => {
  it('a second collection on one installment invoice the same day becomes DUPLICATE_SAME_DAY', async () => {
    t.erp.allowSameDay = false; // OD-27 default
    try {
      const fs = await as(t, '01700000003');
      await dispatchOutbox();
      const a = await post(fs, body({ customerId: ids['100245'], amountPoisha: 10000 }));
      const b = await post(fs, body({ customerId: ids['100245'], amountPoisha: 20000 }));
      await dispatchOutbox();
      expect((await fs.get(`/collections/${a.res.body.id}`)).body.status).toBe('posted');
      const c = await fs.get(`/collections/${b.res.body.id}`);
      expect(c.body.status).toBe('conflict');
      expect(c.body.conflict).toMatchObject({ code: 'DUPLICATE_SAME_DAY', message: { bn: expect.stringContaining('ইনভয়েস'), en: expect.stringContaining('that day') } });
    } finally {
      t.erp.allowSameDay = true;
    }
  });

  it('1.35.0: a collector with no ERP employee is posted by name (ADR-049); linking is picked from the ERP list', async () => {
    const sa = await as(t, '01700000001');
    const emp = await sa.get('/system/erp-employees');
    expect(emp.status).toBe(200);
    expectConforms('GET', '/system/erp-employees', 200, emp.body);
    expect(emp.body.items.find((e: { erpEmployeeId: string }) => e.erpEmployeeId === '8')).toMatchObject({ code: 'EMP-00008', name: 'Sumon Mia', active: true });
    expect(emp.body.items[emp.body.items.length - 1].active).toBe(false); // inactive last
    expect((await (await as(t, '01700000002')).get('/system/erp-employees')).status).toBe(403);
    expect((await sa.patch(`/users/${s.fs2.id}`, { erpEmployeeId: null, reason: 'not linked yet' })).status).toBe(200);
    try {
      const fs2 = await as(t, '01700000004');
      await dispatchOutbox();
      const r = await post(fs2, body({ customerId: ids['100248'], erpPlanId: '55300', amountPoisha: 5000, receiptNo: 'BRL01-FS015-261115-0901' }));
      expect(r.res.status).toBe(201);
      await dispatchOutbox();
      const c = await fs2.get(`/collections/${r.res.body.id}`);
      // the ERP takes it with an empty referrer and the staff member's name as the reference
      expect(c.body.status).toBe('posted');
      expect(c.body.conflict).toBeNull();
    } finally {
      await sa.patch(`/users/${s.fs2.id}`, { erpEmployeeId: '8', reason: 'linked' });
    }
    t.erp.unavailable = true;
    expect((await sa.get('/system/erp-employees')).status).toBe(503);
    t.erp.unavailable = false;
  });
});

// Last: it adds collections in branch B, which the scope tests above expect to be empty.
describe('receipt prefix of a multi-branch collector', () => {
  it('owner report 2026-12-03: a super admin collecting from another branch uses their own block prefix', async () => {
    const sa = await as(t, '01700000001');
    // Blocks come from the collector's first branch (BRL01), the customer is in PTK01.
    const block = await sa.post('/receipts/blocks', { deviceId: 'sa-phone', businessDate: '2026-11-15', size: 10 });
    expect(block.body.prefix).toBe('BRL01-SA001');
    const own = await sa.post('/collections', body({ customerId: ids['200301'], receiptNo: `BRL01-SA001-261115-${String(block.body.from).padStart(4, '0')}` }), { 'idempotency-key': randomUUID() });
    expect(own.status).toBe(201);
    // The customer's branch prefix is still accepted (older phones), a stranger's is not.
    expect((await sa.post('/collections', body({ customerId: ids['200301'], receiptNo: 'PTK01-SA001-261115-0901' }), { 'idempotency-key': randomUUID() })).status).toBe(201);
    expect((await sa.post('/collections', body({ customerId: ids['200301'], receiptNo: 'PTK01-FS101-261115-0902' }), { 'idempotency-key': randomUUID() })).status).toBe(400);
    // The phone's offline series (no block left) is accepted, not refused.
    expect((await sa.post('/collections', body({ customerId: ids['200301'], receiptNo: 'BRL01-SA001-261115-OFF001' }), { 'idempotency-key': randomUUID() })).status).toBe(201);
  });
});
