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
