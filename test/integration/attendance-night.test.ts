import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { autoClose, finalize } from '../../src/modules/attendance/service.js';
import { setSystem } from '../../src/modules/settings/index.js';

// What happens around Dhaka midnight (18:00 UTC) to a day that is still open, and to a no-show.
let t: TestApp;
let s: Seeded;
const absences: { userId: string; businessDate: string }[] = [];
const closed: string[] = [];

beforeAll(async () => {
  t = await createTestApp({ now: '2026-11-15T08:00:00Z' }); // Sunday 14:00 Dhaka
  s = await seedBasics(t, { flagsOn: true });
  await setSystem('attendance.defaultShift', { start: '13:00', end: '22:00', weeklyOff: [5], lateGraceMin: 15, maxBreakMin: 60, breakWindows: [] });
  t.ctx.bus.on('attendance.absent', (p) => void absences.push({ userId: p.userId as string, businessDate: p.businessDate as string }));
  t.ctx.bus.on('attendance.auto_closed', (p) => void closed.push(p.userId as string));
});
afterAll(async () => t.close());

describe('a day still open after Dhaka midnight', () => {
  it('is auto-closed at shift end + 3 h although the nightly finalize recomputed it first', async () => {
    const fs = await as(t, '01700000003');
    const r = await fs.post('/attendance/events', { clientId: randomUUID(), type: 'work_in', at: '2026-11-15T08:00:00Z', geo: { lat: 22.7, lng: 90.37, accuracyM: 8 } });
    expect(r.status).toBe(201);

    t.clock.set('2026-11-15T16:30:00Z'); // 22:30 Dhaka: the manager looks at the day; fs2 never came
    const bm = await as(t, '01700000002');
    const seen = await bm.get(`/attendance/days?from=2026-11-15&to=2026-11-15&userId=${s.fs2.id}`);
    expect(seen.body[0].status).toBe('absent');

    t.clock.set('2026-11-15T18:20:00Z'); // 00:20 Dhaka on the 16th: finalize runs before the 01:00 close time
    expect(await autoClose()).toBe(0);
    await finalize();
    t.clock.set('2026-11-15T19:05:00Z'); // 01:05 Dhaka
    expect(await autoClose()).toBe(1);
    expect(closed).toEqual([s.fs1.id]);
    expect(await autoClose()).toBe(0);
    const d = await (await as(t, '01700000002')).get(`/attendance/days?from=2026-11-15&to=2026-11-15&userId=${s.fs1.id}`);
    expect(d.body[0]).toMatchObject({ autoClosed: true, lastOut: '2026-11-15T19:00:00.000Z' });
    expect(d.body[0].flags).toContain('auto_closed');
    // 14:00 to 01:00 with the system work-out, not "until whenever someone looked"
    expect(d.body[0].dutyMin).toBe(11 * 60);
  });

  it('tells the office about a no-show once, even when the day was already stored as absent by a read', () => {
    expect(absences.filter((a) => a.userId === s.fs2.id)).toEqual([{ userId: s.fs2.id, businessDate: '2026-11-15' }]);
  });

  it('a second finalize of the same date tells nobody again', async () => {
    const before = absences.length;
    expect(await finalize('2026-11-15')).toBe(0);
    expect(absences).toHaveLength(before);
  });
});

describe('a late shift that runs past Dhaka midnight (shift 13:00–22:00, open until 01:00)', () => {
  const geo = { lat: 22.7, lng: 90.37, accuracyM: 8 };
  it('stays on duty after 00:00, its work-out closes the day it started, and it is off duty after the auto-close time', async () => {
    const { isOnDuty, dutyWindows } = await import('../../src/modules/attendance/service.js');
    const { dutyStateAt } = await import('../../src/modules/attendance/domain/day.js');
    t.clock.set('2026-11-17T08:00:00Z'); // Tuesday 14:00 Dhaka
    const fs = await as(t, '01700000003');
    expect((await fs.post('/attendance/events', { clientId: randomUUID(), type: 'work_in', at: '2026-11-17T08:00:00Z', geo })).status).toBe(201);

    t.clock.set('2026-11-17T18:10:00Z'); // 00:10 Dhaka on the 18th: still working
    const at = t.clock.now();
    expect(await isOnDuty(s.fs1.id, at)).toBe(true);
    expect(dutyStateAt(await dutyWindows(s.fs1.id, at, at), at)).toBe('on_duty');
    // a colleague who never came is not on duty
    expect(await isOnDuty(s.fs2.id, at)).toBe(false);

    // work-out at 00:20: filed under the 17th, the day it ends
    const again = await as(t, '01700000003');
    const out = await again.post('/attendance/events', { clientId: randomUUID(), type: 'work_out', at: '2026-11-17T18:20:00Z', geo });
    expect(out.status).toBe(201);
    expect(out.body).toMatchObject({ businessDate: '2026-11-17', lastOut: '2026-11-17T18:20:00.000Z' });
    expect(out.body.flags ?? []).not.toContain('invalid_sequence');
    expect(await isOnDuty(s.fs1.id, new Date('2026-11-17T18:25:00Z'))).toBe(false);
    const bm = await as(t, '01700000002');
    const days = await bm.get(`/attendance/days?from=2026-11-17&to=2026-11-18&userId=${s.fs1.id}`);
    expect(days.body[0]).toMatchObject({ businessDate: '2026-11-17', dutyMin: 10 * 60 + 20 });
    expect(days.body[1]).toMatchObject({ businessDate: '2026-11-18', status: 'not_started', firstIn: null });
  });

  it('without a work-out the day stops counting as duty at its auto-close time, and a new work-in starts the new day', async () => {
    const { isOnDuty } = await import('../../src/modules/attendance/service.js');
    t.clock.set('2026-11-18T08:00:00Z'); // Wednesday 14:00 Dhaka
    const fs = await as(t, '01700000004');
    await fs.post('/attendance/events', { clientId: randomUUID(), type: 'work_in', at: '2026-11-18T08:00:00Z', geo });
    expect(await isOnDuty(s.fs2.id, new Date('2026-11-18T18:59:00Z'))).toBe(true); // 00:59
    expect(await isOnDuty(s.fs2.id, new Date('2026-11-18T19:01:00Z'))).toBe(false); // 01:01, past shift end + 3 h
    t.clock.set('2026-11-19T07:00:00Z');
    const next = await (await as(t, '01700000004')).post('/attendance/events', { clientId: randomUUID(), type: 'work_in', at: '2026-11-19T07:00:00Z', geo });
    expect(next.body.businessDate).toBe('2026-11-19');
  });
});
