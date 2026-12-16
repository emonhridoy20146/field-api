import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { recomputeAllDerived } from '../../src/modules/customers/service.js';
import { setSystem } from '../../src/modules/settings/index.js';
import { CustomerModel } from '../../src/modules/customers/models/customer.model.js';

/**
 * Production report 2026-12-16: accounts showed different "due today" counts, fixed only by opening the customer.
 * With `customers.staffVisibility = assigned` a customer change went to its assignee only (no branch fan-out), so a
 * manager, viewer or admin — who sees the whole branch — never pulled it: the daily due-today recompute, ERP updates
 * and unassigned customers stayed as in their snapshot.
 */
let t: TestApp;
let s: Seeded;
const ids: Record<string, string> = {};

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t);
  await setSystem('customers.staffVisibility', 'assigned');
  await deltaSync();
  for (const e of ['100245', '100247', '100248']) ids[e] = (await getByErpId(e))!.id;
  await applyAssignments([
    { customerId: ids['100245']!, assigneeId: s.fs1.id },
    { customerId: ids['100247']!, assigneeId: s.fs2.id },
  ]);
});
afterAll(async () => t.close());

async function headOf(phone: string): Promise<string> {
  const c = await as(t, phone);
  let cursor = 's_0';
  for (;;) {
    const r = await c.get(`/sync/pull?cursor=${cursor}&limit=500`);
    cursor = r.body.nextCursor;
    if (!r.body.hasMore) return cursor;
  }
}

/** Make the stored status stale (derived for another day, due-today flag flipped) and run the daily recompute. */
async function staleThenRecompute() {
  await CustomerModel.updateMany({}, { $set: { 'derived.computedFor': '2000-01-01', 'derived.dueToday': true } });
  await recomputeAllDerived();
  await CustomerModel.updateMany({}, { $set: { 'derived.computedFor': '2000-01-01', 'derived.dueToday': false } });
  await recomputeAllDerived();
}

describe('sync pull reaches everyone who sees the customer (due-today drift)', () => {
  it('branch manager, viewer and admin pull other staff\'s and unassigned customers after the daily recompute', async () => {
    const phones = ['01700000002', '01700000006', '01700000001'];
    const cursors = await Promise.all(phones.map(headOf));
    await staleThenRecompute();
    for (const [i, phone] of phones.entries()) {
      const r = await (await as(t, phone)).get(`/sync/pull?cursor=${cursors[i]}&limit=500`);
      expect(r.status).toBe(200);
      const got = r.body.changes.filter((c: { entity: string; op: string }) => c.entity === 'customer' && c.op === 'upsert').map((c: { id: string }) => c.id);
      expect(got, phone).toEqual(expect.arrayContaining([ids['100245'], ids['100247'], ids['100248']]));
    }
  });

  it('field staff in an assigned branch still get only their own customers (no tombstone noise)', async () => {
    const cursor = await headOf('01700000003');
    await staleThenRecompute();
    const r = await (await as(t, '01700000003')).get(`/sync/pull?cursor=${cursor}&limit=500`);
    const customers = r.body.changes.filter((c: { entity: string }) => c.entity === 'customer');
    expect(customers.map((c: { id: string }) => c.id)).toEqual([ids['100245']]);
  });
});
