import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { ctx } from '../../src/core/context/index.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { setSystem } from '../../src/modules/settings/index.js';
import { evaluateDue, remindToday } from '../../src/modules/promises/service.js';
import { PromiseModel } from '../../src/modules/promises/models/promise.model.js';
import { InboxItemModel } from '../../src/modules/inbox/models/inbox.model.js';

// Audit 2026-12-13 (item 2): a nightly run cut off between the status change and its event (Vercel's time limit) must
// not lose the broken-promise alert or the reminder: the status write carries a marker, and the next run finishes it.
let t: TestApp;
const DAY = 86_400_000;
let promiseId = '';

beforeAll(async () => {
  t = await createTestApp(); // Sunday 2026-11-15 10:00 Dhaka
  const s = await seedBasics(t, { flagsOn: true });
  await setSystem('customers.staffVisibility', 'assigned');
  await deltaSync();
  const id = (await getByErpId('100245'))!.id;
  await applyAssignments([{ customerId: id, assigneeId: s.fs1.id }]);
  const r = await (await as(t, '01700000003')).post('/promises', { clientId: randomUUID(), customerId: id, promisedDate: '2026-11-15', promisedAmountPoisha: 200_000 });
  expect(r.status).toBe(201);
  promiseId = r.body.id as string;
});
afterAll(async () => t.close());

/** The process dies when this event is emitted (the status write before it has already happened). */
function cutOffAt(event: string) {
  const bus = ctx().bus;
  const real = bus.emit.bind(bus);
  return vi.spyOn(bus, 'emit').mockImplementation(async (name, payload) => {
    if (name === event) throw new Error('function timed out');
    return real(name, payload);
  });
}

describe('cut-off nightly runs (audit item 2)', () => {
  it('a reminder cut off after it was marked is sent by the next run, once', async () => {
    const sent: string[] = [];
    ctx().bus.on('promise.due', async (p) => void sent.push(String((p as { promiseId: string }).promiseId)));
    const spy = cutOffAt('promise.due');
    await expect(remindToday()).rejects.toThrow('timed out');
    spy.mockRestore();
    expect(await PromiseModel.findById(promiseId).lean()).toMatchObject({ remindedFor: '2026-11-15', remindPending: true });
    expect(sent).toEqual([]);
    expect(await remindToday()).toBe(1); // the next run finishes it
    expect(sent).toEqual([promiseId]);
    expect(await remindToday()).toBe(0); // and never twice
    expect((await PromiseModel.findById(promiseId).lean())!.remindPending).toBeUndefined();
  });

  it('a broken promise cut off after its status changed still raises its inbox item in the next run', async () => {
    t.clock.advance(DAY); // Monday: the 15th's promise is judged
    const spy = cutOffAt('promise.broken');
    await expect(evaluateDue()).rejects.toThrow('timed out');
    spy.mockRestore();
    expect(await PromiseModel.findById(promiseId).lean()).toMatchObject({ status: 'broken', effectsPending: true });
    expect(await InboxItemModel.countDocuments({ type: 'promise.broken' })).toBe(0);

    expect(await evaluateDue()).toBe(0); // nothing new to judge; the pending close is finished first
    expect(await InboxItemModel.countDocuments({ type: 'promise.broken', status: 'open' })).toBe(1);
    expect((await PromiseModel.findById(promiseId).lean())!.effectsPending).toBeUndefined();
    await evaluateDue();
    expect(await InboxItemModel.countDocuments({ type: 'promise.broken' })).toBe(1);
  });

  it('a run with a used-up budget stops and the next run continues', async () => {
    const fs = await as(t, '01700000003');
    const id = (await getByErpId('100245'))!.id;
    expect((await fs.post('/promises', { clientId: randomUUID(), customerId: id, promisedDate: '2026-11-16', promisedAmountPoisha: 100_000 })).status).toBe(201);
    t.clock.advance(DAY);
    expect(await evaluateDue({ budgetMs: 0 })).toBe(0); // no time left: nothing judged, nothing lost
    expect(await PromiseModel.countDocuments({ status: 'open', promisedDate: '2026-11-16' })).toBe(1);
    expect(await evaluateDue({ budgetMs: 60_000 })).toBe(1);
  });
});
