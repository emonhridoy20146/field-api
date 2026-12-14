import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, client, createTestApp, fixture, login, seedBasics, PASSWORD, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { signWebhook } from '../../src/modules/erp-gateway/index.js';
import { clearSettingsCache, setSystem } from '../../src/modules/settings/index.js';
import { createSystemUser, type UserView } from '../../src/modules/users/index.js';
import { dispatchOutbox, OutboxModel } from '../../src/core/events/outbox.js';
import { HrCacheModel, HrPushModel } from '../../src/modules/hr/models/hr.model.js';
import { resendUnlinked } from '../../src/modules/hr/service.js';

// 1.59.0 (FR-HR-001..006, ADR-077): ERP HR attendance v2 + payroll v2 behind setting erp.hrSync.
const SECRET = 'test-webhook-secret-hr-000000000000000000'; // fake, test only
let t: TestApp;
let s: Seeded;
let nolink: UserView;
let seq = 5000;
const geo = { lat: 22.7, lng: 90.37, accuracyM: 8 };
const ev = (type: string, at: string) => ({ clientId: randomUUID(), type, at, geo });
const web = async (phone: string) => client(t.app, (await login(t.app, phone, { client: 'web', deviceId: `web-${phone}` })).accessToken);
const FS1 = '01700000003';
const SA = '01700000001';
const BM = '01700000002';
const NOLINK = '01700000031';

async function setting(key: string, value: unknown) {
  await setSystem(key, value);
  clearSettingsCache();
}

async function webhook(body: Record<string, unknown>) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(t.clock.now().getTime() / 1000));
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/v1/erp/webhook',
    headers: { 'content-type': 'application/json', 'x-field-timestamp': ts, 'x-field-signature': signWebhook(SECRET, ts, raw), 'x-field-event-id': String(body.id) },
    payload: raw,
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

const pending = async (type: string) => OutboxModel.countDocuments({ type, status: { $in: ['pending', 'processing'] } });

beforeAll(async () => {
  t = await createTestApp({ env: { ERP_WEBHOOK_SECRET: SECRET } }); // Sunday 2026-11-15 10:00 Dhaka
  s = await seedBasics(t);
  nolink = await createSystemUser({ name: { en: 'No Link', bn: 'No Link' }, phone: NOLINK, role: 'field_staff', branchIds: [s.branchA], employeeCode: 'FS031', password: PASSWORD });
  t.erp.hr.seedLaravel({
    days: fixture('hr.attendance-days.ok.json'),
    summary: fixture('hr.attendance-summary.ok.json'),
    shifts: fixture('hr.shifts.ok.json'),
    weeklyOffs: fixture('hr.weekly-offs.ok.json'),
    holidays: fixture('hr.holidays.ok.json'),
    rules: fixture('hr.employee-rules.ok.json'),
    plans: fixture('hr.off-day-plans.ok.json'),
    payroll: fixture('hr.payroll-lines.ok.json'),
    advances: fixture('hr.advances.ok.json'),
    targets: fixture('hr.employee-targets.ok.json'),
    performance: fixture('hr.employee-performance.ok.json'),
  });
});
afterAll(async () => t.close());

