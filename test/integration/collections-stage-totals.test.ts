import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { getByErpId } from '../../src/modules/customers/index.js';
import { CollectionModel } from '../../src/modules/collections/models/collection.model.js';

// 1.98.0 (FR-COL-018, admin-web ask): GET /collections says how much of the filter is in the ERP, on its way, or stopped.
let t: TestApp;
let customerId = '';
let n = 0;
const ids: string[] = [];

const collect = async (amountPoisha: number, method = 'cash') => {
  const fs = await as(t, '01700000003');
  const r = await fs.post(
    '/collections',
    { clientId: randomUUID(), customerId, amountPoisha, method, recordedAt: '2026-11-15T03:35:00Z', receiptNo: `BRL01-FS014-261115-08${String(++n).padStart(2, '0')}`, ...(method === 'cash' ? {} : { txnRef: `TX${n}ABC12345` }), geo: { lat: 22.7106, lng: 90.3703, accuracyM: 9 } },
    { 'idempotency-key': randomUUID() },
  );
  expect(r.status).toBe(201);
  ids.push(r.body.id as string);
};

beforeAll(async () => {
  t = await createTestApp();
  await seedBasics(t, { flagsOn: true });
  await deltaSync();
  customerId = (await getByErpId('100246'))!.id;
  for (const a of [100_000, 200_000, 300_000, 400_000, 500_000, 600_000]) await collect(a);
  // One row per stage, set directly: this test is about the totals, not the ERP posting.
  const status = ['posted', 'resolved_posted', 'received', 'posting', 'conflict', 'voided'];
  for (const [i, id] of ids.entries()) await CollectionModel.updateOne({ _id: id }, { $set: { status: status[i] } });
  await CollectionModel.updateOne({ _id: ids[1] }, { $set: { 'erp.reversed': true } }); // removed in the ERP: not counted
});
afterAll(async () => t.close());

describe('GET /collections totalsByStage (1.98.0)', () => {
  it('splits the counted collections of the whole filter by ERP stage', async () => {
    const bm = await as(t, '01700000002');
    const r = await bm.get('/collections?from=2026-11-15&to=2026-11-15&limit=1');
    expect(r.status).toBe(200);
    expectConforms('GET', '/collections', 200, r.body);
    expect(r.body.items).toHaveLength(1); // the totals cover the whole filter, not the page
    expect(r.body.totalsByStage).toEqual({ posted: { poisha: 100_000, count: 1 }, waiting: { poisha: 700_000, count: 2 }, problem: { poisha: 500_000, count: 1 } });
    expect(r.body.totals).toEqual({ cash: 1_300_000 }); // unchanged meaning: counted, by method
  });

  it('follows the same filters', async () => {
    const bm = await as(t, '01700000002');
    const only = await bm.get('/collections?from=2026-11-15&to=2026-11-15&status=conflict');
    expect(only.body.totalsByStage).toEqual({ posted: { poisha: 0, count: 0 }, waiting: { poisha: 0, count: 0 }, problem: { poisha: 500_000, count: 1 } });
    const none = await bm.get('/collections?from=2026-11-16&to=2026-11-16');
    expect(none.body.totalsByStage).toEqual({ posted: { poisha: 0, count: 0 }, waiting: { poisha: 0, count: 0 }, problem: { poisha: 0, count: 0 } });
    // another branch's staff see none of branch A
    const fsB = await as(t, '01700000005');
    expect((await fsB.get('/collections?from=2026-11-15&to=2026-11-15')).body.totalsByStage.waiting.count).toBe(0);
  });

  it('stage opens exactly the rows its figure counts; status takes a comma list (1.103.0)', async () => {
    const bm = await as(t, '01700000002');
    const totals = (await bm.get('/collections?from=2026-11-15&to=2026-11-15')).body.totalsByStage;
    for (const stage of ['posted', 'waiting', 'problem'] as const) {
      const r = await bm.get(`/collections?from=2026-11-15&to=2026-11-15&stage=${stage}&limit=200`);
      expect(r.status).toBe(200);
      expectConforms('GET', '/collections', 200, r.body);
      expect(r.body.items).toHaveLength(totals[stage].count);
      expect(r.body.items.reduce((n: number, i: { amountPoisha: number }) => n + i.amountPoisha, 0)).toBe(totals[stage].poisha);
    }
    // resolved_posted removed in the ERP is not counted, so it is not in stage=posted
    expect((await bm.get('/collections?from=2026-11-15&to=2026-11-15&stage=posted')).body.items.map((i: { id: string }) => i.id)).toEqual([ids[0]]);
    const two = await bm.get('/collections?from=2026-11-15&to=2026-11-15&status=conflict,voided');
    expect(two.body.items.map((i: { status: string }) => i.status).sort()).toEqual(['conflict', 'voided']);
    expect((await bm.get('/collections?status=conflict,nope')).status).toBe(400);
    expect((await bm.get('/collections?stage=lost')).status).toBe(400);
  });
});
