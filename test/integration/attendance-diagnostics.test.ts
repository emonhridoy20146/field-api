import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { autoClose, flagStuckSelfies } from '../../src/modules/attendance/service.js';
import { manifest as attendanceManifest } from '../../src/modules/attendance/manifest.js';

/** FR-ATT-016 (1.57.0): why an attendance event has no location or photo, and the phone's health. */
let t: TestApp;
let s: Seeded;
const geo = { lat: 22.7, lng: 90.37, accuracyM: 8 };
const APP = { 'x-client': 'staff-app/1.9.3 (android 12; Redmi Note 11)' };
const ev = (type: string, at: string, extra: Record<string, unknown> = {}) => ({ clientId: randomUUID(), type, at, geo, ...extra });
type Ev = { id: string; type: string; source: string; geoUnavailableReason: string | null; selfieState: string; selfiePendingSince: string | null; appVersion: string | null; receivedAt: string | null; deviceTime: string | null; flags: string[]; correction: { reason: string } | null };

beforeAll(async () => {
  t = await createTestApp(); // Sunday 2026-11-15 10:00 Dhaka; default shift 09:00–21:00, photo at work-in / work-out
  s = await seedBasics(t);
});
afterAll(async () => t.close());

const eventsOf = async (userId: string, date = '2026-11-15') => {
  const r = await (await as(t, '01700000002')).get(`/attendance/events?userId=${userId}&date=${date}`);
  expect(r.status).toBe(200);
  expectConforms('GET', '/attendance/events', 200, r.body);
  return r.body as Ev[];
};