describe('erp.hrSync off (default): nothing changes', () => {
  it('attendance is not sent, ERP-only routes are 403 FEATURE_DISABLED, attendance reads fall back to FOS', async () => {
    const fs = await as(t, FS1);
    expect((await fs.post('/attendance/events', ev('work_in', '2026-11-15T03:00:00Z'))).status).toBe(201);
    expect(await pending('hr.push_day')).toBe(0);
    const pay = await fs.get('/me/payslips?month=2026-10');
    expect(pay.status).toBe(403);
    expect(pay.body).toMatchObject({ code: 'FEATURE_DISABLED', details: { feature: 'erp.hrSync' } });
    expectConforms('GET', '/me/payslips', 403, pay.body);
    for (const url of ['/hr/me/performance?month=2026-11', '/hr/me/off-day-plans?month=2026-11']) expect((await fs.get(url)).status).toBe(403);
    const att = await fs.get('/hr/me/attendance?month=2026-11');
    expect(att.status).toBe(200);
    expectConforms('GET', '/hr/me/attendance', 200, att.body);
    expect(att.body).toMatchObject({ source: 'local', reason: 'hr_sync_off', erpFetchedAt: null });
    expect(att.body.days.find((d: { businessDate: string }) => d.businessDate === '2026-11-15')).toMatchObject({ status: 'on_duty' });
    const sch = await fs.get('/hr/me/schedule?month=2026-11');
    expectConforms('GET', '/hr/me/schedule', 200, sch.body);
    expect(sch.body).toMatchObject({ source: 'local', shift: { scope: 'local' }, weeklyOffsScope: 'local' });
    // an ERP HR webhook is ignored while off
    expect((await webhook({ id: String(++seq), type: 'attendance.changed', employeeId: 7, branchId: 3 })).body.status).toBe('ignored');
    expect(t.erp.hr.calls.postEvents).toBe(0);
  });

  it('400 bad month, 401 without a token', async () => {
    const fs = await as(t, FS1);
    expect((await fs.get('/hr/me/attendance?month=2026-13')).status).toBe(400);
    expect((await fs.get('/hr/me/attendance')).status).toBe(400);
    expect((await client(t.app).get('/hr/me/attendance?month=2026-11')).status).toBe(401);
    expect((await client(t.app).get('/me/payslips?month=2026-11')).status).toBe(401);
  });
});

