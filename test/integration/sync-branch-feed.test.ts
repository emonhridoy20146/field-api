import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { deltaSync, reconcile } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { recomputeAllDerived } from '../../src/modules/customers/service.js';
import { getSetting } from '../../src/modules/settings/index.js';
import { CustomerModel } from '../../src/modules/customers/models/customer.model.js';

/** Coordinator follow-up 2026-12-16: due-today drift with `customers.staffVisibility = branch` (the default). */
let t: TestApp;
let s: Seeded;
const ids: Record<string, string> = {};

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t);
  await deltaSync();
  for (const e of ['100245', '100247', '100248', '200301']) ids[e] = (await getByErpId(e))!.id;
  await applyAssignments([
    { customerId: ids['100245']!, assigneeId: s.fs1.id },
    { customerId: ids['100247']!, assigneeId: s.fs2.id },
    { customerId: ids['200301']!, assigneeId: s.fsB.id },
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
async function upsertsSince(phone: string, cursor: string): Promise<string[]> {
  const r = await (await as(t, phone)).get(`/sync/pull?cursor=${cursor}&limit=500`);
  expect(r.status).toBe(200);
  return r.body.changes.filter((c: { entity: string; op: string }) => c.entity === 'customer' && c.op === 'upsert').map((c: { id: string }) => c.id);
}
async function flipAndRecompute() {
  for (const v of [true, false]) {
    await CustomerModel.updateMany({}, { $set: { 'derived.computedFor': '2000-01-01', 'derived.dueToday': v } });
    await recomputeAllDerived();
  }
}

describe('branch visibility: every staff member of the branch gets every customer change', () => {
  it('default is branch, read per branch with an org-wide fallback', async () => {
    expect(await getSetting('customers.staffVisibility', s.branchA)).toBe('branch');
  });

  it('daily recompute reaches field staff for others\' and unassigned customers', async () => {
    const cur = await headOf('01700000004'); // fs2
    await flipAndRecompute();
    expect(await upsertsSince('01700000004', cur)).toEqual(expect.arrayContaining([ids['100245'], ids['100247'], ids['100248']]));
  });

  it('an ERP update reaches field staff for others\' and unassigned customers', async () => {
    const cur = await headOf('01700000004');
    await reconcile();
    const got = await upsertsSince('01700000004', cur);
    expect(got).toEqual(expect.arrayContaining([ids['100245'], ids['100248']]));
    expect(got).not.toContain(ids['200301']);
  });

  it('staff with branch access added later get that branch backfilled, and changes of both branches after', async () => {
    const cur = await headOf('01700000003'); // fs1, branch A
    const sa = await as(t, '01700000001');
    expect((await sa.patch(`/users/${s.fs1.id}`, { branchIds: [s.branchA, s.branchB], reason: 'covers B' })).status).toBe(200);
    expect(await upsertsSince('01700000003', cur)).toContain(ids['200301']);
    const cur2 = await headOf('01700000003');
    await flipAndRecompute();
    expect(await upsertsSince('01700000003', cur2)).toEqual(expect.arrayContaining([ids['100247'], ids['100248'], ids['200301']]));
  });
});
