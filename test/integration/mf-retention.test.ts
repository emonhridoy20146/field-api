import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging } from '../../src/modules/microfinance/index.js';
import { MfMedia } from '../../src/modules/microfinance/models.js';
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
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});



describe('MF-7: push token and media retention', () => {
  it('stores one push token per device and updates it in place', async () => {
    expect((await fsA.post(MF('/devices/push-token'), { deviceId: 'dev-FSA', fcmToken: 'token-aaaaaaaaaa' })).status).toBe(204);
    expect((await fsA.post(MF('/devices/push-token'), { deviceId: 'dev-FSA', fcmToken: 'token-bbbbbbbbbb' })).status).toBe(204);
    expect((await fsA.post(MF('/devices/push-token'), { deviceId: 'x', fcmToken: 'short' })).status).toBe(400);
    const rows = await mfConn().collection('mf_push_tokens').find({ deviceId: 'dev-FSA' }).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.fcmToken).toBe('token-bbbbbbbbbb');
  });
  it('media retention: a recent month is refused; an old month needs the typed confirmation, then is purged once', async () => {
    await MfMedia().create({ ownerId: 'u1', branchId: branchA, kind: 'visit_photo', contentType: 'image/jpeg', sizeBytes: 1000, key: 'mf/old-1.jpg', capturedAt: new Date('2025-01-10T04:00:00Z'), status: 'confirmed', createdAt: new Date('2025-01-10T04:00:00Z') });
    expect((await sa.get(MF('/media/retention-preview?month=2026-10'))).status).toBe(422);
    const pv = await sa.get(MF('/media/retention-preview?month=2025-01'));
    expect(pv.body).toEqual({ month: '2025-01', count: 1, bytes: 1000 });
    expect((await sa.post(MF('/media/purge'), { month: '2025-01', confirm: 'delete' })).status).toBe(400);
    const done = await sa.post(MF('/media/purge'), { month: '2025-01', confirm: 'DELETE 2025-01' });
    expect(done.status).toBe(200);
    expect(done.body.purged).toBe(1);
    expect((await sa.post(MF('/media/purge'), { month: '2025-01', confirm: 'DELETE 2025-01' })).body.purged).toBe(0);
    expect((await bm.get(MF('/media/retention-preview?month=2025-01'))).status).toBe(403);
  });
});