describe('FR-HR-001: attendance sent to the ERP through the outbox', () => {
  beforeAll(async () => setting('erp.hrSync', true));

  it('every event of the day once, in one batch, idempotent by clientId, with place and source', async () => {
    const fs = await as(t, FS1);
    const wi = ev('break_start', '2026-11-15T04:00:00Z');
    expect((await fs.post('/attendance/events', wi)).status).toBe(201);
    expect((await fs.post('/attendance/events', wi)).status).toBe(200); // replay
    expect(await pending('hr.push_day')).toBe(1); // one item per person and day
    await dispatchOutbox();
    // the work-in sent while the setting was off goes with the day too
    const sent = [...t.erp.hr.events.values()].filter((e) => e.erpEmployeeId === '7');
    expect(sent.map((e) => e.type).sort()).toEqual(['break_start', 'work_in']);
    expect(t.erp.hr.calls.postEvents).toBe(1); // both in one call
    expect(t.erp.hr.events.get(wi.clientId)).toMatchObject({ source: 'app', geo: { lat: 22.7, lng: 90.37, accuracyM: 8 }, selfieRef: null });
    expect(await HrPushModel.countDocuments({ userId: s.fs1.id, status: 'sent' })).toBe(2);
    // another event: only the new one is posted
    const before = t.erp.hr.events.size;
    await fs.post('/attendance/events', ev('break_end', '2026-11-15T04:10:00Z'));
    await dispatchOutbox();
    expect(t.erp.hr.calls.postEvents).toBe(2);
    expect(t.erp.hr.events.size).toBe(before + 1);
  });

  it('ERP down: the outbox retries; the event reaches the ERP later', async () => {
    const fs2 = await as(t, '01700000004');
    const e = ev('work_in', '2026-11-15T03:10:00Z');
    t.erp.hr.failNext('transient');
    await fs2.post('/attendance/events', e);
    await dispatchOutbox();
    expect(t.erp.hr.events.has(e.clientId)).toBe(false);
    expect(await pending('hr.push_day')).toBe(1);
    t.clock.advance(60_000);
    await dispatchOutbox();
    t.clock.advance(-60_000);
    expect(t.erp.hr.events.get(e.clientId)).toMatchObject({ erpEmployeeId: '8', type: 'work_in' });
  });

  it('a refusal is kept and shown on the data-quality page, not retried', async () => {
    const fsB = await as(t, '01700000005');
    t.erp.hr.failNext('reject');
    await fsB.post('/attendance/events', ev('work_in', '2026-11-15T03:20:00Z'));
    await dispatchOutbox();
    expect(await pending('hr.push_day')).toBe(0);
    const sa = await web(SA);
    const dq = await sa.get('/hr/data-quality');
    expect(dq.status).toBe(200);
    expectConforms('GET', '/hr/data-quality', 200, dq.body);
    expect(dq.body.problems[0]).toMatchObject({ kind: 'event', userId: s.fsB.id, status: 'rejected', code: 'VALIDATION_FAILED' });
  });

  it('no ERP employee: kept unlinked, listed in data quality, sent once linked', async () => {
    const me = await as(t, NOLINK);
    await me.post('/attendance/events', ev('work_in', '2026-11-15T03:30:00Z'));
    await dispatchOutbox();
    expect(await HrPushModel.countDocuments({ userId: nolink.id, status: 'unlinked' })).toBe(1);
    const bm = await web(BM);
    const dq = await bm.get(`/hr/data-quality?branchId=${s.branchA}`);
    expect(dq.body.hrSync).toBe(true);
    expect(dq.body.unlinked.find((u: { userId: string }) => u.userId === nolink.id)).toMatchObject({ employeeCode: 'FS031', waitingEvents: 1, oldestDate: '2026-11-15' });
    expect((await bm.get(`/hr/data-quality?branchId=${s.branchB}`)).status).toBe(404); // out of scope
    expect((await (await as(t, FS1)).get('/hr/data-quality')).status).toBe(403);
    const sa = await web(SA);
    expect((await sa.patch(`/users/${nolink.id}`, { erpEmployeeId: '31' })).status).toBe(200);
    expect(await resendUnlinked()).toBe(1);
    await dispatchOutbox();
    expect(await HrPushModel.countDocuments({ userId: nolink.id, status: 'sent' })).toBe(1);
    expect([...t.erp.hr.events.values()].some((e) => e.erpEmployeeId === '31')).toBe(true);
  });

  it('an admin correction goes to the ERP as first in / last out with the reason and the corrector\'s name', async () => {
    const bm = await web(BM);
    const r = await bm.post('/attendance/corrections', { userId: s.fs1.id, businessDate: '2026-11-14', type: 'work_out', at: '2026-11-14T12:00:00Z', reason: 'forgot to work out' });
    expect(r.status).toBe(201);
    expect(await pending('hr.push_correction')).toBe(1);
    await dispatchOutbox();
    const c = t.erp.hr.corrections.at(-1)!;
    expect(c).toMatchObject({ erpEmployeeId: '7', date: '2026-11-14', reason: 'forgot to work out', actorName: 'Manager A', firstIn: null });
    expect(c.lastOut?.toISOString()).toBe('2026-11-14T12:00:00.000Z');
    expect(await HrPushModel.findById(`correction:${r.body.eventId}`).lean()).toMatchObject({ status: 'sent' });
    // a payroll-locked day: the ERP refuses (409 LOCKED), FOS keeps it for the data-quality page
    t.erp.hr.lockedDays.add('7:2026-11-13');
    const l = await bm.post('/attendance/corrections', { userId: s.fs1.id, businessDate: '2026-11-13', type: 'work_in', at: '2026-11-13T04:00:00Z', reason: 'came on time' });
    await dispatchOutbox();
    expect(await HrPushModel.findById(`correction:${l.body.eventId}`).lean()).toMatchObject({ status: 'rejected', code: 'LOCKED' });
    expect((await (await web(SA)).get('/hr/data-quality')).body.problems[0]).toMatchObject({ kind: 'correction', code: 'LOCKED' });
  });
});

