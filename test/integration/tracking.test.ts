import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, client, createTestApp, login, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { setSystem } from '../../src/modules/settings/index.js';
import { MemoryPushSender, setPushSender } from '../../src/modules/notifications/index.js';
import { summarizeDay, watchdog } from '../../src/modules/location/service.js';
import { manifest as locationManifest } from '../../src/modules/location/manifest.js';

/** FR-LOC-014..018 (1.58.0, ADR-076): tracking that does not stop silently. Sunday 2026-11-15, 10:00 Dhaka = 04:00Z. */
let t: TestApp;
let s: Seeded;
const push = new MemoryPushSender();
const FS1 = '01700000003';
const FS2 = '01700000004';
const BM = '01700000002';
const VW = '01700000006';
const geo = { lat: 22.7, lng: 90.37, accuracyM: 8 };
const z = (hhmm: string, day = '2026-11-15') => `${day}T${hhmm}:00Z`;
const pt = (time: string) => ({ t: time, lat: 22.7, lng: 90.37, acc: 10 });
const att = (type: string, at: string) => ({ clientId: randomUUID(), type, at, geo });
const asWeb = async (phone: string) => client(t.app, (await login(t.app, phone, { client: 'web', deviceId: `web-${phone}` })).accessToken);
type Row = { userId: string; state: string; incident: { id: string; kind: string; reason: string | null } | null; gpsOn: boolean | null; batteryOptimized: boolean | null; permission: string | null; lastPointAt: string | null };
const statusOf = async (userId: string, phone = BM) => {
  const r = await (await as(t, phone)).get('/tracking/status');
  expect(r.status).toBe(200);
  expectConforms('GET', '/tracking/status', 200, r.body);
  return (r.body as Row[]).find((x) => x.userId === userId);
};
const inboxOpen = async (type: string) => ((await (await as(t, BM)).get(`/inbox?type=${type}`)).body.items as { status: string }[]).filter((i) => i.status === 'open');
const wakes = () => push.sent.filter((m) => m.message.type === 'tracking.wake');

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t);
  setPushSender(push);
  await deltaSync();
  const fs1 = await as(t, FS1);
  expect((await fs1.post('/devices/push-token', { deviceId: `dev-${FS1}`, fcmToken: 'tok-fs1-fake-fcm-token-000000' })).status).toBe(204);
  expect((await fs1.post('/attendance/events', att('work_in', z('03:00')))).status).toBe(201);
  expect((await (await as(t, FS2)).post('/attendance/events', att('work_in', z('03:00')))).status).toBe(201);
});
afterAll(async () => t.close());

describe('settings (FR-LOC-015/018)', () => {
  it('declares the thresholds and tells the app that actions need a location', async () => {
    const def = (k: string) => locationManifest.settings!.find((x) => x.key === k)!;
    expect(def('tracking.silentAlertMin').default).toBe(15);
    expect(def('tracking.gpsOffAlertMin').default).toBe(5);
    expect(def('tracking.requireLocationForActions')).toMatchObject({ default: true, exposeToApp: true });
    const pull = await (await as(t, FS1)).get('/sync/pull?cursor=s_0');
    expect(pull.body.settings['tracking.requireLocationForActions']).toBe(true);
  });
});

