import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, client, createTestApp, fixture, login, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { clearSettingsCache, setSystem } from '../../src/modules/settings/index.js';
import { dispatchOutbox, OutboxModel } from '../../src/core/events/outbox.js';
import { ChangeModel } from '../../src/core/changefeed/index.js';
import { AuditLogModel } from '../../src/modules/audit/models/audit-log.model.js';
import { AttendanceEventModel } from '../../src/modules/attendance/models/attendance.model.js';
import { HrPushModel } from '../../src/modules/hr/models/hr.model.js';

// 1.60.0 (FR-ATT-017, ADR-079): a super admin overrides a staff member's attendance day.
let t: TestApp;
let s: Seeded;
let absent0 = 0; // absent days of November before any override (days without a work-in)
const geo = { lat: 22.7, lng: 90.37, accuracyM: 8 };
const ev = (type: string, at: string) => ({ clientId: randomUUID(), type, at, geo });
const web = async (phone: string) => client(t.app, (await login(t.app, phone, { client: 'web', deviceId: `web-${phone}` })).accessToken);
const SA = '01700000001';
const BM = '01700000002';
const FS1 = '01700000003';
const PAST = '2026-11-12'; // Thursday; the clock is Sunday 2026-11-15 10:00 Dhaka
const url = (userId: string, date: string) => `/attendance/days/${userId}/${date}/override`;
type Row = { userId: string; present: number; late: number; absent: number; leave: number; smallLateCount: number; manualHalfDays: number; lateDeductionDays: number };

async function setting(key: string, value: unknown) {
  await setSystem(key, value);
  clearSettingsCache();
}
async function rowOf(userId: string): Promise<Row> {
  const r = await (await web(SA)).get('/attendance/summary?month=2026-11');
  expect(r.status).toBe(200);
  return (r.body.items as Row[]).find((x) => x.userId === userId)!;
}

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t);
  await setSystem('attendance.defaultShift', { start: '09:00', end: '18:00', weeklyOff: [5], lateGraceMin: 15, maxBreakMin: 60, breakWindows: [] });
  t.erp.hr.seedLaravel({ days: fixture('hr.attendance-days.ok.json'), summary: fixture('hr.attendance-summary.ok.json') });
  // A late check-in on a past day (09:40 Dhaka, a small late) and a normal one today.
  const fs = await as(t, FS1);
  expect((await fs.post('/attendance/events', ev('work_in', '2026-11-12T03:40:00Z'))).status).toBe(201);
  expect((await fs.post('/attendance/events', ev('work_out', '2026-11-12T12:00:00Z'))).status).toBe(201);
  expect((await fs.post('/attendance/events', ev('work_in', '2026-11-15T03:00:00Z'))).status).toBe(201);
});
afterAll(async () => t.close());

