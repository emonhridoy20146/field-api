import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { finalize } from '../../src/modules/attendance/service.js';
import { setSystem } from '../../src/modules/settings/index.js';

// 1.94.0 (owner report): days the server changes reach the phone through the sync entity `attendance_day`.
let t: TestApp;
let s: Seeded;
type Change = { entity: string; op: string; id: string; data?: { status?: string } };

/** Every attendance_day change the user's phone would pull from the start of the feed. */
const pulled = async (phone: string) => {
  const c = await as(t, phone);
  const out: Change[] = [];
  let cursor = 's_0';
  for (let i = 0; i < 20; i++) {
    const r = await c.get(`/sync/pull?cursor=${encodeURIComponent(cursor)}&limit=500`);
    expect(r.status).toBe(200);
    out.push(...(r.body.changes as Change[]).filter((x) => x.entity === 'attendance_day'));
    cursor = r.body.nextCursor;
    if (!r.body.hasMore) break;
  }
  return out;
};

beforeAll(async () => {
  t = await createTestApp({ now: '2026-11-15T08:00:00Z' }); // Sunday 14:00 Dhaka
  s = await seedBasics(t, { flagsOn: true });
  await setSystem('attendance.defaultShift', { start: '09:00', end: '17:00', weeklyOff: [5], lateGraceMin: 15, maxBreakMin: 60, breakWindows: [] });
});
afterAll(async () => t.close());

describe('attendance days in the phone feed (1.94.0)', () => {
  it('the nightly finalize sends the final day (a no-show is absent on the phone)', async () => {
    const key = `${s.fs1.id}:2026-11-15`;
    expect((await pulled('01700000003')).some((c) => c.id === key)).toBe(false);
    t.clock.set('2026-11-15T18:30:00Z'); // 00:30 Dhaka on the 16th
    await finalize('2026-11-15');
    const day = (await pulled('01700000003')).filter((c) => c.id === key).at(-1);
    expect(day).toMatchObject({ op: 'upsert', data: { status: 'absent' } });
    // only the person's own phone
    expect((await pulled('01700000004')).some((c) => c.id === key)).toBe(false);
  });

  it('an approved leave sends each of its days up to today', async () => {
    const fs = await as(t, '01700000004');
    const l = await fs.post('/leave-requests', { type: 'sick', from: '2026-11-15', to: '2026-11-17', reason: 'fever' });
    expect(l.status).toBe(201);
    const d = await (await as(t, '01700000002')).post(`/leave-requests/${l.body.id}/decision`, { decision: 'approve' });
    expect(d.status).toBe(200);
    const ids = (await pulled('01700000004')).map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining([`${s.fs2.id}:2026-11-15`, `${s.fs2.id}:2026-11-16`]));
    expect(ids).not.toContain(`${s.fs2.id}:2026-11-17`); // after today: /attendance/me/month `upcoming`
  });

  it('a holiday added or removed sends that day to the staff it applies to', async () => {
    const sa = await as(t, '01700000001');
    const h = await sa.post('/calendar/holidays', { date: '2026-11-14', name: { bn: 'ছুটি', en: 'Holiday' }, type: 'branch', branchIds: [s.branchA] });
    expect(h.status).toBe(201);
    const a = (await pulled('01700000003')).filter((c) => c.id === `${s.fs1.id}:2026-11-14`).at(-1);
    expect(a).toMatchObject({ op: 'upsert', data: { status: 'holiday' } });
    expect((await pulled('01700000005')).some((c) => c.id.endsWith(':2026-11-14'))).toBe(false); // branch B
    expect((await sa.delete(`/calendar/holidays/${h.body.id}`)).status).toBe(204);
    const b = (await pulled('01700000003')).filter((c) => c.id === `${s.fs1.id}:2026-11-14`).at(-1);
    expect(b?.data?.status).not.toBe('holiday');
  });

  it('my month says when the caller is exempt from attendance', async () => {
    const mine = await (await as(t, '01700000003')).get('/attendance/me/month?month=2026-11');
    expectConforms('GET', '/attendance/me/month', 200, mine.body);
    expect(mine.body.exempt).toBe(false);
    const sa = await (await as(t, '01700000001')).get('/attendance/me/month?month=2026-11');
    expect(sa.status).toBe(200);
    expectConforms('GET', '/attendance/me/month', 200, sa.body);
    expect(sa.body).toMatchObject({ exempt: true, days: [] });
  });
});