describe('POST /location/state (FR-LOC-014)', () => {
  it('stores on-duty events and refuses the rest per index', async () => {
    const fs1 = await as(t, FS1);
    const r = await fs1.post('/location/state', {
      deviceId: `dev-${FS1}`,
      events: [
        { at: z('03:50'), kind: 'gps_off', gpsOn: false },
        { at: z('02:59'), kind: 'boot' }, // before the work-in: never stored (CLAUDE.md §2.12)
        { at: z('04:03'), kind: 'service_started' }, // 3 min ahead of the server
        { at: z('03:50'), kind: 'gps_off', gpsOn: false },
      ],
    });
    expect(r.status).toBe(200);
    expectConforms('POST', '/location/state', 200, r.body);
    expect(r.body).toEqual({ accepted: 1, rejected: [{ index: 1, reason: 'OFF_DUTY' }, { index: 2, reason: 'FUTURE_TIME' }, { index: 3, reason: 'DUPLICATE' }] });
    // the same event again in a later upload is a duplicate too
    expect((await fs1.post('/location/state', { deviceId: `dev-${FS1}`, events: [{ at: z('03:50'), kind: 'gps_off' }] })).body.rejected).toEqual([{ index: 0, reason: 'DUPLICATE' }]);
  });

  it('400 on unknown fields, a wrong device or a bad kind; 401 without a token; 403 without attendance.record', async () => {
    const fs1 = await as(t, FS1);
    expect((await fs1.post('/location/state', { deviceId: `dev-${FS1}`, events: [{ at: z('03:51'), kind: 'gps_off', lat: 22.7 }] })).status).toBe(400);
    expect((await fs1.post('/location/state', { deviceId: 'other-phone', events: [] })).status).toBe(400);
    expect((await fs1.post('/location/state', { deviceId: `dev-${FS1}`, events: [{ at: z('03:51'), kind: 'flight_mode' }] })).status).toBe(400);
    expect((await client(t.app).post('/location/state', { deviceId: 'x', events: [] })).status).toBe(401);
    const bm = await as(t, BM);
    const r = await bm.post('/location/state', { deviceId: `dev-${BM}`, events: [] });
    expect(r.status).toBe(403);
  });

  it('the native service may send them with its tracking token', async () => {
    const fs2 = await as(t, FS2);
    const token = (await fs2.post('/location/tracking-token')).body.token as string;
    const svc = client(t.app, undefined, { authorization: `Tracking ${token}`, 'x-client': 'staff-app/1.0.0 (android 10; Redmi 9A)' });
    const r = await svc.post('/location/state', { deviceId: `dev-${FS2}`, events: [{ at: z('03:01'), kind: 'service_started' }] });
    expect(r.status).toBe(200);
    expect(r.body.accepted).toBe(1);
  });
});