describe('FR-HR-002: attendance, schedule and rules from the ERP', () => {
  it('own month from the ERP; cached with erpFetchedAt; stale when the ERP is down; FOS fallback without a cache', async () => {
    const fs = await as(t, FS1);
    const r = await fs.get('/hr/me/attendance?month=2026-11');
    expect(r.status).toBe(200);
    expectConforms('GET', '/hr/me/attendance', 200, r.body);
    expect(r.body).toMatchObject({ source: 'erp', reason: null, stale: false, erpFetchedAt: t.clock.now().toISOString(), summary: { lateDeductionDays: 0.5, halfDays: 1, offDayDuties: 1, payableDays: 27.5, offDayDutyPayPoisha: 75_000 } });
    expect(r.body.days).toHaveLength(3);
    expect(r.body.days[1]).toMatchObject({ businessDate: '2026-11-13', status: 'half_day', lateKind: 'big', halfDay: true });
    // the correction sent in the test above is what the ERP now shows
    expect(r.body.days[2]).toMatchObject({ offDayDuty: true, corrected: true, locked: true, correction: { byName: 'Manager A', reason: 'forgot to work out' } });
    const reads = t.erp.hr.calls.reads;
    await fs.get('/hr/me/attendance?month=2026-11');
    expect(t.erp.hr.calls.reads).toBe(reads); // from the cache
    t.clock.advance(11 * 60_000);
    t.erp.hr.unavailable = true;
    const stale = await fs.get('/hr/me/attendance?month=2026-11');
    expect(stale.body).toMatchObject({ source: 'erp', stale: true });
    const none = await fs.get('/hr/me/attendance?month=2026-10');
    expect(none.body).toMatchObject({ source: 'local', reason: 'erp_unavailable' });
    expectConforms('GET', '/hr/me/attendance', 200, none.body);
    t.erp.hr.unavailable = false;
    t.clock.advance(-11 * 60_000);
    expect((await (await as(t, '01700000006')).get('/hr/me/attendance?month=2026-11')).status).toBe(403); // viewer: no attendance.record
  });

  it('admin view of one person: scope 404, permission 403', async () => {
    const bm = await web(BM);
    const r = await bm.get(`/hr/users/${s.fs1.id}/attendance?month=2026-11`);
    expect(r.status).toBe(200);
    expectConforms('GET', `/hr/users/${s.fs1.id}/attendance`, 200, r.body);
    expect(r.body.source).toBe('erp');
    expect((await bm.get(`/hr/users/${s.fsB.id}/attendance?month=2026-11`)).status).toBe(404);
    expect((await (await as(t, FS1)).get(`/hr/users/${s.fs1.id}/attendance?month=2026-11`)).status).toBe(403);
  });

  it('schedule: own ERP rule, else the branch rule; holidays of the person\'s branch only', async () => {
    const fs = await as(t, FS1);
    const r = await fs.get('/hr/me/schedule?month=2026-11');
    expectConforms('GET', '/hr/me/schedule', 200, r.body);
    expect(r.body).toMatchObject({ source: 'erp', shift: { scope: 'employee', start: '09:30', end: '18:30', graceMin: 5 }, weeklyOffs: [5, 6], weeklyOffsScope: 'employee', holidays: [{ date: '2026-11-20' }] });
    const fs2 = await as(t, '01700000004'); // employee 8, branch 3: the branch rules
    expect((await fs2.get('/hr/me/schedule?month=2026-11')).body).toMatchObject({ source: 'erp', shift: { scope: 'branch', start: '10:00' }, weeklyOffs: [5], weeklyOffsScope: 'branch' });
  });

  it('admin reads and sets a person\'s ERP rules (audited proxy)', async () => {
    const bm = await web(BM);
    const settings = await bm.get('/hr/settings?year=2026');
    expect(settings.status).toBe(200);
    expectConforms('GET', '/hr/settings', 200, settings.body);
    expect(settings.body.defaults).toEqual({ start: '09:00', end: '21:00', graceMin: 15 });
    expect(settings.body.shifts.map((x: { id: string }) => x.id)).toEqual(['2', '3', '4']);
    expect(settings.body.shifts[0]).toMatchObject({ scope: 'branch', erpBranchId: '3', branchId: s.branchA });
    const get = await bm.get(`/hr/users/${s.fs1.id}/rules`);
    expectConforms('GET', `/hr/users/${s.fs1.id}/rules`, 200, get.body);
    expect(get.body).toMatchObject({ shift: { scope: 'employee', start: '09:30' }, weeklyOffs: [5, 6], offDayDutyRate: '1.50', offDayDutyRateIsDefault: false });
    const clear = await bm.put(`/hr/users/${s.fs1.id}/rules`, { shift: null, weeklyOffs: [5, 5] });
    expect(clear.status).toBe(200);
    expectConforms('PUT', `/hr/users/${s.fs1.id}/rules`, 200, clear.body);
    expect(clear.body).toMatchObject({ shift: { scope: 'branch', start: '10:00' }, weeklyOffs: [5], weeklyOffsScope: 'employee' });
    const own = await bm.put(`/hr/users/${s.fs1.id}/rules`, { shift: { start: '08:00', end: '17:00', graceMin: 10 }, offDayDutyRate: '2.00' });
    expect(own.body).toMatchObject({ shift: { scope: 'employee', start: '08:00', graceMin: 10 }, offDayDutyRate: '2.00' });
    t.erp.hr.failNext('reject');
    const bad = await bm.put(`/hr/users/${s.fs1.id}/rules`, { weeklyOffs: [] });
    expect(bad.status).toBe(422);
    expect(bad.body.details).toMatchObject({ rule: 'ERP_REJECTED', erpCode: 'VALIDATION_FAILED' });
    expect((await bm.put(`/hr/users/${s.fs1.id}/rules`, {})).status).toBe(400);
    expect((await bm.put(`/hr/users/${s.fs1.id}/rules`, { shift: { start: '25:00', end: '18:00' } })).status).toBe(400);
    expect((await bm.put(`/hr/users/${s.fs1.id}/rules`, { weeklyOffs: [9] })).status).toBe(400);
    expect((await bm.put(`/hr/users/${s.fsB.id}/rules`, { weeklyOffs: [] })).status).toBe(404);
    expect((await (await as(t, FS1)).put(`/hr/users/${s.fs1.id}/rules`, { weeklyOffs: [] })).status).toBe(403);
    const unl = await (await web(SA)).get(`/hr/users/${s.sa.id}/rules`);
    expect(unl.status).toBe(409);
    expect(unl.body.details).toMatchObject({ reason: 'NOT_LINKED_TO_ERP' });
    const audit = await (await web(SA)).get('/audit?action=hr.rules_set');
    expect(audit.body.items?.length ?? audit.body.length).toBeGreaterThan(0);
  });
});

