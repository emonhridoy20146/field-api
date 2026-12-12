import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, handIn, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { getByErpId } from '../../src/modules/customers/index.js';
import { dispatchOutbox } from '../../src/core/events/outbox.js';

// Owner report 2026-12-12: a payment removed in the ERP (or voided by the office) still counted in the app's
// accounts. One rule (`counted`) for the collection, cash, deposits and every total; nothing is dropped.
let t: TestApp;
let customerId = '';
let n = 0;
const FS = '01700000003';
const BM = '01700000002';

const collect = async (amountPoisha: number) => {
  const fs = await as(t, FS);
  const r = await fs.post(
    '/collections',
    { clientId: randomUUID(), customerId, amountPoisha, method: 'cash', recordedAt: '2026-11-15T03:35:00Z', receiptNo: `BRL01-FS014-261115-07${String(++n).padStart(2, '0')}`, geo: { lat: 22.7106, lng: 90.3703, accuracyM: 9 } },
    { 'idempotency-key': randomUUID() },
  );
  expect(r.status).toBe(201);
  return r.body as { id: string; receiptNo: string };
};
const cashTotal = async () => ((await (await as(t, BM)).get('/collections?from=2026-11-15&to=2026-11-15')).body.totals.cash as number | undefined) ?? 0;
const me = async () => (await (await as(t, FS)).get('/cash/me')).body as { onHandPoisha: number; todayCashPoisha: number };

beforeAll(async () => {
  t = await createTestApp();
  await seedBasics(t, { flagsOn: true });
  await deltaSync();
  customerId = (await getByErpId('100246'))!.id;
});
afterAll(async () => t.close());

describe('a payment the office removed in the ERP after it was posted', () => {
  let a = { id: '', receiptNo: '' };
  let depositId = '';

  it('keeps the collection and its status, marks it, and takes it out of every total', async () => {
    a = await collect(150_000);
    const b = await collect(250_000);
    const dep = await handIn(await as(t, FS));
    depositId = dep.body.id;
    await dispatchOutbox();
    const fs = await as(t, FS);
    const before = await fs.get(`/collections/${a.id}`);
    expect(before.body).toMatchObject({ status: 'posted', counted: true, notCountedReason: null });
    expect(await cashTotal()).toBe(400_000);
    expect(await me()).toMatchObject({ onHandPoisha: 0, todayCashPoisha: 400_000 });
    const cursor = (await fs.get('/sync/bootstrap?limit=200')).body.pullCursor as string;

    const cust = (await t.erp.getCustomer('100246'))!;
    t.erp.reversePayment(cust.recentPayments.find((p) => p.receiptNo === before.body.erpReceiptNo)!.erpPaymentId);
    await deltaSync();

    const after = await fs.get(`/collections/${a.id}`);
    expectConforms('GET', '/collections/{id}', 200, after.body);
    expect(after.body).toMatchObject({ status: 'posted', erpReversed: true, counted: false, notCountedReason: 'reversed_in_erp', depositId });
    expect((await fs.get(`/collections/${b.id}`)).body.counted).toBe(true);
    // every figure drops by exactly that collection
    expect(await cashTotal()).toBe(250_000);
    expect(await me()).toMatchObject({ onHandPoisha: 0, todayCashPoisha: 250_000 });
    // the phone is told: the feed carries the collection again, and the collector gets a notice
    const pull = await fs.get(`/sync/pull?cursor=${cursor}&limit=200`);
    const fed = pull.body.changes.find((c: { entity: string; id: string }) => c.entity === 'collection' && c.id === a.id);
    expect(fed.data).toMatchObject({ counted: false, notCountedReason: 'reversed_in_erp' });
    const notes = await fs.get('/notifications');
    expect(notes.body.items.some((x: { type: string }) => x.type === 'collection.reversed')).toBe(true);
  });

  it('stays on the deposit that handed it in, marked, and the deposit amount is not changed', async () => {
    const cov = await (await as(t, FS)).get(`/cash/deposits/${depositId}/collections`);
    expect(cov.status).toBe(200);
    expectConforms('GET', '/cash/deposits/{id}/collections', 200, cov.body);
    expect(cov.body.deposit.amountPoisha).toBe(400_000);
    expect(cov.body).toMatchObject({ notCountedPoisha: 150_000, notCountedCount: 1 });
    const line = cov.body.items.find((i: { collectionId: string }) => i.collectionId === a.id);
    expect(line).toMatchObject({ counted: false, notCountedReason: 'reversed_in_erp' });
  });
});

describe('a collection the office voids before the ERP has it', () => {
  it('is marked with who and why, leaves cash in hand and the totals, and is never removed', async () => {
    const base = await cashTotal();
    const c = await collect(50_000);
    expect(await me()).toMatchObject({ onHandPoisha: 50_000 });
    expect(await cashTotal()).toBe(base + 50_000);
    const bm = await as(t, BM);
    const v = await bm.post(`/collections/${c.id}/void`, { reason: 'Entered twice by mistake' });
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ status: 'voided', counted: false, notCountedReason: 'voided', voided: { kind: 'admin', reason: 'Entered twice by mistake' } });
    expect(await me()).toMatchObject({ onHandPoisha: 0 });
    expect(await cashTotal()).toBe(base);
    expect((await bm.get(`/collections/${c.id}`)).status).toBe(200);
    // the collector's own withdrawal says so
    const own = await collect(30_000);
    const w = await (await as(t, FS)).post(`/collections/${own.id}/withdraw`, {});
    expect(w.body).toMatchObject({ status: 'voided', counted: false, notCountedReason: 'withdrawn' });
  });
});