describe('watchdog, incidents, inbox and pushes (FR-LOC-017)', () => {
  it('GPS off 10 min → gps_off; silent since 03:01 → tracking_lost; one incident each, inbox + alert + wake', async () => {
    expect(await watchdog()).toBe(2);
    expect(await inboxOpen('tracking.gps_off')).toHaveLength(1);
    expect(await inboxOpen('tracking.lost')).toHaveLength(1);
    // the staff member is told, visibly, and the phone is woken (data only)
    const alert = push.sent.find((m) => m.message.type === 'tracking.alert')!;
    expect(alert.tokens).toEqual(['tok-fs1-fake-fcm-token-000000']);
    expect(alert.message.title).toBe('GPS চালু করুন');
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]!.message).toMatchObject({ dataOnly: true, collapseKey: 'tracking', data: { type: 'tracking.wake', kind: 'gps_off' } });
    const n = await (await as(t, FS1)).get('/notifications');
    expect(n.body.items.map((i: { type: string }) => i.type)).toContain('tracking.alert');

    t.clock.set(z('04:05'));
    expect(await watchdog()).toBe(0); // still open: not raised again
    expect(wakes()).toHaveLength(1); // woken at most every 10 minutes
    t.clock.set(z('04:10'));
    expect(await watchdog()).toBe(0);
    expect(wakes()).toHaveLength(2);
  });

  it('GET /tracking/status: one row per staff member on duty in scope', async () => {
    const r1 = await statusOf(s.fs1.id);
    expect(r1).toMatchObject({ state: 'gps_off', gpsOn: false, lastPointAt: null, incident: { kind: 'gps_off', reason: 'gps_off' } });
    expect(await statusOf(s.fs2.id)).toMatchObject({ state: 'tracking_lost', incident: { kind: 'tracking_lost' } });
    // attendance.view alone is enough (viewer)
    expect((await statusOf(s.fs1.id, VW))!.state).toBe('gps_off');
    // a branch outside the caller's scope is empty; field staff are 403
    expect((await (await as(t, BM)).get(`/tracking/status?branchId=${s.branchB}`)).body).toEqual([]);
    expect((await (await as(t, FS1)).get('/tracking/status')).status).toBe(403);
    expect((await client(t.app).get('/tracking/status')).status).toBe(401);
  });

  it('points resume → the incident and its inbox item close; a heartbeat alone does not end tracking-lost', async () => {
    const fs1 = await as(t, FS1);
    const r = await fs1.post('/location/points', { deviceId: `dev-${FS1}`, points: [pt(z('04:09')), pt(z('04:10'))] });
    expect(r.body.accepted).toBe(2);
    expect(await inboxOpen('tracking.gps_off')).toHaveLength(0);
    expect(await statusOf(s.fs1.id)).toMatchObject({ state: 'ok', incident: null, gpsOn: true, lastPointAt: '2026-11-15T04:10:00.000Z' });

    const fs2 = await as(t, FS2);
    expect((await fs2.post('/location/heartbeat', { gpsEnabled: true, appVersion: '1.9.3' })).status).toBe(204);
    expect(await watchdog()).toBe(0);
    expect(await statusOf(s.fs2.id)).toMatchObject({ state: 'ok', incident: { kind: 'tracking_lost' } });
    expect(await inboxOpen('tracking.lost')).toHaveLength(1);
    await fs2.post('/location/points', { deviceId: `dev-${FS2}`, points: [pt(z('04:10'))] });
    expect(await inboxOpen('tracking.lost')).toHaveLength(0);
  });

  it('states riding on POST /location/points, and the sync deviceState, feed the status', async () => {
    const fs1 = await as(t, FS1);
    const r = await fs1.post('/location/points', { deviceId: `dev-${FS1}`, points: [pt(z('04:10', '2026-11-15').replace(':00Z', ':30Z'))], states: [{ at: z('04:10'), kind: 'battery_saver_on' }] });
    expect(r.status).toBe(200);
    expectConforms('POST', '/location/points', 200, r.body);
    expect(r.body.states).toEqual({ accepted: 1, rejected: [] });
    expect(await statusOf(s.fs1.id)).toMatchObject({ state: 'battery_optimized', batteryOptimized: true });

    const push1 = await fs1.post('/sync/push', { deviceId: `dev-${FS1}`, deviceState: { batteryOptimized: false, locationPermission: 'denied' }, mutations: [] });
    expect(push1.status).toBe(200);
    expect(await statusOf(s.fs1.id)).toMatchObject({ state: 'ok', permission: 'denied', batteryOptimized: false });
    t.clock.set(z('04:15'));
    await fs1.post('/location/heartbeat', {});
    expect((await statusOf(s.fs1.id))!.state).toBe('permission_denied');
    expect(await watchdog()).toBe(1);
    expect((await statusOf(s.fs1.id))!.incident).toMatchObject({ kind: 'gps_off', reason: 'permission_denied' });
    // permission granted again → the GPS-off incident is over at once
    await fs1.post('/location/state', { deviceId: `dev-${FS1}`, events: [{ at: z('04:15'), kind: 'permission_changed', permission: 'always', precise: false }] });
    expect(await statusOf(s.fs1.id)).toMatchObject({ state: 'ok', incident: null, permission: 'always', precise: false }); // 1.96.0: approximate location only
  });

  it('old_app when below tracking.minAppVersion', async () => {
    await setSystem('tracking.minAppVersion', '1.10.0');
    const fs2 = await as(t, FS2);
    await fs2.post('/location/heartbeat', { appVersion: '1.9.3' });
    expect((await statusOf(s.fs2.id))!.state).toBe('old_app');
    await setSystem('tracking.minAppVersion', '');
  });

  it('work-out closes open incidents, and nothing is accepted off duty', async () => {
    t.clock.set(z('04:40'));
    expect(await watchdog()).toBe(2); // both silent for 25+ minutes
    const fs2 = await as(t, FS2);
    expect((await fs2.post('/attendance/events', att('work_out', z('04:39')))).status).toBe(201);
    expect(await watchdog()).toBe(0);
    expect(await inboxOpen('tracking.lost')).toHaveLength(1); // fs1's only
    expect(await statusOf(s.fs2.id)).toBeUndefined();
    const r = await fs2.post('/location/state', { deviceId: `dev-${FS2}`, events: [{ at: z('04:41'), kind: 'gps_off' }] });
    expect(r.body).toEqual({ accepted: 0, rejected: [{ index: 0, reason: 'OFF_DUTY' }] });
    await (await as(t, FS1)).post('/location/points', { deviceId: `dev-${FS1}`, points: [pt(z('04:40'))] });
    expect(await inboxOpen('tracking.lost')).toHaveLength(0);
  });
});