describe('AttendanceEvent says why location / photo is missing', () => {
  let pendingClientId = '';

  it('app event without GPS and with the photo still on the phone', async () => {
    const fs = await as(t, '01700000003');
    const wi = { ...ev('work_in', '2026-11-15T03:55:00Z', { geoUnavailableReason: 'permission_denied', selfiePending: true, deviceTime: '2026-11-15T03:55:02Z' }), geo: null };
    pendingClientId = wi.clientId;
    const r = await fs.post('/attendance/events', wi, APP);
    expect(r.status).toBe(201);
    expectConforms('POST', '/attendance/events', 201, r.body);
    const [e] = await eventsOf(s.fs1.id);
    expect(e).toMatchObject({ source: 'app', geoUnavailableReason: 'permission_denied', selfieState: 'pending_on_phone', appVersion: '1.9.3', receivedAt: '2026-11-15T04:00:00.000Z', deviceTime: '2026-11-15T03:55:02.000Z', correction: null });
    expect(e!.selfiePendingSince).toBe('2026-11-15T04:00:00.000Z');
    expect(e!.flags).toEqual(expect.arrayContaining(['no_location', 'no_selfie']));
  });

  it('an older app: no reason, no photo announced, no X-Client → not_reported / missing / null version', async () => {
    const fs2 = await as(t, '01700000004');
    expect((await fs2.post('/attendance/events', { ...ev('work_in', '2026-11-15T03:58:00Z'), geo: null })).status).toBe(201);
    const [e] = await eventsOf(s.fs2.id);
    expect(e).toMatchObject({ source: 'app', geoUnavailableReason: 'not_reported', selfieState: 'missing', appVersion: null, selfiePendingSince: null });
    // a break needs no photo by default and has a location
    expect((await fs2.post('/attendance/events', ev('break_start', '2026-11-15T03:59:00Z'), APP)).status).toBe(201);
    const brk = (await eventsOf(s.fs2.id)).find((x) => x.type === 'break_start')!;
    expect(brk).toMatchObject({ geoUnavailableReason: null, selfieState: 'none_required', appVersion: '1.9.3' });
    expect((await fs2.post('/attendance/events', ev('break_end', '2026-11-15T04:00:00Z'))).status).toBe(201);
  });

  it('a photo already sent with the event wins over selfiePending', async () => {
    const fsB = await as(t, '01700000005');
    const photo = (await fsB.post('/media/upload-url', { kind: 'selfie', contentType: 'image/jpeg', sizeBytes: 41_000, sha256: 'b'.repeat(64), capturedAt: '2026-11-15T03:59:00Z' })).body.mediaId as string;
    expect((await fsB.post('/attendance/events', ev('work_in', '2026-11-15T03:59:00Z', { selfieMediaId: photo, selfiePending: true }), APP)).status).toBe(201);
    const sa = await as(t, '01700000001');
    const [e] = (await sa.get(`/attendance/events?userId=${s.fsB.id}&date=2026-11-15`)).body as Ev[];
    expect(e).toMatchObject({ selfieState: 'attached', selfiePendingSince: null, geoUnavailableReason: null });
  });

  it('a photo not uploaded within attendance.selfiePendingAlertHours is flagged once with one inbox item', async () => {
    expect(attendanceManifest.settings!.find((x) => x.key === 'attendance.selfiePendingAlertHours')!.default).toBe(6);
    expect(await flagStuckSelfies()).toBe(0); // just announced
    t.clock.set('2026-11-15T09:59:59Z');
    expect(await flagStuckSelfies()).toBe(0);
    t.clock.set('2026-11-15T10:00:00Z'); // 6 h after it reached the server
    expect(await flagStuckSelfies()).toBe(1);
    expect(await flagStuckSelfies()).toBe(0); // once
    const [e] = await eventsOf(s.fs1.id);
    expect(e!.selfieState).toBe('pending_on_phone');
    expect(e!.flags).toContain('selfie_upload_stuck');
    const bm = await as(t, '01700000002');
    const inbox = await bm.get('/inbox?type=attendance.selfie_upload_stuck');
    expect(inbox.status).toBe(200);
    expect(inbox.body.items).toHaveLength(1);
    expect(inbox.body.items[0].summary.en).toContain('Rakib Hasan');
    const day = (await bm.get(`/attendance/days?userId=${s.fs1.id}&from=2026-11-15&to=2026-11-15`)).body[0];
    expect(day.flags).toContain('selfie_upload_stuck');
    // another branch's office does not see it
    expect((await (await as(t, '01700000001')).get(`/inbox?type=attendance.selfie_upload_stuck&branchId=${s.branchB}`)).body.items).toHaveLength(0);
  });

  it('the photo arriving clears the wait, the flag and the inbox item', async () => {
    const fs = await as(t, '01700000003');
    const photo = (await fs.post('/media/upload-url', { kind: 'selfie', contentType: 'image/jpeg', sizeBytes: 42_000, sha256: 'c'.repeat(64), capturedAt: '2026-11-15T03:55:00Z' })).body.mediaId as string;
    const push = await fs.post('/sync/push', { deviceId: 'dev-01700000003', mutations: [{ mutationId: randomUUID(), entity: 'attendance_selfie', op: 'create', payload: { eventClientId: pendingClientId, selfieMediaId: photo } }] }, APP);
    expect(push.status).toBe(200);
    expect(push.body.results[0].result).toBe('applied');
    const [e] = await eventsOf(s.fs1.id);
    expect(e).toMatchObject({ selfieState: 'attached', selfiePendingSince: null });
    expect(e!.flags).not.toContain('selfie_upload_stuck');
    expect(e!.flags).not.toContain('no_selfie');
    const bm = await as(t, '01700000002');
    expect((await bm.get('/inbox?type=attendance.selfie_upload_stuck')).body.items).toHaveLength(0);
    expect((await bm.get('/inbox?type=attendance.selfie_upload_stuck&status=resolved')).body.items).toHaveLength(1);
    expect(await flagStuckSelfies()).toBe(0);
  });

  it('auto-close and corrections are system / correction events: no location or photo by design', async () => {
    t.clock.set('2026-11-15T18:30:00Z'); // 00:30 Dhaka next day, past shift end + 3 h
    expect(await autoClose()).toBeGreaterThanOrEqual(1);
    const sys = (await eventsOf(s.fs2.id)).find((x) => x.source === 'system')!;
    expect(sys).toMatchObject({ type: 'work_out', geoUnavailableReason: null, selfieState: 'none_required', appVersion: null, flags: ['auto_closed'] });
    const bm = await as(t, '01700000002');
    const c = await bm.post('/attendance/corrections', { userId: s.fs2.id, businessDate: '2026-11-15', type: 'work_out', at: '2026-11-15T12:00:00Z', replacesEventId: sys.id, reason: 'left at six, phone off' });
    expect(c.status).toBe(201);
    const cor = (await eventsOf(s.fs2.id)).find((x) => x.source === 'correction')!;
    expect(cor).toMatchObject({ geoUnavailableReason: null, selfieState: 'none_required', correction: { reason: 'left at six, phone off' } });
  });

  it('400 / 401 / 403 / out-of-scope 404', async () => {
    const fs = await as(t, '01700000003');
    expect((await fs.post('/attendance/events', ev('work_in', '2026-11-16T03:00:00Z', { selfiePending: 'yes' }))).status).toBe(400);
    expect((await fs.get(`/attendance/events?userId=${s.fs1.id}&date=2026-11-15`)).status).toBe(403);
    expect((await t.app.inject({ method: 'GET', url: `/api/v1/attendance/events?userId=${s.fs1.id}&date=2026-11-15` })).statusCode).toBe(401);
    const bm = await as(t, '01700000002');
    const out = await bm.get(`/attendance/events?userId=${s.fsB.id}&date=2026-11-15`);
    expect(out.status).toBe(404);
    expect((await bm.get(`/attendance/events?userId=${s.fs1.id}&date=15-11-2026`)).status).toBe(400);
  });
});

