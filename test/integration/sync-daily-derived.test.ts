import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { recomputeAllDerived } from '../../src/modules/customers/service.js';

/**
 * Coordinator / staff-app 2026-12-16: phones keep the server's per-row figures (daysOverdue, overdue amount, next due
 * date and instalment) until the row comes through the feed again. Those move every Dhaka day while the badges may not
 * flip (a customer overdue yesterday is still overdue today, one day more), so each day's recompute must send them.
 */
let t: TestApp;
let s: Seeded;
const ids: Record<string, string> = {};

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t);
  await deltaSync();
  for (const e of ['100245', '100246', '100247']) ids[e] = (await getByErpId(e))!.id;
  await applyAssignments([
    { customerId: ids['100245']!, assigneeId: s.fs1.id },
    { customerId: ids['100246']!, assigneeId: s.fs1.id },
    { customerId: ids['100247']!, assigneeId: s.fs1.id },
  ]);
});
afterAll(async () => t.close());

async function head(): Promise<string> {
  const c = await as(t, '01700000003');
  let cursor = 's_0';
  for (;;) {
    const r = await c.get(`/sync/pull?cursor=${cursor}&limit=500`);
    cursor = r.body.nextCursor;
    if (!r.body.hasMore) return cursor;
  }
}
async function pulled(cursor: string) {
  const r = await (await as(t, '01700000003')).get(`/sync/pull?cursor=${cursor}&limit=500`);
  expect(r.status).toBe(200);
  return new Map<string, Record<string, unknown>>(
    r.body.changes.filter((c: { entity: string; op: string }) => c.entity === 'customer' && c.op === 'upsert').map((c: { id: string; data: Record<string, unknown> }) => [c.id, c.data]),
  );
}

describe('daily recompute sends every changed per-row figure (FR-SYNC, across Dhaka midnight)', () => {
  it('an already-overdue customer comes through each day with daysOverdue one higher', async () => {
    t.clock.set('2026-11-15T17:59:00Z'); // 23:59 Dhaka, 15th
    await recomputeAllDerived();
    const before = (await (await as(t, '01700000003')).get(`/customers/${ids['100245']}`)).body.daysOverdue as number;
    const cursor = await head();
    t.clock.set('2026-11-15T18:01:00Z'); // 00:01 Dhaka, 16th
    expect(await recomputeAllDerived()).toBeGreaterThan(0);
    const got = await pulled(cursor);
    expect(got.has(ids['100245']!)).toBe(true);
    expect(got.get(ids['100245']!)!.daysOverdue).toBe(before + 1);
    // Paid up: nothing a client sees moved with the date, so it is not sent (only computedFor changed).
    expect(got.has(ids['100247']!)).toBe(false);
    // The one due on the 15th is overdue now (a badge flip; this already worked).
    expect(got.has(ids['100246']!)).toBe(true);
  });

  it('a second run the same day sends nothing again', async () => {
    const cursor = await head();
    t.clock.set('2026-11-15T19:00:00Z');
    expect(await recomputeAllDerived()).toBe(0);
    expect((await pulled(cursor)).size).toBe(0);
  });
});
