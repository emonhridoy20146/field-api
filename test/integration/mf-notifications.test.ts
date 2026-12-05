import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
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
let branchB = '';
const login = async (phone: string, password = PW, deviceId?: string) => {
  const r = await t.app.inject({ method: 'POST', url: MF('/auth/login'), payload: { login: phone, password, ...(deviceId ? { deviceId } : {}) } });
  return r;
};

beforeAll(async () => {
  t = await createTestApp({ now: '2026-11-15T04:00:00Z', env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
  await seedBasics(t);
  await setFlagSystem('module.microfinance', true);
  const seeded = await seedMfStaging(PW);
  [branchA, branchB] = seeded.branches as [string, string];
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

describe('A27: notices for the office (priority, expiry, audience, counts, user audience)', () => {
  const userIdOf = async (code: string) => (await sa.get(MF('/users?limit=100'))).body.items.find((u: { employeeCode: string }) => u.employeeCode === code).id as string;
  it('create carries priority, expiresAt, createdBy, audience and counts; default priority is normal', async () => {
    const plain = await bm.post(MF('/notices'), { title: { bn: 'সাধারণ' }, body: { bn: 'বার্তা' } });
    expect(plain.status).toBe(201);
    expect(plain.body.priority).toBe('normal');
    expect(plain.body.audience.kind).toBe('branch');
    const r = await bm.post(MF('/notices'), { title: { bn: 'জরুরি' }, body: { bn: 'এখনই' }, priority: 'urgent', expiresAt: '2026-11-20T04:00:00Z', roles: ['mf_field_staff'] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ priority: 'urgent', expiresAt: '2026-11-20T04:00:00.000Z', audience: { kind: 'branch', roles: ['mf_field_staff'] }, ackCount: 0, expired: false });
    expect(r.body.createdBy.id).toBeTruthy();
    expect(r.body.createdBy.name.bn).toBe('BMA');
    expect(r.body.recipientCount).toBeGreaterThan(0);
    expect((await bm.post(MF('/notices'), { title: { bn: 'ক' }, body: { bn: 'খ' }, priority: 'loud' })).status).toBe(400);
    expect((await bm.post(MF('/notices'), { title: { bn: 'ক' }, body: { bn: 'খ' }, expiresAt: '2026-11-01T00:00:00Z' })).status).toBe(400);
    expect((await bm.post(MF('/notices'), { title: { bn: 'ক' }, body: { bn: 'খ' }, expiresAt: 'not a date' })).status).toBe(400);
  });
  it('a notice to specific users reaches only them; unknown, inactive or out-of-scope ids are VALIDATION_FAILED', async () => {
    const fs = await userIdOf('FSA');
    const other = await sa.post(MF('/users'), { name: { bn: 'FSB' }, phone: '01700000391', role: 'mf_field_staff', branchIds: [branchB], employeeCode: 'FSB' });
    const outsider = other.body.user.id as string;
    const ok = await bm.post(MF('/notices'), { title: { bn: 'ব্যক্তিগত' }, body: { bn: 'শুধু তোমার' }, userIds: [fs] });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ audience: { kind: 'users', userIds: [fs] }, recipientCount: 1 });
    expect((await fsA.get(MF('/notices'))).body.items.map((n: { id: string }) => n.id)).toContain(ok.body.id);
    for (const ids of [['000000000000000000000000'], ['nope'], [fs, outsider]]) {
      const r = await bm.post(MF('/notices'), { title: { bn: 'ক' }, body: { bn: 'খ' }, userIds: ids });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('VALIDATION_FAILED');
    }
    const off = (await sa.post(MF('/users'), { name: { bn: 'FSC' }, phone: '01700000392', role: 'mf_field_staff', branchIds: [branchA], employeeCode: 'FSC' })).body.user.id as string;
    expect((await bm.post(MF('/notices'), { title: { bn: 'ক' }, body: { bn: 'খ' }, userIds: [off] })).status).toBe(201);
    await sa.post(MF(`/users/${off}/deactivate`), { reason: 'test off' });
    expect((await bm.post(MF('/notices'), { title: { bn: 'ক' }, body: { bn: 'খ' }, userIds: [off] })).status).toBe(400);
    expect((await bm.post(MF('/notices'), { title: { bn: 'ক' }, body: { bn: 'খ' }, userIds: [fs], roles: ['mf_field_staff'] })).status).toBe(400);
  });
  it('the office list shows what I sent and my branch scope; staff only their own; counts and recipients follow acks', async () => {
    const r = await bm.post(MF('/notices'), { title: { bn: 'গণনা' }, body: { bn: 'পড়ুন' }, requireAck: true, roles: ['mf_field_staff'] });
    const bmId = r.body.createdBy.id as string;
    // someone else's notice in the same branch scope, and one in the other branch that I must not see
    const bySa = await sa.post(MF('/notices'), { title: { bn: 'প্রধান' }, body: { bn: 'অফিস' }, branchIds: [branchA], roles: ['mf_viewer'] });
    const elsewhere = await sa.post(MF('/notices'), { title: { bn: 'অন্য শাখা' }, body: { bn: 'B' }, branchIds: [branchB], roles: ['mf_field_staff'] });
    await fsA.post(MF(`/notices/${r.body.id}/ack`), {});
    const office = (await bm.get(MF('/notices'))).body.items as { id: string; ackCount: number; recipientCount: number; createdBy: { id: string }; audience: { kind: string } }[];
    const mineRow = office.find((n) => n.id === r.body.id)!;
    expect(mineRow).toMatchObject({ ackCount: 1, createdBy: { id: bmId } });
    expect(mineRow.recipientCount).toBeGreaterThanOrEqual(1);
    expect(office.map((n) => n.id)).toContain(bySa.body.id);
    expect(office.map((n) => n.id)).not.toContain(elsewhere.body.id);
    expect((await sa.get(MF('/notices'))).body.items.map((n: { id: string }) => n.id)).toEqual(expect.arrayContaining([r.body.id, elsewhere.body.id]));
    // field staff: only theirs, without office fields
    const staff = (await fsA.get(MF('/notices'))).body.items as Record<string, unknown>[];
    expect(staff.map((n) => n.id)).toContain(r.body.id);
    expect(staff.map((n) => n.id)).not.toContain(bySa.body.id);
    expect(staff.every((n) => n.createdBy === undefined && n.recipientCount === undefined)).toBe(true);
    const rec = (await bm.get(MF(`/notices/${r.body.id}/recipients`))).body.items as { userId: string; name: { bn: string }; role: string; readAt: string | null }[];
    const fsRow = rec.find((x) => x.name.bn === 'FSA')!;
    expect(fsRow).toMatchObject({ role: 'mf_field_staff', readAt: '2026-11-15T04:00:00.000Z' });
    expect(rec.filter((x) => x.readAt === null).length).toBe(rec.length - 1);
    // a manager of branch A cannot read the recipients of a branch B notice
    expect((await bm.get(MF(`/notices/${elsewhere.body.id}/recipients`))).status).toBe(404);
  });
  it('an expired notice stops reaching phones (list, bootstrap, feed) but stays in the office list; sync carries priority and expiresAt', async () => {
    const r = await bm.post(MF('/notices'), { title: { bn: 'মেয়াদ' }, body: { bn: 'শেষ হবে' }, priority: 'important', expiresAt: '2026-11-16T04:00:00Z', roles: ['mf_field_staff'] });
    const bootstrap = async () => {
      let cursor: string | undefined;
      for (let i = 0; i < 30; i++) {
        const page = (await fsA.get(MF('/sync/bootstrap' + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : '')))).body;
        const hit = page.items.find((x: { entity: string; id: string }) => x.entity === 'notice' && x.id === r.body.id);
        if (hit) return hit.data as Record<string, unknown>;
        if (page.done) break;
        cursor = page.nextCursor;
      }
      return null;
    };
    expect(await bootstrap()).toMatchObject({ priority: 'important', expiresAt: '2026-11-16T04:00:00.000Z' });
    // time passes: move the expiry into the past (a day of clock would also expire the test tokens)
    await mfConn().collection('mf_notices').updateOne({ _id: new mongoose.Types.ObjectId(r.body.id) }, { $set: { expiresAt: new Date('2026-11-15T03:00:00Z') } });
    {
      expect(await bootstrap()).toBeNull();
      expect((await fsA.get(MF('/notices'))).body.items.map((n: { id: string }) => n.id)).not.toContain(r.body.id);
      const row = (await bm.get(MF('/notices'))).body.items.find((n: { id: string }) => n.id === r.body.id);
      expect(row).toMatchObject({ expired: true, priority: 'important' });
      const ack = await fsA.post(MF('/sync/push'), { mutations: [{ mutationId: randomUUID(), entity: 'notice_ack', op: 'create', payload: { noticeId: r.body.id }, clientTime: '2026-11-17T04:00:00Z' }] });
      expect(ack.status).toBe(200);
      const pull = (await fsA.get(MF('/sync/pull?cursor=0'))).body;
      const ch = pull.changes.filter((c: { entity: string; id: string }) => c.entity === 'notice' && c.id === r.body.id);
      expect(ch.length).toBeGreaterThan(0);
      expect(ch.every((c: { op: string }) => c.op === 'delete')).toBe(true);
    }
  });
});