describe('PUT /attendance/days/{userId}/{date}/override (erp.hrSync off)', () => {
  it('401 without a token; 403 without attendance.override (branch manager, field staff)', async () => {
    const body = { status: 'absent', reason: 'not in the office' };
    expect((await client(t.app).put(url(s.fs1.id, PAST), body)).status).toBe(401);
    const bm = await (await web(BM)).put(url(s.fs1.id, PAST), body);
    expect(bm.status).toBe(403);
    expect(bm.body.details.permission).toBe('attendance.override');
    expectConforms('PUT', '/attendance/days/{userId}/{date}/override', 403, bm.body);
    expect((await (await as(t, FS1)).put(url(s.fs2.id, PAST), body)).status).toBe(403);
    expect((await (await web(BM)).get(url(s.fs1.id, PAST))).status).toBe(403);
  });

  it('400 bad body or date; 404 unknown or exempt person; 422 future date', async () => {
    const sa = await web(SA);
    for (const body of [{ status: 'absent', reason: 'abc' }, { status: 'sick', reason: 'not in the office' }, { status: 'absent' }, { status: 'absent', reason: 'not in the office', userId: s.fs2.id }])
      expect((await sa.put(url(s.fs1.id, PAST), body)).status).toBe(400);
    const badDate = await sa.put(url(s.fs1.id, '2026-11-31'), { status: 'absent', reason: 'not in the office' });
    expect(badDate.status).toBe(400);
    expectConforms('PUT', '/attendance/days/{userId}/{date}/override', 400, badDate.body);
    expect((await sa.put(url('674000000000000000000000', PAST), { status: 'absent', reason: 'not in the office' })).status).toBe(404);
    expect((await sa.put(url(s.sa.id, PAST), { status: 'absent', reason: 'not in the office' })).status).toBe(404); // exempt (FR-ATT-014)
    const future = await sa.put(url(s.fs1.id, '2026-11-16'), { status: 'absent', reason: 'not in the office' });
    expect(future.status).toBe(422);
    expect(future.body.details.rule).toBe('FUTURE_DATE');
    expectConforms('PUT', '/attendance/days/{userId}/{date}/override', 422, future.body);
  });

  it('past day: absent over a late check-in clears the late and the present count; events, audit, notification, change feed', async () => {
    const before = await rowOf(s.fs1.id);
    absent0 = before.absent;
    expect(before).toMatchObject({ present: 2, late: 1, smallLateCount: 1 });
    const sa = await web(SA);
    const reason = 'অফিসে ছিল না, ফোন থেকে হাজিরা দিয়েছে';
    const r = await sa.put(url(s.fs1.id, PAST), { status: 'absent', reason });
    expect(r.status).toBe(200);
    expectConforms('PUT', '/attendance/days/{userId}/{date}/override', 200, r.body);
    expect(r.body).toMatchObject({
      status: 'absent',
      lateMin: 0,
      lateKind: 'none',
      countedPresent: false,
      firstIn: '2026-11-12T03:40:00.000Z', // the punches stay as evidence
      override: { status: 'absent', reason, byName: 'Owner', at: t.clock.now().toISOString() },
      overrideHistory: [{ from: null, to: 'absent', reason, byName: 'Owner' }],
      erpSync: null,
    });
    expect(r.body.flags).toContain('overridden');
    expect(await rowOf(s.fs1.id)).toMatchObject({ present: 1, late: 0, smallLateCount: 0, absent: absent0 + 1 });
    // the events are untouched and show the day's override
    expect(await AttendanceEventModel.countDocuments({ userId: s.fs1.id, businessDate: PAST, replacedBy: null })).toBe(2);
    const evs = await sa.get(`/attendance/events?userId=${s.fs1.id}&date=${PAST}`);
    expectConforms('GET', '/attendance/events', 200, evs.body);
    expect(evs.body.map((e: { override: { status: string } }) => e.override.status)).toEqual(['absent', 'absent']);
    // audit, in the same transaction
    const a = await AuditLogModel.findOne({ action: 'attendance.override', entityId: `${s.fs1.id}:${PAST}` }).lean();
    expect(a).toMatchObject({ reason, before: { status: 'late', override: null }, after: { override: 'absent' } });
    // the staff member is told (stored + push) and the phone reloads the day
    const fs = await as(t, FS1);
    const n = (await fs.get('/notifications')).body.items.find((i: { type: string }) => i.type === 'attendance.overridden');
    expect(n).toMatchObject({ data: { businessDate: PAST, status: 'absent' }, body: { bn: `আপনার ${PAST} এর হাজিরা অ্যাডমিন অনুপস্থিত করেছেন: ${reason}` } });
    expect(await ChangeModel.findOne({ entity: 'attendance_day', entityId: `${s.fs1.id}:${PAST}` }).lean()).not.toBeNull();
    // the staff's own month follows
    const month = await fs.get('/attendance/me/month?month=2026-11');
    expectConforms('GET', '/attendance/me/month', 200, month.body);
    expect(month.body.days.find((d: { businessDate: string }) => d.businessDate === PAST)).toMatchObject({ status: 'absent', override: { status: 'absent' } });
    expect(month.body.summary).toMatchObject({ absent: absent0 + 1, smallLateCount: 0 });
    // the same status and reason again changes nothing
    const again = await sa.put(url(s.fs1.id, PAST), { status: 'absent', reason });
    expect(again.status).toBe(200);
    expect(again.body.overrideHistory).toHaveLength(1);
    expect(await AuditLogModel.countDocuments({ action: 'attendance.override' })).toBe(1);
  });

  it('half day, leave, then auto removes it: counts recomputed, history kept, GET history', async () => {
    const sa = await web(SA);
    const half = await sa.put(url(s.fs1.id, PAST), { status: 'half_day', reason: 'left at lunch time' });
    expect(half.body).toMatchObject({ status: 'present', halfDay: true, lateKind: 'none', countedPresent: true, override: { status: 'half_day' } });
    expect(await rowOf(s.fs1.id)).toMatchObject({ present: 2, absent: absent0, manualHalfDays: 1, smallLateCount: 0, lateDeductionDays: 0 });
    const leave = await sa.put(url(s.fs1.id, PAST), { status: 'leave', reason: 'sick, told the manager' });
    expect(leave.body).toMatchObject({ status: 'leave', lateMin: 0, halfDay: false });
    expect(await rowOf(s.fs1.id)).toMatchObject({ leave: 1, manualHalfDays: 0 });
    const auto = await sa.put(url(s.fs1.id, PAST), { status: 'auto', reason: 'set by mistake' });
    expect(auto.status).toBe(200);
    expect(auto.body).toMatchObject({ status: 'late', lateMin: 40, lateKind: 'small', countedPresent: true, override: null });
    expect(auto.body.flags).not.toContain('overridden');
    expect(await rowOf(s.fs1.id)).toMatchObject({ present: 2, late: 1, smallLateCount: 1, absent: absent0, leave: 0 });
    // auto without an override changes nothing
    expect((await sa.put(url(s.fs1.id, PAST), { status: 'auto', reason: 'set by mistake' })).body.overrideHistory).toHaveLength(4);
    const h = await sa.get(url(s.fs1.id, PAST));
    expect(h.status).toBe(200);
    expectConforms('GET', '/attendance/days/{userId}/{date}/override', 200, h.body);
    expect(h.body).toMatchObject({ userId: s.fs1.id, businessDate: PAST, override: null, erpSync: null });
    expect(h.body.items.map((i: { from: string | null; to: string }) => [i.from, i.to])).toEqual([
      [null, 'absent'],
      ['absent', 'half_day'],
      ['half_day', 'leave'],
      ['leave', 'auto'],
    ]);
    expect((await sa.get(url(s.fs1.id, 'nope'))).status).toBe(400);
  });

  it('today: absent while on duty; dashboard counts follow; another branch is 404 for a manager given the permission', async () => {
    const sa = await web(SA);
    const today = '2026-11-15';
    const r = await sa.put(url(s.fs1.id, today), { status: 'absent', reason: 'phone given to a friend' });
    expect(r.body).toMatchObject({ status: 'absent', countedPresent: false });
    const days = await sa.get(`/attendance/days?from=${today}&to=${today}&userId=${s.fs1.id}`);
    expectConforms('GET', '/attendance/days', 200, days.body);
    expect(days.body[0]).toMatchObject({ status: 'absent', override: { status: 'absent' } });
    expect((await sa.put(`/rbac/overrides/user/${s.bm.id}`, { changes: [{ key: 'attendance.override', effect: 'allow' }], reason: 'let BM override' })).status).toBe(200);
    const bm = await web(BM);
    expect((await bm.put(url(s.fsB.id, today), { status: 'absent', reason: 'not in the office' })).status).toBe(404);
    expect((await bm.get(url(s.fsB.id, today))).status).toBe(404);
    expect((await bm.put(url(s.fs1.id, today), { status: 'auto', reason: 'he was there after all' })).body).toMatchObject({ status: 'on_duty', override: null });
  });
});

