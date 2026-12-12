import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { deltaSync, reconcile } from '../../src/modules/erp-gateway/index.js';
import { reconcileNightly } from '../../src/modules/erp-gateway/service.js';
import { ErpSyncStateModel } from '../../src/modules/erp-gateway/models/sync-state.model.js';
import { CustomerModel } from '../../src/modules/customers/models/customer.model.js';
import { getByErpId } from '../../src/modules/customers/index.js';

// The nightly reconcile inside a serverless budget: a part per call, resumed, finished once per night.
let t: TestApp;
const completed: { erpBranchId: string; seen: string[] }[] = [];
let published = 0;

beforeAll(async () => {
  t = await createTestApp({ now: '2026-11-22T20:00:00Z' }); // 02:00 Dhaka, 23 Nov
  await seedBasics(t);
  await deltaSync();
  // every customer handled costs one second of the call's budget
  t.ctx.bus.on('erp.customer.synced', (p) => {
    if (p.reconcile) {
      published++;
      t.clock.advance(1000);
    }
  });
  t.ctx.bus.on('erp.reconcile.completed', (p) => void completed.push({ erpBranchId: p.erpBranchId as string, seen: p.seenErpCustomerIds as string[] }));
});
afterAll(async () => t.close());

const state = async () => ((await ErpSyncStateModel.findById('reconcile').lean())?.resume ?? null) as Record<string, unknown> | null;

describe('nightly reconcile with a time budget', () => {
  it('stops at the budget, goes on from there on the next calls, and handles every customer once', async () => {
    const all = await CustomerModel.countDocuments();
    expect(all).toBeGreaterThan(3);
    t.erp.removeCustomer('100247');

    const first = await reconcile({ budgetMs: 2000 });
    expect(first).toBe(2);
    const st = await state();
    expect(st?.finishedFor).toBeUndefined();
    expect((st?.seen as string[]).length + (st?.doneBranches as string[]).length).toBeGreaterThan(0);
    // not finished: nobody is marked missing on half a branch list
    expect((await getByErpId('100247'))!.erpStatus).not.toBe('missing');

    let calls = 1;
    while (!(await state())?.finishedFor) {
      await reconcileNightly({ budgetMs: 2000 });
      if (++calls > 50) throw new Error('reconcile never finished');
    }
    expect(calls).toBeGreaterThan(2);
    expect(published).toBe(all - 1); // each ERP customer once, across all calls
    expect((await state())?.finishedFor).toBe('2026-11-23');
    // each branch reported once, with every customer of the branch seen across the calls
    expect(new Set(completed.map((c) => c.erpBranchId)).size).toBe(completed.length);
    expect(completed.flatMap((c) => c.seen).sort()).toEqual((await CustomerModel.find({ erpStatus: { $ne: 'missing' } }).select('erpCustomerId').lean()).map((c) => c.erpCustomerId).sort());
    expect((await getByErpId('100247'))!.erpStatus).toBe('missing');
  });

  it('does nothing more that night and starts again the next night', async () => {
    const before = published;
    await reconcileNightly({ budgetMs: 2000 });
    expect(published).toBe(before);
    t.clock.set('2026-11-23T20:05:00Z'); // 02:05 Dhaka, 24 Nov
    await reconcileNightly({});
    expect(published).toBeGreaterThan(before);
    expect((await state())?.finishedFor).toBe('2026-11-24');
  });
});
