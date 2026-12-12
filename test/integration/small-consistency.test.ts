import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, handIn, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { deltaSync, reconcile } from '../../src/modules/erp-gateway/index.js';
import { getByErpId } from '../../src/modules/customers/index.js';
import { setSystem } from '../../src/modules/settings/index.js';
import { ChangeModel, feedBounds } from '../../src/core/changefeed/index.js';

let t: TestApp;
let s: Seeded;
const ids: Record<string, string> = {};

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t, { flagsOn: true });
  await deltaSync();
  for (const e of ['100245', '100246', '100247']) ids[e] = (await getByErpId(e))!.id;
  await setSystem('cash.limitPoisha', 100_000);
});
afterAll(async () => t.close());

describe('"cash over limit" item', () => {
  it('opens when the limit is passed and closes by itself when the deposit brings the person back under it', async () => {
    const fs = await as(t, '01700000003');
    const c = await fs.post(
      '/collections',
      { clientId: randomUUID(), customerId: ids['100246'], amountPoisha: 150_000, method: 'cash', recordedAt: '2026-11-15T03:35:00Z', receiptNo: 'BRL01-FS014-261115-0801', geo: { lat: 22.7106, lng: 90.3703, accuracyM: 9 } },
      { 'idempotency-key': randomUUID() },
    );
    expect(c.status).toBe(201);
    const bm = await as(t, '01700000002');
    const open = await bm.get('/inbox?type=cash.over_limit');
    expect(open.body.items).toHaveLength(1);
    expect((await handIn(fs)).status).toBe(201);
    expect((await bm.get('/inbox?type=cash.over_limit')).body.items).toHaveLength(0);
    expect((await bm.get('/inbox?status=resolved&type=cash.over_limit')).body.items).toHaveLength(1);
  });
});

describe('pin proposal decided twice at the same moment', () => {
  it('one decision wins, the other is refused; the proposal and the pin agree', async () => {
    const fs = await as(t, '01700000003');
    const p = await fs.post(`/customers/${ids['100245']}/location-proposals`, { clientId: randomUUID(), geo: { lat: 22.7061, lng: 90.3655, accuracyM: 9 } });
    expect(p.status).toBeLessThan(300);
    const bm = await as(t, '01700000002');
    const sa = await as(t, '01700000001');
    const [a, b] = await Promise.all([
      bm.post(`/location-proposals/${p.body.id}/decision`, { decision: 'approve' }),
      sa.post(`/location-proposals/${p.body.id}/decision`, { decision: 'reject', reason: 'Pin is on the main road' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const mine = (await fs.get('/location-proposals/mine')).body.find((x: { id: string }) => x.id === p.body.id);
    expect(mine.status).toBe(a.status === 200 ? 'approved' : 'rejected');
    const det = await bm.get(`/customers/${ids['100245']}`);
    expect(det.body.location.status === 'overridden').toBe(a.status === 200);
  });
});

describe('a customer the ERP no longer has', () => {
  it('reaches the phones: marked missing with a new version and a feed entry', async () => {
    const head = (await feedBounds()).head;
    t.erp.removeCustomer('100247');
    await reconcile();
    expect((await getByErpId('100247'))!.erpStatus).toBe('missing');
    expect(await ChangeModel.countDocuments({ entity: 'customer', entityId: ids['100247'], seq: { $gt: head } })).toBe(1);
    // already missing: the next night writes nothing more
    const again = (await feedBounds()).head;
    await reconcile();
    expect(await ChangeModel.countDocuments({ entity: 'customer', entityId: ids['100247'], seq: { $gt: again } })).toBe(0);
  });
});
