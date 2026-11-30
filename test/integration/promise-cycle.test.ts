import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, client, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { CustomerModel } from '../../src/modules/customers/models/customer.model.js';
import { clearSettingsCache, getSetting, setSystem } from '../../src/modules/settings/index.js';
import { manifest as promisesManifest } from '../../src/modules/promises/manifest.js';
import { evaluateDue, recomputeAllCycles } from '../../src/modules/promises/service.js';
import { db } from '../../src/core/db/index.js';

/**
 * Contract 1.54.0 (FR-PRM-007, ADR-072, owner request 2026-11-30): the customer's promise cycle from the latest
 * promise, the broken list (`filter=promise_broken`) with map / search / dashboard, payments taking customers off it,
 * carry-over across months, promise history and the grace-0 / backfill migrations.
 */
let t: TestApp;
let s: Seeded;
const ids: Record<string, string> = {};
const HOUR = 3_600_000;
type Cycle = { state: string; resolvedBy: string | null; brokenDate: string | null; daysSinceBroken: number | null; breakCount: number; paidAfterLatestPromise: boolean; latest: Record<string, unknown> | null; month: Record<string, unknown> };
type Change = { entity: string; id: string; data?: { promiseCycle?: Cycle } };

const promise = (customer: string, promisedDate: string, over: Record<string, unknown> = {}) => ({ clientId: randomUUID(), customerId: ids[customer], promisedDate, promisedAmountPoisha: 100_000, ...over });
const cycleOf = async (phone: string, customer: string): Promise<Cycle> => {
  const r = await (await as(t, phone)).get(`/customers/${ids[customer]}`);
  expect(r.status).toBe(200);
  return r.body.promiseCycle as Cycle;
};
/** What an ERP read does when the customer's payments changed (customers.upsertFromErp). */
const erpPayments = async (customer: string, payments: Record<string, unknown>[], set: Record<string, unknown> = {}) => {
  await CustomerModel.updateOne({ _id: ids[customer] }, { $set: { recentPayments: payments, ...set } });
  await t.ctx.bus.emit('customer.payments_synced', { customerId: ids[customer], payments });
};
const brokenList = async (phone: string, q = '') => {
  const r = await (await as(t, phone)).get(`/customers?filter=promise_broken${q}`);
  expect(r.status).toBe(200);
  expectConforms('GET', '/customers', 200, r.body);
  return r.body.items as { id: string; promiseCycle: Cycle }[];
};
const cursorOf = async (phone: string) => (await (await as(t, phone)).get('/sync/bootstrap?limit=200')).body.pullCursor as string;
async function pull(phone: string, cursor: string) {
  const c = await as(t, phone);
  const out: Change[] = [];
  let cur = cursor;
  for (;;) {
    const r = await c.get(`/sync/pull?cursor=${cur}&limit=200`);
    expect(r.status).toBe(200);
    expectConforms('GET', '/sync/pull', 200, r.body);
    out.push(...r.body.changes);
    cur = r.body.nextCursor;
    if (!r.body.hasMore) break;
  }
  return out.filter((x) => x.entity === 'customer');
}

beforeAll(async () => {
  t = await createTestApp(); // Sunday 2026-11-15 10:00 Dhaka
  s = await seedBasics(t);
  await deltaSync();
  for (const e of ['100245', '100246', '100247', '200301']) ids[e] = (await getByErpId(e))!.id;
  await applyAssignments([
    { customerId: ids['100245']!, assigneeId: s.fs1.id },
    { customerId: ids['100246']!, assigneeId: s.fs1.id },
    { customerId: ids['100247']!, assigneeId: s.fs2.id },
    { customerId: ids['200301']!, assigneeId: s.fsB.id },
  ]);
  // Start from customers with no payment of their own, so every payment below is one the test made.
  await CustomerModel.updateMany({ _id: { $in: Object.values(ids) } }, { $set: { recentPayments: [] } });
});
afterAll(async () => t.close());

