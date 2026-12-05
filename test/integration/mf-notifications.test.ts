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
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});



describe('MF-7: notifications and notices', () => {
  it('a notice reaches the staff of the branch once; reading clears the unread count', async () => {
    const r = await bm.post(MF('/notices'), { title: { bn: 'সভা' }, body: { bn: 'কাল সকাল ১০টায় সভা' }, requireAck: true });
    expect(r.status).toBe(201);
    expect(r.body.requireAck).toBe(true);
    const mine = (await fsA.get(MF('/notices'))).body.items;
    expect(mine.map((n: { id: string }) => n.id)).toContain(r.body.id);
    expect(mine[0].acked).toBe(false);
    const list = (await fsA.get(MF('/notifications'))).body;
    expect(list.unread).toBe(1);
    expect(list.items[0].type).toBe('notice');
    expect(list.items[0].read).toBe(false);
    expect((await fsA.post(MF('/notifications/read'), { all: true })).status).toBe(204);
    expect((await fsA.get(MF('/notifications'))).body.unread).toBe(0);
    const rec = (await bm.get(MF(`/notices/${r.body.id}/recipients`))).body.items;
    expect(rec.length).toBeGreaterThan(0);
    expect(rec.every((x: { acked: boolean }) => x.acked === false)).toBe(true);
  });
  it('acknowledging is idempotent, only for a recipient, and shows in the recipients list', async () => {
    const r = await bm.post(MF('/notices'), { title: { bn: 'নোটিশ ২' }, body: { bn: 'দ্বিতীয়' }, requireAck: true });
    const a1 = await fsA.post(MF(`/notices/${r.body.id}/ack`), {});
    expect(a1.status).toBe(200);
    expect(a1.body.acked).toBe(true);
    expect((await fsA.post(MF(`/notices/${r.body.id}/ack`), {})).body.acked).toBe(true);
    const rec = (await bm.get(MF(`/notices/${r.body.id}/recipients`))).body.items;
    expect(rec.filter((x: { acked: boolean }) => x.acked)).toHaveLength(1);
    expect((await fsA.post(MF('/notices/000000000000000000000000/ack'), {})).status).toBe(404);
  });
  it('notices reach the phone by sync, and the ack mutation is applied once then replayed', async () => {
    const r = await bm.post(MF('/notices'), { title: { bn: 'সিঙ্ক নোটিশ' }, body: { bn: 'বার্তা' }, requireAck: true });
    let cursor: string | undefined;
    let found = false;
    for (let i = 0; i < 30 && !found; i++) {
      const page = (await fsA.get(MF('/sync/bootstrap' + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : '')))).body;
      found = page.items.some((x: { entity: string; id: string; data: { acked: boolean } }) => x.entity === 'notice' && x.id === r.body.id && x.data.acked === false);
      if (page.done) break;
      cursor = page.nextCursor;
    }
    expect(found).toBe(true);
    const mut = { mutationId: randomUUID(), entity: 'notice_ack', op: 'create', payload: { noticeId: r.body.id }, clientTime: '2026-11-15T04:00:00Z' };
    const p1 = await fsA.post(MF('/sync/push'), { mutations: [mut] });
    expect(p1.body.results[0].status).toBe('applied');
    expect((await fsA.post(MF('/sync/push'), { mutations: [mut] })).body.results[0].status).toBe('replayed');
    expect((await fsA.get(MF('/notices'))).body.items.find((n: { id: string }) => n.id === r.body.id).acked).toBe(true);
  });
  it('validates: a Bangla title is required; field staff cannot broadcast; read needs ids or all', async () => {
    expect((await bm.post(MF('/notices'), { title: { bn: ' ' }, body: { bn: 'x' } })).status).toBe(400);
    expect((await fsA.post(MF('/notices'), { title: { bn: 'ক' }, body: { bn: 'খ' } })).status).toBe(403);
    expect((await fsA.post(MF('/notifications/read'), {})).status).toBe(400);
  });
});