describe('FR-HR-003: off-day plans', () => {
  it('set from two days before until 12:00 Dhaka on the day; listed with the window', async () => {
    const fs = await as(t, FS1);
    const ok = await fs.put('/hr/me/off-day-plans/2026-11-16', { plan: 'work' });
    expect(ok.status).toBe(200);
    expectConforms('PUT', '/hr/me/off-day-plans/2026-11-16', 200, ok.body);
    expect(ok.body).toMatchObject({ date: '2026-11-16', plan: 'work', source: 'field', editable: true, closesAt: '2026-11-16T06:00:00.000Z' });
    expect((await fs.put('/hr/me/off-day-plans/2026-11-16', { plan: 'work', note: 'x' })).status).toBe(400);
    t.erp.hr.notOffDays.add('7:2026-11-17');
    const notOff = await fs.put('/hr/me/off-day-plans/2026-11-17', { plan: 'work' });
    expect(notOff.status).toBe(422);
    expect(notOff.body.details).toMatchObject({ rule: 'ERP_REJECTED', erpCode: 'NOT_OFF_DAY' });
    const today = await fs.put('/hr/me/off-day-plans/2026-11-15', { plan: 'off' }); // 10:00 Dhaka, before 12:00
    expect(today.status).toBe(200);
    const early = await fs.put('/hr/me/off-day-plans/2026-11-20', { plan: 'work' });
    expect(early.status).toBe(422);
    expect(early.body.details).toMatchObject({ rule: 'OFF_DAY_PLAN_WINDOW', opensAt: '2026-11-17T18:00:00.000Z' });
    expect((await fs.put('/hr/me/off-day-plans/2026-11-14', { plan: 'work' })).status).toBe(422); // past
    expect((await fs.put('/hr/me/off-day-plans/2026-11-16', { plan: 'maybe' })).status).toBe(400);
    const list = await fs.get('/hr/me/off-day-plans?month=2026-11');
    expectConforms('GET', '/hr/me/off-day-plans', 200, list.body);
    expect(list.body.items.map((p: { date: string }) => p.date)).toEqual(['2026-11-14', '2026-11-15', '2026-11-16']);
    expect(list.body.items[0]).toMatchObject({ plan: 'work', editable: false });
    const me = await as(t, '01700000006');
    expect((await me.put('/hr/me/off-day-plans/2026-11-16', { plan: 'work' })).status).toBe(403);
  });
});

