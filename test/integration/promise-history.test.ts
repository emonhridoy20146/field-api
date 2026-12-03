import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { CustomerModel } from '../../src/modules/customers/models/customer.model.js';
import { PromiseModel } from '../../src/modules/promises/models/promise.model.js';
import { evaluateDue } from '../../src/modules/promises/service.js';

/**
 * Contract 1.64.0 (FR-PRM-009, FR-PRM-001; owner complaint 2026-12-03): when staff A promised and later B (staff or
 * office) promises for the same customer, B is "promised by"; the customer's promise history names who made each
 * promise, who collected and the ERP employee on each payment.
 */
let t: TestApp;
let s: Seeded;
const ids: Record<string, string> = {};
const HOUR = 3_600_000;
const BM = '01700000002';
const FS1 = '01700000003';
const promise = (customer: string, promisedDate: string, over: Record<string, unknown> = {}) => ({ clientId: randomUUID(), customerId: ids[customer], promisedDate, promisedAmountPoisha: 100_000, ...over });
const detail = async (phone: string, customer: string) => {
  const r = await (await as(t, phone)).get(`/customers/${ids[customer]}`);
  expect(r.status).toBe(200);
  expectConforms('GET', '/customers/{id}', 200, r.body);
  return r.body;
};
const setPlanStatus = async (customer: string, status: string) => {
  const c = (await CustomerModel.findById(ids[customer]).lean()) as { plans: { status: string }[] };
  await CustomerModel.updateOne({ _id: ids[customer] }, { $set: { plans: c.plans.map((p) => ({ ...p, status })) } });
};

beforeAll(async () => {
  t = await createTestApp(); // Sunday 2026-11-15 10:00 Dhaka
  s = await seedBasics(t);
  await deltaSync();
  for (const e of ['100245', '100246', '200301']) ids[e] = (await getByErpId(e))!.id;
  await applyAssignments([
    { customerId: ids['100245']!, assigneeId: s.fs1.id },
    { customerId: ids['100246']!, assigneeId: s.fs1.id },
    { customerId: ids['200301']!, assigneeId: s.fsB.id },
  ]);
  await CustomerModel.updateMany({ _id: { $in: Object.values(ids) } }, { $set: { recentPayments: [] } });
});
afterAll(async () => t.close());

describe('who promised (FR-PRM-009, root cause of the 2026-12-03 complaint)', () => {
  it('A promises on the invoice; after it is defaulted B promises without one: B supersedes A and is "promised by"', async () => {
    const fs1 = await as(t, FS1);
    const a = await fs1.post('/promises', promise('100245', '2026-11-20'));
    expect(a.status).toBe(201);
    expect(a.body.erpPlanId).toBeTruthy(); // the one active invoice
    expect(a.body.maker).toEqual({ id: s.fs1.id, name: 'Rakib Hasan', branchCode: 'BRL01' });

    // The invoice is defaulted in the ERP: no active invoice, so the next promise has none.
    await setPlanStatus('100245', 'defaulted');
    t.clock.advance(HOUR);
    const b = await (await as(t, BM)).post('/promises', promise('100245', '2026-11-25', { promisedAmountPoisha: 70_000 }));
    expect(b.status).toBe(201);
    expect(b.body.erpPlanId).toBeUndefined();

    // Before 1.64.0 A stayed open (exact invoice match only) and `openPromise` (earliest date) kept naming A.
    expect((await PromiseModel.findById(a.body.id).lean())!.status).toBe('superseded');
    const d = await detail(FS1, '100245');
    expect(d.openPromise).toMatchObject({ id: b.body.id, createdByName: 'Manager A' });
    expect(d.promiseCycle.latest).toMatchObject({
      id: b.body.id,
      createdBy: s.bm.id,
      createdByName: 'Manager A',
      maker: { id: s.bm.id, name: 'Manager A', branchCode: 'BRL01' },
      owner: { id: s.fs1.id, name: 'Rakib Hasan', branchCode: 'BRL01' },
    });
    expect(d.activity.promisedBy[0]).toMatchObject({ userId: s.bm.id, name: 'Manager A' });
    await setPlanStatus('100245', 'active');
  });

  it('a promise on the invoice also supersedes an open one without an invoice', async () => {
    t.clock.advance(HOUR);
    const c = await (await as(t, FS1)).post('/promises', promise('100245', '2026-11-26', { promisedAmountPoisha: 60_000 }));
    expect(c.status).toBe(201);
    expect(c.body.erpPlanId).toBeTruthy();
    const open = await PromiseModel.find({ customerId: ids['100245'], status: 'open' }).lean();
    expect(open.map((p) => p._id.toHexString())).toEqual([c.body.id]);
    expect((await detail(BM, '100245')).promiseCycle.latest.maker).toEqual({ id: s.fs1.id, name: 'Rakib Hasan', branchCode: 'BRL01' });
  });

  it('promise lists carry maker with branch code', async () => {
    const r = await (await as(t, BM)).get(`/promises?customerId=${ids['100245']}`);
    expect(r.status).toBe(200);
    expectConforms('GET', '/promises', 200, r.body);
    expect(r.body.items.map((p: { maker: { name: string } }) => p.maker.name)).toEqual(['Rakib Hasan', 'Manager A', 'Rakib Hasan']);
  });
});