describe('GET /tracking/gaps and the attendance day (FR-LOC-016)', () => {
  it('today live: GPS-off and silent intervals inside duty only', async () => {
    const bm = await as(t, BM);
    const r = await bm.get(`/tracking/gaps?userId=${s.fs1.id}&date=2026-11-15`);
    expect(r.status).toBe(200);
    expectConforms('GET', '/tracking/gaps', 200, r.body);
    // GPS off 03:50 → first point 04:09; permission denied from the sync report (04:10) → granted 04:15
    expect(r.body.intervals.filter((i: { kind: string }) => i.kind === 'gps_off')).toEqual([{ kind: 'gps_off', from: '2026-11-15T03:50:00.000Z', to: '2026-11-15T04:09:00.000Z', minutes: 19, open: false, reason: 'gps_off' }]);
    expect(r.body.gpsOffMin).toBe(19);
    // silent 03:00 → 03:50 (first sign of life), 03:50 → 04:09 (GPS off and nothing else came), 04:15 → 04:40
    expect(r.body.intervals.filter((i: { kind: string }) => i.kind === 'silent').map((i: { from: string; to: string }) => [i.from.slice(11, 16), i.to.slice(11, 16)])).toEqual([
      ['03:00', '03:50'],
      ['03:50', '04:09'],
      ['04:15', '04:40'],
    ]);
    expect(r.body.silentMin).toBe(94);
    expect(r.body.states.map((x: { kind: string }) => x.kind)).toEqual(['gps_off', 'battery_saver_on', 'permission_changed']);
    // 1.102.0: the approximate-only report shows in the day's states and on that phone's device row
    expect(r.body.states.find((x: { kind: string }) => x.kind === 'permission_changed')).toMatchObject({ permission: 'always', precise: false });
    const dev = (await bm.get('/devices')).body.find((d: { deviceId: string }) => d.deviceId === `dev-${FS1}`);
    expect(dev).toMatchObject({ precise: false });
    expectConforms('GET', '/devices', 200, [dev]);
    expect(r.body.incidents.map((i: { kind: string; reason: string | null }) => `${i.kind}:${i.reason}`)).toEqual(['gps_off:gps_off', 'gps_off:permission_denied', 'tracking_lost:null']);

    const days = await bm.get(`/attendance/days?userId=${s.fs1.id}&from=2026-11-15&to=2026-11-15`);
    expectConforms('GET', '/attendance/days', 200, days.body);
    expect(days.body[0]).toMatchObject({ gpsOffMin: 19, silentMin: 94 });
  });

  it('400 bad / future date, 403 for field staff, 404 out of scope', async () => {
    const bm = await as(t, BM);
    expect((await bm.get(`/tracking/gaps?userId=${s.fs1.id}&date=2026-11-16`)).status).toBe(400);
    expect((await bm.get(`/tracking/gaps?userId=${s.fs1.id}`)).status).toBe(400);
    expect((await (await as(t, FS1)).get(`/tracking/gaps?userId=${s.fs1.id}&date=2026-11-15`)).status).toBe(403);
    expect((await bm.get(`/tracking/gaps?userId=${s.fsB.id}&date=2026-11-15`)).status).toBe(404);
    expect((await bm.get('/tracking/gaps?userId=nope&date=2026-11-15')).status).toBe(404);
  });

  it('across Dhaka midnight (18:00Z): the closed day is stored at night and never runs past the auto-close', async () => {
    t.clock.set(z('18:30')); // 2026-11-16 00:30 Dhaka; fs1's open day was auto-closed at 18:00Z
    expect((await (await as(t, FS1)).post('/location/state', { deviceId: `dev-${FS1}`, events: [{ at: z('18:20'), kind: 'gps_off' }] })).body.rejected).toEqual([{ index: 0, reason: 'OFF_DUTY' }]);
    await summarizeDay('2026-11-15');
    const bm = await as(t, BM);
    const r = await bm.get(`/tracking/gaps?userId=${s.fs1.id}&date=2026-11-15`);
    expectConforms('GET', '/tracking/gaps', 200, r.body);
    const last = r.body.intervals[r.body.intervals.length - 1];
    // the business day ends at 17:59:59.999Z (Dhaka midnight); the auto-close at 18:00Z adds nothing to it
    expect(last).toMatchObject({ kind: 'silent', from: '2026-11-15T04:40:00.000Z', to: '2026-11-15T17:59:59.999Z', open: false });
    expect(r.body.gpsOffMin).toBe(19);
    const days = await bm.get(`/attendance/days?userId=${s.fs1.id}&from=2026-11-15&to=2026-11-16`);
    expect(days.body.map((d: { businessDate: string; gpsOffMin: number | null }) => [d.businessDate, d.gpsOffMin])).toEqual([
      ['2026-11-15', 19],
      ['2026-11-16', null],
    ]);
    const next = await bm.get(`/tracking/gaps?userId=${s.fs1.id}&date=2026-11-16`);
    expect(next.body).toMatchObject({ gpsOffMin: 0, silentMin: 0, intervals: [] });
    expect(await watchdog()).toBe(0); // nobody on duty
  });
});