describe('FR-HR-004: payslips and advances', () => {
  it('own payslip from the ERP payroll, advances outstanding; admin needs payroll.view and scope', async () => {
    const fs = await as(t, FS1);
    const r = await fs.get('/me/payslips?month=2026-10');
    expect(r.status).toBe(200);
    expectConforms('GET', '/me/payslips', 200, r.body);
    expect(r.body).toMatchObject({ linked: true, items: [{ month: '2026-10', status: 'finalized', netPoisha: 1_750_000, unpaidPoisha: 750_000 }], advances: { outstandingPoisha: 350_000, plannedNextDeductionPoisha: 100_000 } });
    expect(r.body.advances.items).toHaveLength(2);
    const nov = await fs.get('/me/payslips?month=2026-11'); // no payroll yet: the ERP answers 404, FOS shows none
    expect(nov.status).toBe(200);
    expect(nov.body.items).toEqual([]);
    const sa = await web(SA);
    const adm = await sa.get(`/users/${s.fs1.id}/payslips?month=2026-10`);
    expect(adm.status).toBe(200);
    expectConforms('GET', `/users/${s.fs1.id}/payslips`, 200, adm.body);
    expect((await sa.get(`/users/${s.sa.id}/payslips?month=2026-10`)).body).toMatchObject({ linked: false, items: [] });
    expect((await sa.get('/users/000000000000000000000000/payslips?month=2026-10')).status).toBe(404);
    expect((await (await web(BM)).get(`/users/${s.fs1.id}/payslips?month=2026-10`)).status).toBe(403);
    expect((await fs.get('/me/payslips?month=10-2026')).status).toBe(400);
    t.erp.hr.unavailable = true;
    expect((await fs.get('/me/payslips?month=2026-09')).status).toBe(503);
    t.erp.hr.unavailable = false;
  });
});