describe('GET /customers/{id}/promise-history (FR-PRM-009)', () => {
  it('every promise with who made it, who collected and the ERP employee on the payment; months', async () => {
    const fs1 = await as(t, FS1);
    // Rakib collects 20,000 in the field (still waiting for the ERP).
    const now = t.clock.now().toISOString();
    const key = randomUUID();
    const col = await fs1.post(
      '/collections',
      { clientId: randomUUID(), customerId: ids['100245'], amountPoisha: 20_000, method: 'cash', receiptNo: 'BRL01-FS014-261115-0001', recordedAt: now, deviceTime: now, geo: { lat: 22.7053, lng: 90.3651, accuracyM: 12 } },
      { 'idempotency-key': key },
    );
    expect(col.status).toBe(201);
    const plan = col.body.erpPlanId as string;
    // The ERP has that payment (field, referrer employee 7 = Rakib) and an office payment by employee 10 (Manager A).
    await CustomerModel.updateOne(
      { _id: ids['100245'] },
      {
        $set: {
          recentPayments: [
            { erpPaymentId: 'e-1', date: '2026-11-15', amountPoisha: 20_000, reversed: false, source: 'field', erpPlanId: plan, idempotencyKey: key, receiptNo: 'R-1', collectorEmployeeId: '7', collectorName: 'Rakib Hasan', referrerName: 'Rakib Hasan' },
            { erpPaymentId: 'e-2', date: '2026-11-15', amountPoisha: 30_000, reversed: false, source: 'office', erpPlanId: plan, receiptNo: 'R-2', collectorEmployeeId: '10', collectorName: 'Manager A', referrerName: 'Manager A' },
            { erpPaymentId: 'e-3', date: '2026-11-15', amountPoisha: 5_000, reversed: false, source: 'office', erpPlanId: plan, receiptNo: 'R-3' },
            { erpPaymentId: 'x-1', date: '2026-11-15', amountPoisha: 99_000, reversed: true, source: 'office', erpPlanId: plan },
          ],
        },
      },
    );

    const r = await (await as(t, BM)).get(`/customers/${ids['100245']}/promise-history?limit=2`);
    expect(r.status).toBe(200);
    expectConforms('GET', '/customers/{id}/promise-history', 200, r.body);
    expect(r.body.items).toHaveLength(2);
    expect(r.body.nextCursor).toBeTruthy();
    const [newest, second] = r.body.items;
    expect(newest).toMatchObject({ status: 'open', maker: { name: 'Rakib Hasan', branchCode: 'BRL01' }, owner: { id: s.fs1.id, branchCode: 'BRL01' } });
    expect(second).toMatchObject({ status: 'superseded', maker: { id: s.bm.id, name: 'Manager A', branchCode: 'BRL01' } });
    expect(newest.outcome.collections).toEqual([
      { id: col.body.id, amountPoisha: 20_000, at: now, date: '2026-11-15', status: col.body.status, inErp: false, collector: { id: s.fs1.id, name: 'Rakib Hasan', branchCode: 'BRL01' } },
    ]);
    const pays = new Map(newest.outcome.erpPayments.map((p: { id: string }) => [p.id, p]));
    expect([...pays.keys()].sort()).toEqual(['e-1', 'e-2', 'e-3']); // the removed one is left out
    expect(pays.get('e-1')).toMatchObject({ source: 'field', fieldCollectionId: col.body.id, collector: { id: s.fs1.id, name: 'Rakib Hasan' }, registeredBy: { name: 'Rakib Hasan', employeeCode: 'FS014', erpEmployeeId: '7', userId: s.fs1.id, branchCode: 'BRL01' } });
    expect(pays.get('e-2')).toMatchObject({ source: 'office', fieldCollectionId: null, collector: null, registeredBy: { name: 'Manager A', employeeCode: 'BM001', erpEmployeeId: '10' } });
    expect(pays.get('e-3')).toMatchObject({ registeredBy: null });
    expect(r.body.months).toEqual([{ month: '2026-11', made: 3, kept: 0, partial: 0, broken: 0 }]);
    expect(r.body.erpFetchedAt).toEqual(expect.any(String));

    const next = await (await as(t, BM)).get(`/customers/${ids['100245']}/promise-history?limit=2&cursor=${encodeURIComponent(r.body.nextCursor)}`);
    expect(next.status).toBe(200);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.nextCursor).toBeNull();
    // A was closed (superseded) on the 15th: its window is that day only.
    expect(next.body.items[0]).toMatchObject({ maker: { id: s.fs1.id }, status: 'superseded' });
  });

  it('filters by who made it and by promised date narrow the items, not the months', async () => {
    const bm = await as(t, BM);
    const by = await bm.get(`/customers/${ids['100245']}/promise-history?createdBy=${s.bm.id}`);
    expect(by.status).toBe(200);
    expectConforms('GET', '/customers/{id}/promise-history', 200, by.body);
    expect(by.body.items.map((p: { maker: { id: string } }) => p.maker.id)).toEqual([s.bm.id]);
    expect(by.body.months).toEqual([{ month: '2026-11', made: 3, kept: 0, partial: 0, broken: 0 }]);
    const range = await bm.get(`/customers/${ids['100245']}/promise-history?from=2026-11-21&to=2026-11-25`);
    expect(range.body.items.map((p: { promisedDate: string }) => p.promisedDate)).toEqual(['2026-11-25']);
    expect((await bm.get(`/customers/${ids['100245']}/promise-history?from=nope`)).status).toBe(400);
  });

  it('a judged promise keeps its window to the day it was closed and counts in its month', async () => {
    const fs1 = await as(t, FS1);
    expect((await fs1.post('/promises', promise('100246', '2026-11-16'))).status).toBe(201);
    t.clock.advance(2 * 24 * HOUR); // 17th
    expect(await evaluateDue()).toBeGreaterThanOrEqual(1);
    const r = await (await as(t, FS1)).get(`/customers/${ids['100246']}/promise-history`); // a fresh token after 2 days
    expect(r.status).toBe(200);
    expectConforms('GET', '/customers/{id}/promise-history', 200, r.body);
    expect(r.body.items[0]).toMatchObject({ status: 'broken', outcome: { collections: [], erpPayments: [] } });
    expect(r.body.months).toEqual([{ month: '2026-11', made: 1, kept: 0, partial: 0, broken: 1 }]);
  });

  it('400 bad query, 401 without a token, 404 out of scope or unknown', async () => {
    const bm = await as(t, BM);
    expect((await bm.get(`/customers/${ids['100245']}/promise-history?limit=0`)).status).toBe(400);
    expect((await t.app.inject({ method: 'GET', url: `/api/v1/customers/${ids['100245']}/promise-history` })).statusCode).toBe(401);
    expect((await bm.get(`/customers/${ids['200301']}/promise-history`)).status).toBe(404); // other branch
    expect((await bm.get('/customers/nope/promise-history')).status).toBe(404);
    expect((await (await as(t, '01700000005')).get(`/customers/${ids['100245']}/promise-history`)).status).toBe(404);
  });
});
