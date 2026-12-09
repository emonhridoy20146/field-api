import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { setSystem } from '../../src/modules/settings/index.js';

// FR-ATT-019 (1.80.0): the staff app lists every date of the month; GET /attendance/me/month names the dates still
// to come with the kind of day each will be.
let t: TestApp;
let s: Seeded;
const geo = { lat: 22.7, lng: 90.37, accuracyM: 8 };
type Upcoming = { businessDate: string; kind: string };

beforeAll(async () => {
  t = await createTestApp({ now: '2026-12-09T04:00:00Z' }); // Wednesday 9 December 10:00 Dhaka
  s = await seedBasics(t);
  await setSystem('attendance.defaultShift', { start: '09:00', end: '18:00', weeklyOff: [5], lateGraceMin: 15, maxBreakMin: 60, breakWindows: [] });
  const sa = await as(t, '01700000001');
  expect((await sa.post('/calendar/holidays', { date: '2026-12-16', name: { bn: 'বিজয় দিবস', en: 'Victory Day' } })).status).toBe(201);
  const fs = await as(t, '01700000003');
  const leave = await fs.post('/leave-requests', { type: 'sick', from: '2026-12-22', to: '2026-12-22', reason: 'Doctor' });
  expect(leave.status).toBe(201);
  expect((await (await as(t, '01700000002')).post(`/leave-requests/${leave.body.id}/decision`, { decision: 'approve' })).status).toBe(200);
});
afterAll(async () => t.close());

describe('own month with the dates still to come (FR-ATT-019)', () => {
  it('days end today; upcoming lists the rest of the month with weekly off, holiday and approved leave', async () => {
    const fs = await as(t, '01700000003');
    expect((await fs.post('/attendance/events', { clientId: randomUUID(), type: 'work_in', at: '2026-12-09T03:40:00Z', geo })).status).toBe(201);
    const r = await fs.get('/attendance/me/month?month=2026-12');
    expect(r.status).toBe(200);
    expectConforms('GET', '/attendance/me/month', 200, r.body);
    expect(r.body.today).toBe('2026-12-09');
    expect(r.body.days).toHaveLength(9);
    expect(r.body.days.at(-1)).toMatchObject({ businessDate: '2026-12-09', status: 'on_duty', lateMin: 40 });
    const up = r.body.upcoming as Upcoming[];
    expect(up).toHaveLength(22);
    expect(up[0]).toEqual({ businessDate: '2026-12-10', kind: 'working' });
    expect(up.find((d) => d.businessDate === '2026-12-11')!.kind).toBe('weekly_off'); // Friday
    expect(up.find((d) => d.businessDate === '2026-12-16')!.kind).toBe('holiday');
    expect(up.find((d) => d.businessDate === '2026-12-22')!.kind).toBe('leave');
    expect(up.at(-1)).toEqual({ businessDate: '2026-12-31', kind: 'working' });
    // only the caller's own leave: another staff member of the branch works on the 22nd
    const other = await (await as(t, '01700000004')).get('/attendance/me/month?month=2026-12');
    expect((other.body.upcoming as Upcoming[]).find((d) => d.businessDate === '2026-12-22')!.kind).toBe('working');
  });

  it('Dhaka midnight (18:00 UTC) moves the date from upcoming into days', async () => {
    t.clock.set('2026-12-09T17:59:00Z'); // 23:59 Dhaka on the 9th (signed in now: tokens follow the frozen clock)
    const fs = await as(t, '01700000003');
    const res = await fs.get('/attendance/me/month?month=2026-12');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const before = res.body;
    expect(before.today).toBe('2026-12-09');
    expect((before.upcoming as Upcoming[])[0]!.businessDate).toBe('2026-12-10');
    t.clock.set('2026-12-09T18:00:00Z'); // 00:00 Dhaka on the 10th
    const after = (await fs.get('/attendance/me/month?month=2026-12')).body;
    expectConforms('GET', '/attendance/me/month', 200, after);
    expect(after.today).toBe('2026-12-10');
    expect(after.days.at(-1).businessDate).toBe('2026-12-10');
    expect((after.upcoming as Upcoming[])[0]!.businessDate).toBe('2026-12-11');
    expect(after.upcoming).toHaveLength(21);
    t.clock.set('2026-12-09T04:00:00Z');
  });

  it('a past month has nothing to come; a future month is all upcoming', async () => {
    const fs = await as(t, '01700000003');
    const nov = (await fs.get('/attendance/me/month?month=2026-11')).body;
    expect(nov.days).toHaveLength(30);
    expect(nov.upcoming).toEqual([]);
    const jan = await fs.get('/attendance/me/month?month=2027-01');
    expectConforms('GET', '/attendance/me/month', 200, jan.body);
    expect(jan.body.days).toEqual([]);
    expect(jan.body.upcoming).toHaveLength(31);
    expect(jan.body.upcoming[0]).toEqual({ businessDate: '2027-01-01', kind: 'weekly_off' }); // a Friday
  });

  it('400 bad month, 401 without a token, 403 without attendance.record; an exempt user gets no dates', async () => {
    const fs = await as(t, '01700000003');
    expect((await fs.get('/attendance/me/month?month=2026-13')).status).toBe(400);
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/attendance/me/month?month=2026-12' })).statusCode).toBe(401);
    expect((await (await as(t, '01700000002')).get('/attendance/me/month?month=2026-12')).status).toBe(403);
    const sa = await (await as(t, '01700000001')).get('/attendance/me/month?month=2026-12');
    expect(sa.status).toBe(200); // super admin: every permission, exempt by default (FR-ATT-014)
    expectConforms('GET', '/attendance/me/month', 200, sa.body);
    expect(sa.body).toMatchObject({ days: [], upcoming: [], summary: null });
    expect(s.fs1.id).toBeTruthy();
  });
});