describe('FR-HR-013: team payroll in one call (1.99.0)', () => {
  it('everyone in scope with their payslips; payroll.view; branch scope; one person the ERP cannot answer does not hide the rest', async () => {
    const sa = await web(SA);
    const r = await sa.get(`/hr/payroll?month=2026-10&branchId=${s.branchA}`);
    expect(r.status).toBe(200);
    expectConforms('GET', '/hr/payroll', 200, r.body);
    const fs1 = r.body.items.find((i: { user: { id: string } }) => i.user.id === s.fs1.id);
    const one = await sa.get(`/users/${s.fs1.id}/payslips?month=2026-10`);
    const { user: _u, ...slips } = fs1;
    expect(slips).toEqual(one.body); // the same answer as the one-person route
    expect(fs1.user).toMatchObject({ employeeCode: 'FS014', role: 'field_staff' });
    expect(r.body.linked).toBe(r.body.items.filter((i: { linked: boolean }) => i.linked).length);
    expect(r.body.items.some((i: { user: { id: string } }) => i.user.id === s.fsB.id)).toBe(false);
    // ETag / 304
    const etag = r.headers.etag as string;
    expect(etag).toBeTruthy();
    expect((await sa.get(`/hr/payroll?month=2026-10&branchId=${s.branchA}`, { 'if-none-match': etag })).status).toBe(304);
    // a month nobody has cached while the ERP is down: 503 like the one-person route
    t.erp.hr.unavailable = true;
    expect((await sa.get('/hr/payroll?month=2026-08')).status).toBe(503);
    // cached people still come back, marked stale only if their read failed
    expect((await sa.get(`/hr/payroll?month=2026-10&branchId=${s.branchA}`)).status).toBe(200);
    t.erp.hr.unavailable = false;
    expect((await (await web(BM)).get('/hr/payroll?month=2026-10')).status).toBe(403);
    expect((await sa.get('/hr/payroll?month=2026-10&branchId=000000000000000000000000')).body.items).toEqual([]); // every branch is in a super admin's scope
    expect((await sa.get('/hr/payroll?month=10-2026')).status).toBe(400);
    expect((await client(t.app).get('/hr/payroll?month=2026-10')).status).toBe(401);
  });
});

describe('FR-HR-005: targets and performance', () => {
  it('own targets and achievement per branch; admin sets the totals (audited proxy)', async () => {
    const fs = await as(t, FS1);
    const r = await fs.get('/hr/me/performance?month=2026-11');
    expect(r.status).toBe(200);
    expectConforms('GET', '/hr/me/performance', 200, r.body);
    expect(r.body).toMatchObject({ salesTargetPoisha: 50_000_000, collectionTargetPoisha: 30_000_000, notes: 'festival month', salesPoisha: 12_500_000, collectionsPoisha: 12_345_678, salesAchievementPct: 25, collectionAchievementPct: 41.15 });
    expect(r.body.branches).toEqual([
      expect.objectContaining({ erpBranchId: '3', branchId: s.branchA, erpBranchName: 'Barishal', collectionsPoisha: 12_000_000 }),
      expect.objectContaining({ erpBranchId: '99', branchId: null, name: null }),
    ]);
    const bm = await web(BM);
    const put = await bm.put(`/hr/users/${s.fs1.id}/target`, { month: '2026-12', salesTargetPoisha: 100_000, collectionTargetPoisha: 50_000 });
    expect(put.status).toBe(200);
    expectConforms('PUT', `/hr/users/${s.fs1.id}/target`, 200, put.body);
    expect(put.body).toMatchObject({ month: '2026-12', salesTargetPoisha: 100_000, collectionTargetPoisha: 50_000, salesPoisha: 0 });
    expect((await bm.put(`/hr/users/${s.fs1.id}/target`, { month: '2026-12', salesTargetPoisha: 1 })).status).toBe(400);
    expect((await bm.put(`/hr/users/${s.fs1.id}/target`, { month: '2026-12', salesTargetPoisha: 1, collectionTargetPoisha: 1, branches: [] })).status).toBe(400);
    expect((await bm.put(`/hr/users/${s.fsB.id}/target`, { month: '2026-12', salesTargetPoisha: 1, collectionTargetPoisha: null })).status).toBe(404);
    expect((await fs.put(`/hr/users/${s.fs1.id}/target`, { month: '2026-12', salesTargetPoisha: 1, collectionTargetPoisha: null })).status).toBe(403);
    const removed = await bm.put(`/hr/users/${s.fs1.id}/target`, { month: '2026-12', salesTargetPoisha: null, collectionTargetPoisha: null });
    expect(removed.body).toMatchObject({ salesTargetPoisha: null, collectionTargetPoisha: null });
    const view = await bm.get(`/hr/users/${s.fs1.id}/performance?month=2026-11`);
    expectConforms('GET', `/hr/users/${s.fs1.id}/performance`, 200, view.body);
    expect(view.body.collectionsPoisha).toBe(12_345_678);
  });
});

