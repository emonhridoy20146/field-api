import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging } from '../../src/modules/microfinance/index.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

let t: TestApp;
const PW = 'Mf-Test-Pass-1';
const MF = (p: string) => `/api/v1/mf${p}`;
let sa: ReturnType<typeof client>;
let bm: ReturnType<typeof client>;
let fsA: ReturnType<typeof client>;
let branchA = '';
const login = async (phone: string, password = PW, deviceId?: string) => {
  const r = await t.app.inject({ method: 'POST', url: MF('/auth/login'), payload: { login: phone, password, ...(deviceId ? { deviceId } : {}) } });
  return r;
};

beforeAll(async () => {
  t = await createTestApp({ now: '2026-11-15T04:00:00Z', env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
  await seedBasics(t);
  await setFlagSystem('module.microfinance', true);
  const seeded = await seedMfStaging(PW);
  [branchA] = seeded.branches as [string, string];
  const tok = async (phone: string, dev?: string) => client(t.app, (await login(phone, PW, dev)).json().accessToken);
  sa = await tok('01700000101');
  await sa.post(MF('/auth/password/change'), { current: PW, next: 'Mf-New-Pass-22' });
  sa = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
  // new staff in branch A only, a manager in B, a viewer: created fresh so the first-login rule is out of the way
  const mk = async (phone: string, role: string, branchIds: string[], code: string) => {
    const r = await sa.post(MF('/users'), { name: { bn: code }, phone, role, branchIds, employeeCode: code });
    const pw = r.body.temporaryPassword as string;
    const dev = `dev-${code}`;
    const first = await login(phone, pw, dev);
    if (first.statusCode === 403) {
      const pending = (await sa.get(MF('/devices?status=pending'))).body.items.find((d: { userId: string }) => d.userId === r.body.user.id);
      await sa.post(MF(`/devices/${pending.id}/approve`));
    }
    const l = (await login(phone, pw, dev)).json();
    const c = client(t.app, l.accessToken);
    await c.post(MF('/auth/password/change'), { current: pw, next: 'Mf-Staff-Pass-9' });
    return client(t.app, (await login(phone, 'Mf-Staff-Pass-9', dev)).json().accessToken);
  };
  fsA = await mk('01700000301', 'mf_field_staff', [branchA], 'FSA');
  bm = await mk('01700000303', 'mf_branch_manager', [branchA], 'BMA');
  await sa.put(MF('/feature-flags/mf.module.customers'), { enabled: true, reason: 'test' });
  await sa.put(MF('/feature-flags/mf.module.collections'), { enabled: true, reason: 'test' });
  await sa.put(MF('/feature-flags/mf.module.attendance'), { enabled: true, reason: 'test' });
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});




const relogin = async () => {
  fsA = client(t.app, (await login('01700000301', 'Mf-Staff-Pass-9', 'dev-FSA')).json().accessToken);
  bm = client(t.app, (await login('01700000303', 'Mf-Staff-Pass-9', 'dev-BMA')).json().accessToken);
  sa = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
};
const geo = { lat: 22.7, lng: 90.35, accuracyM: 8, mock: false, at: '2026-11-15T04:00:00Z' };
const ev = (type: string, at: string, over: Record<string, unknown> = {}) => ({ clientId: randomUUID(), type, at, deviceTime: at, mock: false, geo, ...over });
const today = async () => (await fsA.get(MF('/attendance/me/today'))).body;

describe('MF-6a: attendance', () => {
  it('work-in on time: present; replay returns the same event; same key with another time is IDEMPOTENCY_MISMATCH', async () => {
    const b = ev('work_in', '2026-11-15T03:05:00Z'); // 09:05 Dhaka, shift 09:00 + 15
    const r = await fsA.post(MF('/attendance/events'), b);
    expect(r.status).toBe(201);
    expect(r.body.flags).toEqual([]);
    expect((await fsA.post(MF('/attendance/events'), b)).status).toBe(200);
    expect((await fsA.post(MF('/attendance/events'), { ...b, at: '2026-11-15T03:06:00Z' })).status).toBe(409);
    const d = await today();
    expect([d.status, d.late, d.events.length]).toEqual(['present', false, 1]);
  });

  it('breaks are measured; an over-limit break is reported; the order is a state machine that flags, never refuses', async () => {
    expect((await fsA.post(MF('/attendance/events'), ev('break_start', '2026-11-15T06:00:00Z'))).status).toBe(201);
    expect((await fsA.post(MF('/attendance/events'), ev('break_end', '2026-11-15T07:15:00Z'))).status).toBe(201); // 75 min
    const dup = await fsA.post(MF('/attendance/events'), ev('break_end', '2026-11-15T07:20:00Z'));
    expect(dup.status).toBe(201);
    expect(dup.body.flags).toEqual(expect.arrayContaining(['duplicate']));
    const d = await today();
    expect([d.breakMin, d.overBreakMin]).toEqual([75, 15]);
    expect((await fsA.post(MF('/attendance/events'), ev('work_out', '2026-11-15T11:00:00Z', { geo: undefined }))).body.flags).toContain('no_location');
  });

  it('flags a mock location; unknown type is 400', async () => {
    expect((await fsA.post(MF('/attendance/events'), ev('work_in', '2026-11-16T03:00:00Z', { mock: true }))).body.flags).toContain('mock_location');
    expect((await fsA.post(MF('/attendance/events'), ev('lunch', '2026-11-16T03:00:00Z'))).status).toBe(400);
  });

  it('late, absent, Friday off and a holiday come out right in the month', async () => {
    await fsA.post(MF('/attendance/events'), ev('work_in', '2026-11-10T04:00:00Z')); // 10:00 on a Tuesday: late by 45
    t.clock.set('2026-11-20T04:00:00Z');
    await relogin();
    expect((await sa.post(MF('/holidays'), { date: '2026-11-17', name: { bn: 'ছুটি' } })).status).toBeLessThan(300);
    const m = (await fsA.get(MF('/attendance/me/month?month=2026-11'))).body.items as { date: string; status: string; lateMin: number }[];
    const by = (d: string) => m.find((x) => x.date === d)!;
    expect([by('2026-11-10').status, by('2026-11-10').lateMin]).toEqual(['late', 45]);
    expect(by('2026-11-13').status).toBe('off'); // Friday
    expect(by('2026-11-17').status).toBe('holiday');
    expect(by('2026-11-12').status).toBe('absent');
    expect(by('2026-11-15').status).toBe('present');
  });

  it('a person can have their own shift and weekly off days; blank follows the branch', async () => {
    const shift = (await sa.post(MF('/shifts'), { name: { bn: 'সকালের শিফট' }, startTime: '07:00', endTime: '15:00', graceMin: 10, breakMin: 45 })).body;
    expect(shift.id).toBeTruthy();
    const staff = (await sa.get(MF('/users?q=FSA'))).body.items[0];
    expect([staff.shiftId, staff.weeklyOffDays]).toEqual([null, null]); // follows the branch
    // an unknown shift or a bad day name is refused
    expect((await sa.patch(MF(`/users/${staff.id}`), { shiftId: '64b000000000000000000000' })).status).toBe(400);
    expect((await sa.patch(MF(`/users/${staff.id}`), { weeklyOffDays: ['funday'] })).status).toBe(400);
    const set = await sa.patch(MF(`/users/${staff.id}`), { shiftId: shift.id, weeklyOffDays: ['sat', 'sun'] });
    expect(set.status).toBe(200);
    expect([set.body.shiftId, set.body.weeklyOffDays]).toEqual([shift.id, ['sat', 'sun']]);
    // 2026-11-13 is a Friday: not off for this person any more; 2026-11-14 (Saturday) is
    const m = (await fsA.get(MF('/attendance/me/month?month=2026-11'))).body.items as { date: string; status: string }[];
    expect(m.find((x) => x.date === '2026-11-14')!.status).toBe('off');
    expect(m.find((x) => x.date === '2026-11-13')!.status).not.toBe('off');
    // the work-in at 10:00 is now late by 170 minutes of the 07:00 shift (grace 10)
    expect((await fsA.get(MF('/attendance/me/month?month=2026-11'))).body.items.find((x: { date: string }) => x.date === '2026-11-10').lateMin).toBe(170);
    // blank again = the branch
    const back = await sa.patch(MF(`/users/${staff.id}`), { shiftId: null, weeklyOffDays: null });
    expect([back.body.shiftId, back.body.weeklyOffDays]).toEqual([null, null]);
  });

  it('a manager overrides a day and corrects an event with a reason; the staff sees the override', async () => {
    expect((await bm.put(MF('/attendance/days/' + (await userId()) + '/2026-11-12/override'), { status: 'present', reason: 'x' })).status).toBe(400);
    const o = await bm.put(MF('/attendance/days/' + (await userId()) + '/2026-11-12/override'), { status: 'present', reason: 'visited by the manager' });
    expect(o.body.status).toBe('present');
    expect(o.body.override.reason).toBe('visited by the manager');
    const c = await bm.post(MF('/attendance/corrections'), { userId: await userId(), date: '2026-11-11', type: 'work_in', reason: 'phone was dead' });
    expect(c.status).toBe(201);
    expect(c.body.flags).toContain('corrected');
    expect((await fsA.post(MF('/attendance/corrections'), { userId: await userId(), date: '2026-11-11', type: 'work_in', reason: 'phone was dead' })).status).toBe(403);
  });

  it('leave: request, manager approves, the day counts as leave; withdraw only while pending', async () => {
    const l = (await fsA.post(MF('/leave-requests'), { from: '2026-11-18', to: '2026-11-19', reason: 'family' })).body;
    expect(l.status).toBe('pending');
    expect(typeof l.createdAt).toBe('string'); // the phone lists leave with the time it asked
    const decided = (await bm.post(MF(`/leave-requests/${l.id}/decision`), { decision: 'approve' })).body;
    expect(decided.status).toBe('approved');
    expect(typeof decided.decidedAt).toBe('string');
    // the office list names the person, counts the days and the year's approved days (1.73.0)
    const list = (await bm.get(MF('/leave-requests?status=approved'))).body;
    const row = list.items.find((x: { id: string }) => x.id === l.id);
    expect(row.days).toBe(2);
    expect(row.user.name.bn).toBeTruthy();
    expect(row.approvedDaysThisYear).toBe(2);
    expect(row.annualDays).toBeUndefined();
    expect(list.counts.approved).toBeGreaterThanOrEqual(1);
    const m = (await fsA.get(MF('/attendance/me/month?month=2026-11'))).body.items as { date: string; status: string }[];
    expect(m.find((x) => x.date === '2026-11-18')!.status).toBe('leave');
    expect((await fsA.post(MF(`/leave-requests/${l.id}/cancel`), {})).status).toBe(422);
    const l2 = (await fsA.post(MF('/leave-requests'), { from: '2026-11-25', to: '2026-11-25' })).body;
    expect((await fsA.post(MF(`/leave-requests/${l2.id}/cancel`), {})).body.status).toBe('cancelled');
  });

  it('auto work-out after shift end + 180 minutes; sync push of an event and a selfie link', async () => {
    t.clock.set('2026-11-22T03:00:00Z'); // 09:00 Sunday
    await relogin();
    const wi = ev('work_in', '2026-11-22T03:00:00Z');
    const res = await fsA.post(MF('/sync/push'), { mutations: [{ mutationId: wi.clientId, entity: 'attendance_event', op: 'create', payload: wi, clientTime: wi.at }] });
    expect(res.body.results[0].status).toBe('applied');
    const sel = await fsA.post(MF('/sync/push'), { mutations: [{ mutationId: randomUUID(), entity: 'attendance_selfie', op: 'create', payload: { eventClientId: wi.clientId, mediaId: 'm-1' }, clientTime: wi.at }] });
    expect(sel.body.results[0].status).toBe('applied');
    const { autoClose } = await import('../../src/modules/microfinance/attendance.js');
    expect(await autoClose()).toBe(0); // 09:00 is within the shift
    t.clock.set('2026-11-22T15:30:00Z'); // 21:30: after 17:00 + 180 min
    expect(await autoClose()).toBe(1);
    await relogin();
    const d = (await fsA.get(MF('/attendance/me/today'))).body;
    expect(d.events.map((e: { type: string }) => e.type)).toEqual(['work_in', 'work_out']);
    expect(d.events[1].flags).toContain('auto_closed');
    expect(d.events[0].photoMediaId).toBe('m-1');
    // the app releases the photo into the event itself (`selfieMediaId`), or links it afterwards with the same key
    const ev2 = ev('break_start', '2026-11-22T04:00:00Z', { selfieMediaId: 'm-2' });
    expect((await fsA.post(MF('/attendance/events'), ev2)).body.photoMediaId).toBe('m-2');
  });

  it('with mf.module.attendance off, the routes answer 403 FEATURE_DISABLED', async () => {
    await sa.put(MF('/feature-flags/mf.module.attendance'), { enabled: false, reason: 'test' });
    const r = await fsA.get(MF('/attendance/me/today'));
    expect(r.status).toBe(403);
    expect(r.body.details.flag).toBe('mf.module.attendance');
  });
});

async function userId() {
  return (await fsA.get(MF('/auth/me'))).body.id as string;
}
