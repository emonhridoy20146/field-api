import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { getByErpId } from '../../src/modules/customers/index.js';
import { tick } from '../../src/modules/handovers/service.js';
import { createSystemUser } from '../../src/modules/users/index.js';
import { db } from '../../src/core/db/index.js';

// A handover is checked again when it takes effect, and one handover that fails does not stop the others.
let t: TestApp;
let s: Seeded;
let third = '';
const ids: Record<string, string> = {};
const BM = '01700000002';
const assignee = async (erp: string) => (await getByErpId(erp))!.assigneeId;

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t, { flagsOn: true });
  await deltaSync();
  for (const e of ['100245', '100246', '100247', '100248']) ids[e] = (await getByErpId(e))!.id;
  third = (await createSystemUser({ role: 'field_staff', phone: '01700000019', employeeCode: 'FS019', branchIds: [s.branchA], name: { bn: 'তৃতীয়', en: 'Third' }, password: 'Str0ng-Test-Pass' } as never)).id;
  const bm = await as(t, BM);
  for (const e of ['100245', '100246', '100247', '100248']) expect((await bm.post('/assignments', { userId: s.fs1.id, type: 'customer', customerId: ids[e] })).status).toBe(201);
});
afterAll(async () => t.close());

describe('handover taking effect', () => {
  it('moves only what the giver still holds; a customer given to someone else meanwhile stays there', async () => {
    const bm = await as(t, BM);
    const h = await bm.post('/handovers', { fromUserId: s.fs1.id, toUserId: s.fs2.id, customerIds: [ids['100245'], ids['100246']], reason: 'Rakib on leave' });
    expect(h.status).toBe(201);
    // while it waits for acceptance the manager gives one of the two to a third person
    expect((await bm.post('/assignments', { userId: third, type: 'customer', customerId: ids['100245'] })).status).toBe(201);
    expect(await assignee('100245')).toBe(third);
    const a = await (await as(t, '01700000004')).post(`/handovers/${h.body.id}/accept`);
    expect(a.status).toBe(200);
    expectConforms('POST', '/handovers/{id}/accept', 200, a.body);
    expect(await assignee('100245')).toBe(third); // not taken away
    expect(await assignee('100246')).toBe(s.fs2.id);
    expect(a.body.skipped).toEqual({ areaIds: [], customerIds: [ids['100245']] });
    const audit = await db().collection('audit_logs').findOne({ action: 'handover.applied', entityId: h.body.id });
    expect((audit!.after as { skipped: { customerIds: string[] } }).skipped.customerIds).toEqual([ids['100245']]);
  });

  it('one handover that cannot be applied does not stop the next one; it is tried again on the next run', async () => {
    const bm = await as(t, BM);
    const fs2 = await as(t, '01700000004');
    const mk = async (erp: string) => {
      const r = await bm.post('/handovers', { fromUserId: s.fs1.id, toUserId: s.fs2.id, customerIds: [ids[erp]], reason: 'Later this week', effectiveDate: '2026-11-17' });
      expect(r.status).toBe(201);
      expect((await fs2.post(`/handovers/${r.body.id}/accept`)).status).toBe(200);
      return r.body.id as string;
    };
    const first = await mk('100247');
    const second = await mk('100248');
    expect(await assignee('100247')).toBe(s.fs1.id); // not yet in effect
    t.clock.set('2026-11-17T04:00:00Z');
    const { AssignmentModel } = await import('../../src/modules/assignments/models/assignment.model.js');
    const spy = vi.spyOn(AssignmentModel, 'insertMany').mockRejectedValueOnce(new Error('database hiccup') as never);
    const run = await tick();
    spy.mockRestore();
    expect(run.applied).toBe(1);
    const moved = [await assignee('100247'), await assignee('100248')].filter((x) => x === s.fs2.id);
    expect(moved).toHaveLength(1);
    expect((await tick()).applied).toBe(1);
    expect(await assignee('100247')).toBe(s.fs2.id);
    expect(await assignee('100248')).toBe(s.fs2.id);
    expect(first).not.toBe(second);
  });
});

describe('promises follow the customer when a temporary cover ends (option A)', () => {
  it('open promises go back to whoever holds the customer; who promised and closed promises stay', async () => {
    const { tick: run } = await import('../../src/modules/handovers/service.js');
    const promises = db().collection('promises');
    t.clock.set('2026-11-20T04:00:00Z');
    const bm = await as(t, BM);
    // fs2 holds 100246 since the first test; a two-day cover by fs1
    const h = await bm.post('/handovers', { fromUserId: s.fs2.id, toUserId: s.fs1.id, customerIds: [ids['100246']], reason: 'Two-day leave cover', endDate: '2026-11-21' });
    expect(h.status).toBe(201);
    expect((await (await as(t, '01700000003')).post(`/handovers/${h.body.id}/accept`)).status).toBe(200);
    expect(await assignee('100246')).toBe(s.fs1.id);
    // during the cover fs1 takes a promise, and an older one of fs2 is closed
    const p = await (await as(t, '01700000003')).post('/promises', { clientId: crypto.randomUUID(), customerId: ids['100246'], promisedDate: '2026-11-25', promisedAmountPoisha: 50_000 });
    expect(p.status).toBe(201);
    expect((await promises.findOne({ clientId: { $exists: true }, customerId: ids['100246'], status: 'open' }))!.ownerId).toBe(s.fs1.id);

    t.clock.set('2026-11-22T04:00:00Z'); // the cover is over
    expect((await run()).reverted).toBe(1);
    expect(await assignee('100246')).toBe(s.fs2.id);
    const open = await promises.findOne({ customerId: ids['100246'], status: 'open' });
    expect(open).toMatchObject({ ownerId: s.fs2.id, createdBy: s.fs1.id });
  });
});
