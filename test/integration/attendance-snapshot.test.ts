import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';

// 1.60.1 (FR-SYNC-006): a phone that signs in fresh receives the caller's own attendance days from the 1st of the
// previous Dhaka month through today, so the month and day views show past attendance offline.
// Phones: SA 01700000001 (exempt), FS1 01700000003, FS2 01700000004.
let t: TestApp;
let s: Seeded;
type Item = { entity: string; id: string; data: Record<string, unknown> };

async function bootDays(phone: string, limit: number): Promise<Item[]> {
  // A bootstrap without a cursor is what a fresh install does (same approved device: device approval is not under test).
  const c = await as(t, phone);
  const items: Item[] = [];
  let cursor: string | null = null;
  do {
    const r: { status: number; body: { items: Item[]; nextCursor: string | null } } = await c.get(`/sync/bootstrap?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    expect(r.status).toBe(200);
    expectConforms('GET', '/sync/bootstrap', 200, r.body);
    items.push(...r.body.items);
    cursor = r.body.nextCursor;
  } while (cursor);
  return items.filter((i) => i.entity === 'attendance_day');
}

beforeAll(async () => {
  t = await createTestApp({ now: '2026-10-20T04:00:00Z' }); // 10:00 Dhaka, Tuesday
  s = await seedBasics(t, { flagsOn: true });
  for (const phone of ['01700000003', '01700000004']) {
    const c = await as(t, phone);
    const mutation = { mutationId: randomUUID(), entity: 'attendance_event', op: 'create', payload: { clientId: randomUUID(), type: 'work_in', at: '2026-10-20T03:00:00Z', geo: { lat: 22.7106, lng: 90.3703, accuracyM: 9 } } };
    expect((await c.post('/sync/push', { deviceId: `dev-${phone}`, mutations: [mutation] })).status).toBe(200);
  }
});
afterAll(async () => t.close());

describe('attendance_day bootstrap snapshot (1.60.1)', () => {
  it('brings past days of the previous Dhaka month, newest first, paged, only the caller', async () => {
    t.clock.set('2026-11-30T17:59:00Z'); // 23:59 Dhaka on 30 Nov: October is the previous month
    const days = await bootDays('01700000003', 7);
    const dates = days.map((d) => d.data.businessDate as string);
    expect(dates).toHaveLength(61); // 2026-10-01 .. 2026-11-30
    expect(dates[0]).toBe('2026-11-30');
    expect(dates.at(-1)).toBe('2026-10-01');
    expect([...dates].sort().reverse()).toEqual(dates);
    expect(new Set(dates).size).toBe(dates.length);
    expect(days.every((d) => d.id === `${s.fs1.id}:${d.data.businessDate as string}` && d.data.userId === s.fs1.id)).toBe(true);
    expect(Array.isArray(days[0]!.data.events)).toBe(true); // today keeps its events (1.36.0)
    const past = days.find((d) => d.data.businessDate === '2026-10-20')!;
    expect(past.data.firstIn).toBe('2026-10-20T03:00:00.000Z');
    expect(past.data).toHaveProperty('override');
    expect(past.data).toHaveProperty('countedPresent', true);
  });

  it('moves the window at Dhaka midnight (18:00 UTC), not UTC midnight', async () => {
    t.clock.set('2026-11-30T18:30:00Z'); // 00:30 Dhaka on 1 Dec: November is the previous month
    const dates = (await bootDays('01700000003', 50)).map((d) => d.data.businessDate as string);
    expect(dates).toHaveLength(31); // 2026-11-01 .. 2026-12-01
    expect(dates[0]).toBe('2026-12-01');
    expect(dates.at(-1)).toBe('2026-11-01');
  });

  it('gives nothing to someone exempt from attendance', async () => {
    expect(await bootDays('01700000001', 50)).toEqual([]);
  });
});