describe('promise cycle (FR-PRM-007)', () => {
  it('no promise → none; a promise opens the cycle, with who made it and this month\'s counters', async () => {
    expect((await cycleOf('01700000003', '100245')).state).toBe('none');
    const fs1 = await as(t, '01700000003');
    const a = await fs1.post('/promises', promise('100245', '2026-11-15'));
    expect(a.status).toBe(201);
    expect(a.body.createdDate).toBe('2026-11-15');
    expectConforms('POST', '/promises', 201, a.body);
    expect((await fs1.post('/promises', promise('100246', '2026-11-16'))).status).toBe(201);
    expect((await (await as(t, '01700000002')).post('/promises', promise('100247', '2026-11-16', { promisedAmountPoisha: 50_000 }))).status).toBe(201);

    const d = await fs1.get(`/customers/${ids['100245']}`);
    expectConforms('GET', '/customers/{id}', 200, d.body);
    expect(d.body.promiseCycle).toMatchObject({
      state: 'open',
      resolvedBy: null,
      brokenDate: null,
      daysSinceBroken: null,
      breakCount: 0,
      paidAfterLatestPromise: false,
      latest: { id: a.body.id, status: 'open', createdDate: '2026-11-15', promisedDate: '2026-11-15', promisedAmountPoisha: 100_000, paidTowardsPoisha: 0, createdBy: s.fs1.id, createdByName: 'Rakib Hasan' },
      month: { month: '2026-11', made: 1, kept: 0, partial: 0, broken: 0 },
    });
    expect(await brokenList('01700000002')).toEqual([]);
  });

  it('grace 0: judged at 00:30 the next day; partial when part was paid; the broken list comes newest break first', async () => {
    // 16th: 40,000 of 100,000 reaches the ERP for 100246 — counted towards its promise, still open.
    t.clock.advance(14.5 * HOUR); // Mon 16th 00:30
    expect(await evaluateDue()).toBe(1); // 100245 (promised 15th)
    await erpPayments('100246', [{ erpPaymentId: 'p-1', date: '2026-11-16', amountPoisha: 40_000, reversed: false, source: 'office' }]);
    const open = await cycleOf('01700000003', '100246');
    expect(open).toMatchObject({ state: 'open', paidAfterLatestPromise: true });
    expect(open.latest).toMatchObject({ paidTowardsPoisha: 40_000 });

    t.clock.advance(24 * HOUR); // Tue 17th 00:30
    expect(await evaluateDue()).toBe(2); // 100246 partially kept, 100247 broken

    const bm = await brokenList('01700000002');
    expect(bm.map((r) => r.id).sort()).toEqual([ids['100245'], ids['100246'], ids['100247']].sort());
    expect(bm[bm.length - 1]!.id).toBe(ids['100245']); // the oldest break is last
    const dates = bm.map((r) => r.promiseCycle.brokenDate!);
    expect([...dates].sort().reverse()).toEqual(dates);
    const byId = new Map(bm.map((r) => [r.id, r.promiseCycle]));
    expect(byId.get(ids['100245']!)).toMatchObject({ state: 'broken', brokenDate: '2026-11-15', daysSinceBroken: 2, breakCount: 1 });
    expect(byId.get(ids['100246']!)).toMatchObject({ state: 'partial', brokenDate: '2026-11-16', daysSinceBroken: 1, latest: { status: 'partially_kept', paidTowardsPoisha: 40_000 } });
    expect(byId.get(ids['100246']!)!.month).toEqual({ month: '2026-11', made: 1, kept: 0, partial: 1, broken: 0 });
    expect(byId.get(ids['100247']!)).toMatchObject({ state: 'broken', brokenDate: '2026-11-16' });

    // ORs with the other status filters; an explicit sort wins.
    expect((await (await as(t, '01700000002')).get('/customers?filter=promise_broken&sort=name')).status).toBe(200);
    // Other branch: none of them (scope).
    expect(await brokenList('01700000005')).toEqual([]);
  });

  it('map pins, search hits and the dashboard number agree with the list', async () => {
    const bm = await as(t, '01700000002');
    const m = await bm.get('/customers/map?bbox=-180,-85,180,85&zoom=15&filter=promise_broken');
    expect(m.status).toBe(200);
    expectConforms('GET', '/customers/map', 200, m.body);
    const pins = m.body.pins as { id: string; promiseState: string }[];
    expect(pins.length).toBeGreaterThan(0);
    for (const pin of pins) expect(['broken', 'partial']).toContain(pin.promiseState);
    const all = await bm.get('/customers/map?bbox=-180,-85,180,85&zoom=15');
    for (const pin of all.body.pins as { id: string; promiseState: string }[]) expect(pin.promiseState).toBeDefined();

    const code = (await bm.get(`/customers/${ids['100245']}`)).body.code as string;
    const hit = (await bm.get(`/search?q=${encodeURIComponent(code)}`)).body.find((h: { id: string }) => h.id === ids['100245']);
    expect(hit).toMatchObject({ type: 'customer', promiseState: 'broken' });

    const dash = await bm.get('/dashboard/overview');
    expect(dash.status).toBe(200);
    expectConforms('GET', '/dashboard/overview', 200, dash.body);
    expect(dash.body.promiseStats.customersPromiseBroken).toEqual({ count: 3, link: { path: '/customers', query: expect.objectContaining({ filter: 'promise_broken' }) } });
    const other = await (await as(t, '01700000001')).get(`/dashboard/overview?branchId=${s.branchB}`);
    expect(other.body.promiseStats.customersPromiseBroken).toMatchObject({ count: 0, link: { query: { branchId: s.branchB, filter: 'promise_broken' } } });
  });

  it('returned-invoice and removed payments are ignored; a field collection or ERP payment after the break resolves; phones get it', async () => {
    const cursor = await cursorOf('01700000004'); // another phone of the branch holds these customers
    // A payment to a returned invoice and a removed payment after the break: still broken (FR-CUS-024).
    await erpPayments(
      '100245',
      [
        { erpPaymentId: 'r-1', date: '2026-11-17', amountPoisha: 100_000, reversed: false, source: 'office', erpPlanId: 'RET-1' },
        { erpPaymentId: 'x-1', date: '2026-11-17', amountPoisha: 100_000, reversed: true, source: 'office' },
      ],
      { returnedPlans: [{ erpPlanId: 'RET-1', invoiceNo: 'S-RET1', status: 'closed', schedule: [] }] },
    );
    expect((await cycleOf('01700000003', '100245')).state).toBe('broken');

    // A field collection not in the ERP yet: off the list at once.
    const fs1 = await as(t, '01700000003');
    const now = t.clock.now().toISOString();
    const col = await fs1.post(
      '/collections',
      { clientId: randomUUID(), customerId: ids['100245'], amountPoisha: 20_000, method: 'cash', receiptNo: 'BRL01-FS014-261117-0001', recordedAt: now, deviceTime: now, geo: { lat: 22.7053, lng: 90.3651, accuracyM: 12 } },
      { 'idempotency-key': randomUUID() },
    );
    expect(col.status).toBe(201);
    expect(await cycleOf('01700000003', '100245')).toMatchObject({ state: 'resolved', resolvedBy: 'paid', brokenDate: null, daysSinceBroken: null, breakCount: 1 });

    // Partial: the rest (60,000) arrives through the ERP.
    await erpPayments('100246', [
      { erpPaymentId: 'p-1', date: '2026-11-16', amountPoisha: 40_000, reversed: false, source: 'office' },
      { erpPaymentId: 'p-2', date: '2026-11-17', amountPoisha: 60_000, reversed: false, source: 'office' },
    ]);
    expect(await cycleOf('01700000003', '100246')).toMatchObject({ state: 'resolved', resolvedBy: 'paid' });

    expect((await brokenList('01700000002')).map((r) => r.id)).toEqual([ids['100247']]);
    const changes = await pull('01700000004', cursor);
    const last = (id: string) => changes.filter((c) => c.id === id).pop();
    expect(last(ids['100245']!)?.data?.promiseCycle?.state).toBe('resolved');
    expect(last(ids['100246']!)?.data?.promiseCycle?.state).toBe('resolved');
  });

  it('a new promise reopens; breaking it again puts the customer back; carried over into the next month', async () => {
    const bm = await as(t, '01700000002');
    const again = await bm.post('/promises', promise('100247', '2026-11-30', { promisedAmountPoisha: 50_000 }));
    expect(again.status).toBe(201);
    expect((await cycleOf('01700000002', '100247')).state).toBe('open');
    expect(await brokenList('01700000002')).toEqual([]);

    // Dhaka midnight Nov 30 → Dec 1 is 18:00 UTC on Nov 30: at 23:59 Dhaka it is not judged, at 00:30 it is.
    t.clock.set('2026-11-30T17:59:00Z');
    expect(await evaluateDue()).toBe(0);
    t.clock.set('2026-11-30T18:30:00Z'); // Tue Dec 1 00:30 Dhaka
    expect(await evaluateDue()).toBe(1);
    const c = await cycleOf('01700000002', '100247');
    expect(c).toMatchObject({ state: 'broken', brokenDate: '2026-11-30', daysSinceBroken: 1, breakCount: 2 });
    expect(c.month).toEqual({ month: '2026-12', made: 0, kept: 0, partial: 0, broken: 0 });

    t.clock.advance(5 * 24 * HOUR); // Dec 6: still on the list, nothing paid, no new promise
    const list = await brokenList('01700000002');
    expect(list.map((r) => r.id)).toEqual([ids['100247']]);
    expect(list[0]!.promiseCycle.daysSinceBroken).toBe(6);
  });

  it('cancelling the new promise brings back the state of the one before it', async () => {
    const fs1 = await as(t, '01700000003');
    const p = await fs1.post('/promises', promise('100245', '2026-12-10'));
    expect((await cycleOf('01700000003', '100245')).state).toBe('open');
    expect((await fs1.post(`/promises/${p.body.id}/cancel`, { reason: 'Customer changed the date' })).status).toBe(200);
    expect(await cycleOf('01700000003', '100245')).toMatchObject({ state: 'resolved', resolvedBy: 'paid' });
  });
});

