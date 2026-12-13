import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, client, createTestApp, handIn, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { dispatchOutbox } from '../../src/core/events/outbox.js';

// D3 (1.90.0, FR-REP-013): GET /reports/money-day.
let t: TestApp;
let s: Seeded;
let cust = '';
const geo = { lat: 22.7106, lng: 90.3703, accuracyM: 9 };
const BM = '01700000002';
const FS1 = '01700000003';
const collect = (c: Awaited<ReturnType<typeof as>>, n: number, amountPoisha: number, method: string, extra: Record<string, unknown> = {}) =>
  c.post('/collections', { clientId: randomUUID(), customerId: cust, amountPoisha, method, recordedAt: `2026-11-15T03:3${n}:00Z`, receiptNo: `BRL01-FS014-261115-000${n}`, geo, ...extra }, { 'idempotency-key': randomUUID() });

beforeAll(async () => {
  t = await createTestApp(); // Sunday 2026-11-15 10:00 Dhaka
  t.erp.allowSameDay = true;
  s = await seedBasics(t);
  await deltaSync();
  cust = (await getByErpId('100246'))!.id;
  await applyAssignments([{ customerId: cust, assigneeId: s.fs1.id }]);
  const fs = await as(t, FS1);
  expect((await collect(fs, 1, 150000, 'cash')).status).toBe(201);
  expect((await collect(fs, 2, 50000, 'bkash', { transactionRef: 'BKX1234567' })).status).toBe(201);
  await handIn(fs);
  await dispatchOutbox(); // both posted
  expect((await collect(fs, 3, 20000, 'cash')).status).toBe(201); // in hand, not sent
  const w = await collect(fs, 4, 7000, 'cash');
  expect((await fs.post(`/collections/${w.body.id}/withdraw`, { reason: 'wrong customer' })).status).toBe(200);
});
afterAll(async () => t.close());

describe('GET /reports/money-day (D3)', () => {
  it('401, 403, 400 bad or future date, 404 branch out of scope', async () => {
    expect((await client(t.app).get('/reports/money-day?date=2026-11-15')).status).toBe(401);
    expect((await (await as(t, FS1)).get('/reports/money-day?date=2026-11-15')).status).toBe(403);
    const bm = await as(t, BM);
    expect((await bm.get('/reports/money-day')).status).toBe(400);
    expect((await bm.get('/reports/money-day?date=2026-11-16')).status).toBe(400);
    const out = await bm.get(`/reports/money-day?date=2026-11-15&branchId=${s.branchB}`);
    expect(out.status).toBe(404);
    expectConforms('GET', '/reports/money-day', 404, out.body);
  });

  it('shows where each counted taka is, per branch and collector, with the ERP figures beside it', async () => {
    const bm = await as(t, BM);
    const r = await bm.get('/reports/money-day?date=2026-11-15');
    expect(r.status).toBe(200);
    expectConforms('GET', '/reports/money-day', 200, r.body);
    expect(r.body.branches).toHaveLength(1);
    const b = r.body.branches[0];
    expect(b.branch.id).toBe(s.branchA);
    expect(b).toMatchObject({
      collected: { cashPoisha: 170000, nonCashPoisha: 50000, count: 3 },
      notCounted: { poisha: 7000, count: 1 },
      handedIn: { poisha: 200000, count: 2 },
      notHandedIn: { poisha: 20000, count: 1 },
      erp: { posted: { poisha: 200000, count: 2 }, waiting: { poisha: 20000, count: 1 }, problem: { poisha: 0, count: 0 } },
    });
    // the ERP side is the same comparison as /reports/reconciliation, labelled separately
    const rec = (await bm.get('/reports/reconciliation?date=2026-11-15')).body;
    expect(b.erpReported).toEqual({ poisha: rec.totals.erpPoisha, count: rec.totals.erpCount, erpFetchedAt: rec.erpFetchedAt });
    expect(b.balanced).toBe(rec.balanced);
    expect(b.mismatchCount).toBe(rec.mismatches.length);
    expect(b.collectors).toHaveLength(1);
    expect(b.collectors[0]).toMatchObject({ collectorId: s.fs1.id, name: expect.any(String), collected: b.collected, handedIn: b.handedIn });
    expect(r.body.totals.collected).toEqual(b.collected);

    // a quiet day: the branch asked for is listed with zeros
    const quiet = await bm.get(`/reports/money-day?date=2026-11-14&branchId=${s.branchA}`);
    expectConforms('GET', '/reports/money-day', 200, quiet.body);
    expect(quiet.body.branches[0]).toMatchObject({ collected: { count: 0 }, erpReported: { poisha: 0, erpFetchedAt: null }, balanced: true, collectors: [] });
  });

  it('a super admin sees every branch with activity; an ETag answers 304', async () => {
    const sa = await as(t, '01700000001');
    const r = await sa.get('/reports/money-day?date=2026-11-15');
    expect(r.body.branches.map((b: { branch: { id: string } }) => b.branch.id)).toEqual([s.branchA]);
    const again = await sa.get('/reports/money-day?date=2026-11-15', { 'if-none-match': String(r.headers.etag) });
    expect(again.status).toBe(304);
  });
});
