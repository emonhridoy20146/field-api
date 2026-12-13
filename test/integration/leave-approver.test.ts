import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';

// 1.100.0 (FR-ATT-020, staff-app request): the approver sees who else is off on those dates and the days already taken.
let t: TestApp;
let s: Seeded;
const BM = '01700000002';

const ask = async (phone: string, from: string, to: string) => {
  const r = await (await as(t, phone)).post('/leave-requests', { type: 'casual', from, to, reason: 'family' });
  expect(r.status).toBe(201);
  return r.body.id as string;
};
const approve = async (id: string) => expect((await (await as(t, BM)).post(`/leave-requests/${id}/decision`, { decision: 'approve' })).status).toBe(200);

beforeAll(async () => {
  t = await createTestApp(); // 2026-11-15
  s = await seedBasics(t, { flagsOn: true });
});
afterAll(async () => t.close());

describe('GET /leave-requests for an approver (1.100.0)', () => {
  it('overlapsWith lists other pending/approved leave in the same branch; takenDaysThisYear counts approved days', async () => {
    await approve(await ask('01700000003', '2026-11-02', '2026-11-04')); // fs1: 3 days taken in 2026
    const mine = await ask('01700000003', '2026-12-01', '2026-12-03');
    const fs2 = await ask('01700000004', '2026-12-02', '2026-12-05'); // same branch, overlaps
    await ask('01700000004', '2026-12-20', '2026-12-21'); // same branch, no overlap
    await ask('01700000005', '2026-12-01', '2026-12-03'); // branch B: never shown to branch A

    const bm = await as(t, BM);
    const r = await bm.get('/leave-requests?status=pending');
    expect(r.status).toBe(200);
    expectConforms('GET', '/leave-requests', 200, r.body);
    const row = r.body.items.find((i: { id: string }) => i.id === mine);
    expect(row.overlapsWith).toEqual([{ id: fs2, userId: s.fs2.id, userName: 'Sumon Mia', from: '2026-12-02', to: '2026-12-05', status: 'pending' }]);
    expect(row.takenDaysThisYear).toBe(3);
    expect(r.body.items.find((i: { id: string }) => i.id === fs2)).toMatchObject({ takenDaysThisYear: 0, overlapsWith: [expect.objectContaining({ id: mine })] });
  });

  it('staff reading their own requests get neither field', async () => {
    const own = await (await as(t, '01700000003')).get('/leave-requests');
    expect(own.status).toBe(200);
    expect(own.body.items.length).toBeGreaterThan(0);
    for (const i of own.body.items) {
      expect(i.overlapsWith).toBeUndefined();
      expect(i.takenDaysThisYear).toBeUndefined();
    }
  });
});