describe('GET /users/{id}/device-health', () => {
  it('what the phone reported on push and pull; later reports keep earlier fields', async () => {
    t.clock.set('2026-11-16T04:00:00Z');
    const fs = await as(t, '01700000003');
    const r = await fs.post('/sync/push', { deviceId: 'dev-01700000003', pendingCount: 4, deviceState: { mediaPending: 2, mediaFailed: 1, gpsOn: false, locationPermission: 'denied', batteryOptimized: true }, mutations: [] }, APP);
    expect(r.status).toBe(200);
    const bm = await as(t, '01700000002');
    let h = await bm.get(`/users/${s.fs1.id}/device-health`);
    expect(h.status).toBe(200);
    expectConforms('GET', `/users/${s.fs1.id}/device-health`, 200, h.body);
    expect(h.body).toMatchObject({ userId: s.fs1.id, deviceId: 'dev-01700000003', appVersion: '1.9.3', outboxPending: 4, mediaPending: 2, mediaFailed: 1, gpsOn: false, locationPermission: 'denied', batteryOptimized: true, source: 'sync', lastSyncAt: '2026-11-16T04:00:00.000Z', lastSeenAt: '2026-11-16T04:00:00.000Z', reportedAt: '2026-11-16T04:00:00.000Z' });
    expect(h.body.devices).toHaveLength(1);

    t.clock.set('2026-11-16T04:10:00Z');
    const p = await fs.get('/sync/pull?cursor=s_0&mediaPending=0&gpsOn=true', APP);
    expect(p.status).toBe(200);
    h = await bm.get(`/users/${s.fs1.id}/device-health`);
    expect(h.body).toMatchObject({ mediaPending: 0, mediaFailed: 1, gpsOn: true, locationPermission: 'denied', lastSyncAt: '2026-11-16T04:10:00.000Z', reportedAt: '2026-11-16T04:10:00.000Z' });

    // admin sync health shows it too
    const sh = await (await as(t, '01700000001')).get('/system/sync-health');
    expectConforms('GET', '/system/sync-health', 200, sh.body);
    const row = (sh.body as { deviceId: string; appVersion?: string; deviceState?: { gpsOn?: boolean } }[]).find((x) => x.deviceId === 'dev-01700000003')!;
    expect(row.appVersion).toBe('1.9.3');
    expect(row.deviceState?.gpsOn).toBe(true);
  });

  it('falls back to the location heartbeat; nothing reported → nulls', async () => {
    const bm = await as(t, '01700000002');
    let h = await bm.get(`/users/${s.fs2.id}/device-health`);
    expect(h.status).toBe(200);
    expectConforms('GET', `/users/${s.fs2.id}/device-health`, 200, h.body);
    expect(h.body.gpsOn).toBeUndefined();
    const fs2 = await as(t, '01700000004');
    expect((await fs2.post('/location/heartbeat', { gpsEnabled: false, permission: 'while_in_use', appVersion: '1.8.0' })).status).toBeLessThan(300);
    h = await bm.get(`/users/${s.fs2.id}/device-health`);
    expect(h.body).toMatchObject({ gpsOn: false, locationPermission: 'while_in_use', source: 'heartbeat' });
    expect(h.body.lastSeenAt).toBe('2026-11-16T04:10:00.000Z');
  });

  it('a malformed report is 400; permissions and scope', async () => {
    const fs = await as(t, '01700000003');
    expect((await fs.post('/sync/push', { deviceId: 'dev-01700000003', deviceState: { gpsOn: 'no' }, mutations: [] })).status).toBe(400);
    expect((await fs.post('/sync/push', { deviceId: 'dev-01700000003', deviceState: { secret: 1 }, mutations: [] })).status).toBe(400);
    expect((await fs.get('/sync/pull?cursor=s_0&locationPermission=sometimes')).status).toBe(400);
    expect((await fs.get(`/users/${s.fs1.id}/device-health`)).status).toBe(403);
    expect((await t.app.inject({ method: 'GET', url: `/api/v1/users/${s.fs1.id}/device-health` })).statusCode).toBe(401);
    const bm = await as(t, '01700000002');
    expect((await bm.get(`/users/${s.fsB.id}/device-health`)).status).toBe(404); // other branch
    expect((await bm.get('/users/not-an-id/device-health')).status).toBe(404);
    expect((await (await as(t, '01700000006')).get(`/users/${s.fs1.id}/device-health`)).status).toBe(200); // viewer: attendance.view
    expect((await (await as(t, '01700000001')).get(`/users/${s.fsB.id}/device-health`)).status).toBe(200);
  });
});