describe('promise history (GET /promises?customerId=)', () => {
  it('every promise of the customer, newest first, paged, with what a history page needs', async () => {
    const bm = await as(t, '01700000002');
    const first = await bm.get(`/promises?customerId=${ids['100247']}&limit=1`);
    expect(first.status).toBe(200);
    expectConforms('GET', '/promises', 200, first.body);
    expect(first.body.items).toHaveLength(1);
    expect(first.body.items[0]).toMatchObject({ promisedDate: '2026-11-30', status: 'broken', createdDate: '2026-11-17', createdByName: 'Manager A', promisedAmountPoisha: 50_000, paidTowardsPoisha: 0, attempt: 1, followUpOf: null });
    expect(first.body.items[0].closedAt).toBe('2026-11-30T18:30:00.000Z');
    expect(first.body.nextCursor).toBeTruthy();
    const second = await bm.get(`/promises?customerId=${ids['100247']}&limit=1&cursor=${first.body.nextCursor}`);
    expect(second.body.items[0]).toMatchObject({ promisedDate: '2026-11-16', status: 'broken', createdDate: '2026-11-15' });
    expect(second.body.nextCursor).toBeNull();

    // Field staff of the branch read the whole history too (ADR-046); cancelled promises are part of it, with the note.
    const fs1 = await as(t, '01700000003');
    const h = (await fs1.get(`/promises?customerId=${ids['100245']}`)).body.items as { status: string }[];
    expect(h.map((p) => p.status)).toEqual(['cancelled', 'broken']);
  });

  it('400 bad query, 401 without a token, 404 out of scope or unknown, 403 without promise.view', async () => {
    const bm = await as(t, '01700000002');
    expect((await bm.get(`/promises?customerId=${ids['100247']}&limit=0`)).status).toBe(400);
    expect((await bm.get('/customers?filter=promise_broken&sort=-promiseBroken')).status).toBe(400);
    expect((await client(t.app).get(`/promises?customerId=${ids['100247']}`)).status).toBe(401);
    expect((await client(t.app).get('/customers?filter=promise_broken')).status).toBe(401);
    const other = await (await as(t, '01700000005')).get(`/promises?customerId=${ids['100245']}`);
    expect(other.status).toBe(404);
    expect(other.body.code).toBe('NOT_FOUND');
    expect((await bm.get(`/promises?customerId=${'f'.repeat(24)}`)).status).toBe(404);
    expect((await bm.get(`/customers/${ids['200301']}`)).status).toBe(404);

    const sa = await as(t, '01700000001');
    expect((await sa.put(`/rbac/overrides/branch/${s.branchA}`, { role: 'viewer', changes: [{ key: 'promise.view', effect: 'deny' }], reason: 'Test: no promise reading' })).status).toBe(200);
    const vw = await as(t, '01700000006');
    const denied = await vw.get(`/promises?customerId=${ids['100245']}`);
    expect(denied.status).toBe(403);
    expect(denied.body.details.permission).toBe('promise.view');
  });
});