describe('no_location on actions made without a location (FR-LOC-018)', () => {
  it('promises and prospects from the app are kept and flagged; the office is not', async () => {
    t.clock.set(z('04:00', '2026-11-16'));
    const cust = (await getByErpId('100245'))!.id;
    await applyAssignments([{ customerId: cust, assigneeId: s.fs1.id }]);
    const fs1 = await as(t, FS1);
    const p1 = await fs1.post('/promises', { clientId: randomUUID(), customerId: cust, promisedDate: '2026-11-18', promisedAmountPoisha: 100_000, geoUnavailableReason: 'location_off' });
    expect(p1.status).toBe(201);
    expectConforms('POST', '/promises', 201, p1.body);
    expect(p1.body).toMatchObject({ flags: ['no_location'], geoUnavailableReason: 'location_off', geo: null });
    const p2 = await fs1.post('/promises', { clientId: randomUUID(), customerId: cust, promisedDate: '2026-11-19', promisedAmountPoisha: 100_000, geo: { ...geo, mock: false } });
    expect(p2.body).toMatchObject({ flags: [], geo: { lat: 22.7, lng: 90.37 } });
    expect(p2.body.geoUnavailableReason).toBeUndefined();

    const pr = await fs1.post('/prospects', { clientId: randomUUID(), name: 'Karim Mia' });
    expect(pr.status).toBe(201);
    expectConforms('POST', '/prospects', 201, pr.body);
    expect(pr.body).toMatchObject({ flags: ['no_location'], geoUnavailableReason: 'no_fix' });
    const office = await (await asWeb(BM)).post('/prospects', { clientId: randomUUID(), name: 'Office entry' });
    expect(office.body).toMatchObject({ flags: [], geoUnavailableReason: null });
  });
});