describe('FR-HR-006: ERP webhooks refresh the caches and reach the phones', () => {
  it('attendance.changed: the month is read again and the phone gets an hr_month change', async () => {
    const fs = await as(t, FS1);
    const cursor = (await fs.get('/sync/pull?cursor=s_0')).body.nextCursor as string;
    expect((await fs.get('/hr/me/attendance?month=2026-11')).body.source).toBe('erp');
    expect(await HrCacheModel.exists({ _id: `att:${s.fs1.id}:2026-11` })).toBeTruthy();
    const day = t.erp.hr.days.get('7:2026-11-14')!;
    t.erp.hr.days.set('7:2026-11-14', { ...day, status: 'absent' });
    const w = await webhook({ id: String(++seq), type: 'attendance.changed', employeeId: 7, branchId: 3 });
    expect(w).toMatchObject({ status: 200, body: { status: 'applied' } });
    expect(await HrCacheModel.exists({ _id: `att:${s.fs1.id}:2026-11` })).toBeFalsy();
    const pull = await fs.get(`/sync/pull?cursor=${cursor}`);
    const ch = pull.body.changes.find((x: { entity: string; id: string }) => x.entity === 'hr_month' && x.id === `${s.fs1.id}:2026-11`);
    expect(ch?.data.source).toBe('erp');
    expect(ch?.data.days.find((d: { businessDate: string }) => d.businessDate === '2026-11-14').status).toBe('absent');
  });

  it('payroll.changed and hr_settings.changed', async () => {
    const fs = await as(t, FS1);
    const cursor = (await fs.get('/sync/pull?cursor=s_0')).body.nextCursor as string;
    expect(await HrCacheModel.exists({ _id: `pay:${s.fs1.id}:2026-10` })).toBeTruthy();
    expect((await webhook({ id: String(++seq), type: 'payroll.changed', employeeId: 7, branchId: 3 })).body.status).toBe('applied');
    expect(await HrCacheModel.exists({ _id: `pay:${s.fs1.id}:2026-10` })).toBeFalsy();
    // a branch's settings changed: everyone linked in that branch reloads their schedule
    expect((await webhook({ id: String(++seq), type: 'hr_settings.changed', branchId: 3 })).body.status).toBe('applied');
    const pull = await fs.get(`/sync/pull?cursor=${cursor}`);
    const entities = pull.body.changes.map((x: { entity: string }) => x.entity);
    expect(entities).toEqual(expect.arrayContaining(['payslip', 'hr_schedule']));
    const slip = pull.body.changes.find((x: { entity: string }) => x.entity === 'payslip');
    expect(slip.id).toBe(`${s.fs1.id}:2026-11`); // no month in the event: the current one
    expect(slip.data).toMatchObject({ month: '2026-11', linked: true });
    const fs2pull = await (await as(t, '01700000004')).get(`/sync/pull?cursor=${cursor}`);
    expect(fs2pull.body.changes.some((x: { entity: string }) => x.entity === 'hr_schedule')).toBe(true);
    // unknown employee or branch: nothing to do
    expect((await webhook({ id: String(++seq), type: 'attendance.changed', employeeId: 999, branchId: 3 })).body.status).toBe('ignored');
    expect((await webhook({ id: String(++seq), type: 'hr_settings.changed', branchId: 77 })).body.status).toBe('ignored');
  });
});