describe('migrations (1.54.0)', () => {
  const up = async (id: string) => {
    const m = (promisesManifest.migrations ?? []).find((x) => x.id === id);
    expect(m).toBeDefined();
    await m!.up(db());
  };

  it('grace days: a stored 1 nobody edited becomes 0; a value an admin saved is kept; idempotent', async () => {
    await setSystem('promises.graceDays', 1);
    await up('20261130-0002-grace-days-zero');
    clearSettingsCache();
    expect(await getSetting<number>('promises.graceDays')).toBe(0);
    await up('20261130-0002-grace-days-zero');
    expect(await getSetting<number>('promises.graceDays')).toBe(0);

    const sa = await as(t, '01700000001');
    expect((await sa.patch('/settings', { changes: { 'promises.graceDays': 1 }, reason: 'Owner keeps one day' })).status).toBe(200);
    await up('20261130-0002-grace-days-zero');
    clearSettingsCache();
    expect(await getSetting<number>('promises.graceDays')).toBe(1);
  });

  it('backfill: customers with promises get their cycle again and go to phones; a second run changes nothing', async () => {
    const cursor = await cursorOf('01700000004');
    await CustomerModel.updateMany({}, { $set: { 'fos.promiseCycle': null } });
    expect(await recomputeAllCycles()).toBe(3);
    expect((await cycleOf('01700000002', '100247')).state).toBe('broken');
    expect((await pull('01700000004', cursor)).map((c) => c.id).sort()).toEqual([ids['100245'], ids['100246'], ids['100247']].sort());
    expect(await recomputeAllCycles()).toBe(0);
  });
});