describe('ERP forward (erp.hrSync on)', () => {
  beforeAll(async () => setting('erp.hrSync', true));
  const pendingOverrides = async () => OutboxModel.countDocuments({ type: 'hr.push_override', status: { $in: ['pending', 'processing'] } });

  it('forwarded through the outbox with the admin name; erpSync pending → synced; leave mapped by the mapper', async () => {
    const sa = await web(SA);
    const r = await sa.put(url(s.fs1.id, PAST), { status: 'leave', reason: 'sick, told the manager' });
    expect(r.status).toBe(200);
    expect(r.body.erpSync).toMatchObject({ state: 'pending', code: null });
    expect(await pendingOverrides()).toBe(1);
    await dispatchOutbox();
    expect(t.erp.hr.overrides.at(-1)).toEqual({ erpEmployeeId: '7', date: PAST, status: 'leave', reason: 'sick, told the manager', actorName: 'Owner' });
    const h = await sa.get(url(s.fs1.id, PAST));
    expect(h.body.erpSync).toMatchObject({ state: 'synced', code: null });
    expect(await HrPushModel.countDocuments({ kind: 'override', status: 'sent' })).toBe(1);
  });

  it('only the latest change of a day is sent', async () => {
    const sa = await web(SA);
    const calls = t.erp.hr.calls.override;
    await sa.put(url(s.fs1.id, PAST), { status: 'absent', reason: 'not in the office' });
    await sa.put(url(s.fs1.id, PAST), { status: 'present', reason: 'was in the field' });
    await dispatchOutbox();
    expect(t.erp.hr.calls.override).toBe(calls + 1);
    expect(t.erp.hr.overrides.at(-1)).toMatchObject({ status: 'present', reason: 'was in the field' });
    expect((await sa.get(url(s.fs1.id, PAST))).body.erpSync.state).toBe('synced');
  });

  it('an ERP refusal shows on the day (refused) and on the data-quality page', async () => {
    const sa = await web(SA);
    t.erp.hr.failNext('reject');
    await sa.put(url(s.fs1.id, PAST), { status: 'half_day', reason: 'left at lunch time' });
    await dispatchOutbox();
    expect(await pendingOverrides()).toBe(0);
    const day = await sa.get(`/attendance/days?from=${PAST}&to=${PAST}&userId=${s.fs1.id}`);
    expect(day.body[0].erpSync).toMatchObject({ state: 'refused', code: 'VALIDATION_FAILED' });
    const dq = await sa.get('/hr/data-quality');
    expectConforms('GET', '/hr/data-quality', 200, dq.body);
    expect(dq.body.problems[0]).toMatchObject({ kind: 'override', userId: s.fs1.id, businessDate: PAST, status: 'rejected', code: 'VALIDATION_FAILED' });
  });

  it('a payroll-locked ERP day: 409 LOCKED, nothing stored', async () => {
    const sa = await web(SA);
    const r = await sa.put(url(s.fs1.id, '2026-11-14'), { status: 'absent', reason: 'not in the office' }); // locked in the ERP fixture
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'INVALID_STATE', details: { reason: 'LOCKED' } });
    expectConforms('PUT', '/attendance/days/{userId}/{date}/override', 409, r.body);
    expect((await sa.get(url(s.fs1.id, '2026-11-14'))).body.items).toHaveLength(0);
    // locked after it was stored: the ERP refuses it later and the day says so
    const calls = t.erp.hr.calls.override;
    await sa.put(url(s.fs2.id, PAST), { status: 'absent', reason: 'not in the office' });
    t.erp.hr.lockedDays.add(`8:${PAST}`);
    await dispatchOutbox();
    expect(t.erp.hr.calls.override).toBe(calls + 1);
    expect((await sa.get(url(s.fs2.id, PAST))).body.erpSync).toMatchObject({ state: 'refused', code: 'LOCKED' });
  });
});
