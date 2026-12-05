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
  await sa.put(MF('/feature-flags/mf.module.location'), { enabled: true, reason: 'test' });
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
const ev = (type: string, at: string) => ({ clientId: randomUUID(), type, at, deviceTime: at, mock: false, geo });
const pt = (t: string, lat = 22.7, lng = 90.35) => ({ t, lat, lng, acc: 8, mock: false, bat: 80 });
const push = (c: ReturnType<typeof client>, points: unknown[], states?: unknown[]) => c.post(MF('/location/points'), { deviceId: 'dev-FSA', points, ...(states ? { states } : {}) });

describe('MF-6b: location', () => {
  it('no point is stored before work-in: 422 OFF_DUTY, nothing kept', async () => {
    const r = await push(fsA, [pt('2026-11-15T03:30:00Z')]);
    expect(r.status).toBe(422);
    expect(r.body.details.reason).toBe('OFF_DUTY');
    expect((await bm.get(MF('/location/latest'))).body.items).toEqual([]);
  });

  it('on duty: points are stored; a point from before the work-in in the same batch is dropped', async () => {
    expect((await fsA.post(MF('/attendance/events'), ev('work_in', '2026-11-15T03:00:00Z'))).status).toBe(201);
    const r = await push(fsA, [pt('2026-11-15T02:50:00Z'), pt('2026-11-15T03:10:00Z'), pt('2026-11-15T03:20:00Z', 22.701, 90.351)]);
    expect([r.body.accepted, r.body.rejected]).toEqual([2, 1]);
    const latest = (await bm.get(MF('/location/latest'))).body.items as { userId: string; lat: number }[];
    expect(latest).toHaveLength(1);
    expect(latest[0]!.lat).toBeCloseTo(22.701);
    expect((await fsA.get(MF('/location/latest'))).status).toBe(403);
  });

  it('breaks pause tracking unless trackDuringBreak; after work-out nothing is stored', async () => {
    await fsA.post(MF('/attendance/events'), ev('break_start', '2026-11-15T04:00:00Z'));
    expect((await push(fsA, [pt('2026-11-15T04:10:00Z')])).status).toBe(422);
    await fsA.post(MF('/attendance/events'), ev('break_end', '2026-11-15T04:30:00Z'));
    expect((await push(fsA, [pt('2026-11-15T04:40:00Z')])).body.accepted).toBe(1);
    await fsA.post(MF('/attendance/events'), ev('work_out', '2026-11-15T10:00:00Z'));
    expect((await push(fsA, [pt('2026-11-15T10:30:00Z')])).status).toBe(422);
  });

  it('the tracking token works for points only, rotates, and dies with the session', async () => {
    t.clock.set('2026-11-16T03:00:00Z');
    await relogin();
    await fsA.post(MF('/attendance/events'), ev('work_in', '2026-11-16T03:00:00Z'));
    const tok1 = (await fsA.post(MF('/location/tracking-token'), {})).body.token as string;
    const tk = (token: string, url: string, payload: unknown) => t.app.inject({ method: 'POST', url: MF(url), headers: { authorization: `Tracking ${token}` }, payload: payload as never });
    const body = { deviceId: 'dev-FSA', points: [pt('2026-11-16T03:05:00Z')] };
    expect((await tk(tok1, '/location/points', body)).statusCode).toBe(200);
    expect((await tk(tok1, '/attendance/events', ev('break_start', '2026-11-16T03:06:00Z'))).statusCode).toBe(401); // not a bearer: other routes refuse it
    const tok2 = (await fsA.post(MF('/location/tracking-token'), {})).body.token as string;
    expect(tok2).not.toBe(tok1);
    expect((await tk(tok1, '/location/points', body)).statusCode).toBe(401);
    expect((await tk(tok2, '/location/points', { deviceId: 'dev-FSA', points: [pt('2026-11-16T03:07:00Z')] })).statusCode).toBe(200);
    await fsA.post(MF('/auth/logout'), {});
    expect((await tk(tok2, '/location/points', body)).statusCode).toBe(401);
  });

  it('state events and heartbeat are accepted; the watchdog opens gps_off and tracking_lost once; route and gaps show the day', async () => {
    await relogin();
    expect((await fsA.post(MF('/location/state'), { states: [{ state: 'gps_off', at: '2026-11-16T03:10:00Z' }] })).status).toBe(200);
    expect((await fsA.post(MF('/location/heartbeat'), { bat: 70 })).status).toBe(204);
    t.clock.set('2026-11-16T04:00:00Z'); // 50 min later: GPS off > 5 min, silent > 15 min
    await relogin();
    const st = (await bm.get(MF('/tracking/status'))).body.items as { issues: string[] }[];
    expect(st[0]!.issues).toEqual(expect.arrayContaining(['gps_off', 'tracking_lost']));
    const { watchdog } = await import('../../src/modules/microfinance/location.js');
    expect(await watchdog()).toBe(2);
    expect(await watchdog()).toBe(0);
    expect(await mfConn().collection('mf_inbox').countDocuments({ type: { $in: ['mf.tracking.gps_off', 'mf.tracking.tracking_lost'] }, status: 'open' })).toBe(2);
    const uid = (await fsA.get(MF('/auth/me'))).body.id as string;
    const route = (await bm.get(MF(`/location/route?userId=${uid}&date=2026-11-16`))).body;
    expect(route.points).toHaveLength(2);
    const g = (await bm.get(MF(`/tracking/gaps?userId=${uid}&date=2026-11-16`))).body;
    expect(g.gaps).toEqual([]); // the two points are 2 minutes apart
  });

  it('history thins the track, finds a 10 minute stop and sums the distance; latest carries the board fields', async () => {
    const uid = (await fsA.get(MF('/auth/me'))).body.id as string;
    const day = '2026-11-17';
    const at = (m: number) => new Date(new Date(`${day}T05:00:00Z`).getTime() + m * 60_000);
    const rows = [0, 3, 6, 10].map((m) => ({ userId: uid, branchId: 'x', deviceId: 'dev-FSA', t: at(m), lat: 22.7, lng: 90.35, acc: 8, mock: false, bat: 70 }))
      .concat([{ userId: uid, branchId: 'x', deviceId: 'dev-FSA', t: at(20), lat: 22.709, lng: 90.35, acc: 8, mock: false, bat: 69 }]);
    await mfConn().collection('mf_location_points').insertMany(rows);
    const h = (await bm.get(MF(`/location/history?userId=${uid}&date=${day}`))).body;
    expect(h.track.length).toBe(5);
    expect(h.stops).toHaveLength(1);
    expect(h.stops[0].dwellMin).toBe(10);
    expect(h.summary.stopsCount).toBe(1);
    expect(h.segments.length).toBeGreaterThan(0);
    expect(Array.isArray(h.events)).toBe(true);
    expect(h.summary.distanceKm).toBeGreaterThan(0.9);
    expect(h.summary.distanceKm).toBeLessThan(1.1);
    const items = (await bm.get(MF('/location/latest'))).body.items as Record<string, unknown>[];
    for (const it of items) expect(it).toEqual(expect.objectContaining({ userId: expect.any(String), freshness: expect.any(String), todayVisits: expect.any(Number), todayCollectedPoisha: expect.any(Number), onBreak: expect.any(Boolean) }));
  });
  it('with mf.module.location off the routes answer 403 FEATURE_DISABLED', async () => {
    await sa.put(MF('/feature-flags/mf.module.location'), { enabled: false, reason: 'test' });
    const r = await fsA.get(MF('/tracking/status'));
    expect([r.status, r.body.details?.flag ?? 'mf.module.location']).toEqual([403, 'mf.module.location']);
  });
});
