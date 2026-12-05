import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging } from '../../src/modules/microfinance/index.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

// Own file: the global rate limit (100/min) is shared per IP, so samity tests do not share a file with the others.
let t: TestApp;
const PW = 'Mf-Test-Pass-1';
const MF = (p: string) => `/api/v1/mf${p}`;
type C = ReturnType<typeof client>;
let sa: C;
let bmU: C; // branch manager, no samity limit
let fsU: C; // field staff, no samity limit
let fsRId = '';
let branchA = '';
let branchB = '';
let s1 = '', s2 = '', sB = '';
let m1 = '', m2 = '', m0 = '';
const login = (phone: string, password = PW, deviceId?: string) => t.app.inject({ method: 'POST', url: MF('/auth/login'), payload: { login: phone, password, ...(deviceId ? { deviceId } : {}) } });
const idem = () => ({ 'idempotency-key': randomUUID() });
const member = (phone: string, over: Record<string, unknown> = {}) => ({
  branchId: branchA, name: { bn: 'সমিতি সদস্য' }, phone, fatherName: 'পিতা', loan: { openingReceivablePoisha: 600_000, takenOn: '2026-11-10', maturityDate: '2027-02-10' }, ...over,
});
const ids = (r: { body: { items: { id: string }[] } }) => r.body.items.map((i) => i.id).sort();

beforeAll(async () => {
  t = await createTestApp({ now: '2026-11-15T04:00:00Z', env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
  await seedBasics(t);
  await setFlagSystem('module.microfinance', true);
  const seeded = await seedMfStaging(PW);
  [branchA, branchB] = seeded.branches as [string, string];
  const first = client(t.app, (await login('01700000101')).json().accessToken);
  await first.post(MF('/auth/password/change'), { current: PW, next: 'Mf-New-Pass-22' });
  sa = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
  for (const f of ['customers', 'collections', 'promises', 'visits']) await sa.put(MF(`/feature-flags/mf.module.${f}`), { enabled: true, reason: 'test' });
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});

/** a staff account with its device approved and the first password changed */
const mk = async (phone: string, role: string, branchIds: string[], code: string, samityIds?: string[]) => {
  const r = await sa.post(MF('/users'), { name: { bn: code }, phone, role, branchIds, employeeCode: code, ...(samityIds ? { samityIds } : {}) });
  expect(r.status).toBe(201);
  const pw = r.body.temporaryPassword as string;
  const dev = `dev-${code}`;
  if ((await login(phone, pw, dev)).statusCode === 403) {
    const pending = (await sa.get(MF('/devices?status=pending'))).body.items.find((d: { userId: string }) => d.userId === r.body.user.id);
    await sa.post(MF(`/devices/${pending.id}/approve`));
  }
  const l = (await login(phone, pw, dev)).json();
  await client(t.app, l.accessToken).post(MF('/auth/password/change'), { current: pw, next: 'Mf-Staff-Pass-9' });
  return { c: client(t.app, (await login(phone, 'Mf-Staff-Pass-9', dev)).json().accessToken), id: r.body.user.id as string };
};

describe('samities: create, edit, deactivate', () => {
  it('creates a samity (code upper-cased, 201 with branch and counts); a duplicate code in the branch is 409 SAMITY_CODE_TAKEN; the same code in another branch is fine', async () => {
    const r = await sa.post(MF('/samities'), { branchId: branchA, code: 'one', name: { bn: 'প্রথম সমিতি', en: 'First' }, note: 'চরকাজল' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ branchId: branchA, code: 'ONE', name: { bn: 'প্রথম সমিতি', en: 'First' }, note: 'চরকাজল', active: true, memberCount: 0, userCount: 0, version: 1 });
    expect(r.body.branch).toMatchObject({ id: branchA, code: 'GLC' });
    s1 = r.body.id;
    s2 = (await sa.post(MF('/samities'), { branchId: branchA, code: 'TWO', name: { bn: 'দ্বিতীয় সমিতি' } })).body.id;
    const dup = await sa.post(MF('/samities'), { branchId: branchA, code: 'ONE', name: { bn: 'আবার' } });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('SAMITY_CODE_TAKEN');
    const other = await sa.post(MF('/samities'), { branchId: branchB, code: 'ONE', name: { bn: 'দুমকি এক' } });
    expect(other.status).toBe(201);
    sB = other.body.id;
  });
  it('validates the branch and the code; permissions and branch scope', async () => {
    expect((await sa.post(MF('/samities'), { branchId: '0123456789abcdef01234567', code: 'XX', name: { bn: 'ক' } })).status).toBe(400);
    expect((await sa.post(MF('/samities'), { branchId: branchA, code: 'x', name: { bn: 'ক' } })).status).toBe(400);
    expect((await sa.post(MF('/samities'), { branchId: branchA, code: 'bad code!', name: { bn: 'ক' } })).status).toBe(400);
    const bm = await mk('01700000303', 'mf_branch_manager', [branchA], 'BMU');
    bmU = bm.c;
    expect((await bmU.post(MF('/samities'), { branchId: branchB, code: 'ZZ', name: { bn: 'ক' } })).status).toBe(403);
    expect((await bmU.post(MF('/samities'), { branchId: branchA, code: 'BMS', name: { bn: 'ম্যানেজারের' } })).status).toBe(201);
    const fs = await mk('01700000301', 'mf_field_staff', [branchA], 'FSU');
    fsU = fs.c;
    expect((await fsU.post(MF('/samities'), { branchId: branchA, code: 'FSS', name: { bn: 'ক' } })).status).toBe(403);
    expect((await fsU.get(MF('/samities'))).status).toBe(200); // every role may view
  });
  it('lists with filters and scope; a branch manager does not see the other branch', async () => {
    const all = await sa.get(MF('/samities'));
    expect(all.body.items.map((i: { code: string }) => i.code).sort()).toEqual(['BMS', 'ONE', 'ONE', 'TWO']);
    expect(ids(await sa.get(MF(`/samities?branchId=${branchB}`)))).toEqual([sB]);
    expect(ids(await sa.get(MF('/samities?q=tw')))).toEqual([s2]);
    expect(ids(await sa.get(MF(`/samities?q=${encodeURIComponent('প্রথম')}`)))).toEqual([s1]);
    const mine = await bmU.get(MF('/samities'));
    expect(mine.body.items.every((i: { branchId: string }) => i.branchId === branchA)).toBe(true);
    expect(ids(await bmU.get(MF(`/samities?branchId=${branchB}`)))).toEqual([]);
    expect((await bmU.get(MF(`/samities/${sB}`))).status).toBe(404);
    const page = await sa.get(MF('/samities?limit=2'));
    expect(page.body.items).toHaveLength(2);
    expect(page.body.nextCursor).toBeTruthy();
  });
  it('edits name and note; code and branch cannot change (400); deactivate and reactivate; audit lines are readable', async () => {
    const p = await sa.patch(MF(`/samities/${s2}`), { name: { bn: 'দ্বিতীয় (নতুন)' }, note: null });
    expect(p.status).toBe(200);
    expect(p.body.name.bn).toBe('দ্বিতীয় (নতুন)');
    expect(p.body.note).toBeUndefined();
    expect(p.body.version).toBe(2);
    expect((await sa.patch(MF(`/samities/${s2}`), { code: 'NEW' })).status).toBe(400);
    expect((await sa.patch(MF(`/samities/${s2}`), { branchId: branchB })).status).toBe(400);
    expect((await sa.patch(MF(`/samities/${s2}`), { active: false })).body.active).toBe(false);
    expect(ids(await sa.get(MF('/samities?active=false')))).toEqual([s2]);
    expect(ids(await sa.get(MF(`/samities?active=true&branchId=${branchA}`)))).not.toContain(s2);
    expect((await sa.patch(MF(`/samities/${s2}`), { active: true })).body.active).toBe(true);
    const audit = await sa.get(MF(`/audit?entity=samity&entityId=${s2}`));
    expect(audit.body.items.length).toBeGreaterThanOrEqual(3);
    expect(audit.body.items[0].entityName.bn).toBe('দ্বিতীয় (নতুন) · TWO');
    expect(audit.body.items.map((i: { action: string }) => i.action)).toEqual(expect.arrayContaining(['mf.samity.created', 'mf.samity.updated', 'mf.samity.deactivated', 'mf.samity.activated']));
  });
});

describe('staff: samityIds', () => {
  it('a samity must belong to one of the user\'s branches, else 400 VALIDATION_FAILED', async () => {
    const bad = await sa.post(MF('/users'), { name: { bn: 'ভুল' }, phone: '01700000501', role: 'mf_field_staff', branchIds: [branchA], samityIds: [sB], employeeCode: 'BAD' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('VALIDATION_FAILED');
    expect((await sa.post(MF('/users'), { name: { bn: 'ভুল' }, phone: '01700000501', role: 'mf_field_staff', branchIds: [branchA], samityIds: ['nope'], employeeCode: 'BAD' })).status).toBe(400);
  });
  it('creates limited users, returns samityIds, counts them in userCount', async () => {
    const r = await sa.post(MF('/users'), { name: { bn: 'FSR' }, phone: '01700000302', role: 'mf_field_staff', branchIds: [branchA], samityIds: [s1], employeeCode: 'FSR' });
    expect(r.status).toBe(201);
    fsRId = r.body.user.id;
    await sa.post(MF('/users'), { name: { bn: 'BMR' }, phone: '01700000304', role: 'mf_branch_manager', branchIds: [branchA], samityIds: [s1], employeeCode: 'BMR' });
    expect((await sa.get(MF(`/users/${fsRId}`))).body.samityIds).toEqual([s1]);
    expect((await sa.get(MF('/users'))).body.items.find((u: { id: string }) => u.id === fsRId).samityIds).toEqual([s1]);
    expect((await sa.get(MF(`/samities/${s1}`))).body.userCount).toBe(2);
  });
  it('taking a branch away drops its samities; an all-branch role keeps none', async () => {
    const u = await sa.post(MF('/users'), { name: { bn: 'দুই শাখা' }, phone: '01700000502', role: 'mf_field_staff', branchIds: [branchA, branchB], samityIds: [s2, sB], employeeCode: 'TWOB' });
    expect(u.body.user.samityIds.sort()).toEqual([s2, sB].sort());
    const p = await sa.patch(MF(`/users/${u.body.user.id}`), { branchIds: [branchA] });
    expect(p.body.samityIds).toEqual([s2]);
    expect((await sa.patch(MF(`/users/${u.body.user.id}`), { samityIds: [sB] })).status).toBe(400);
    expect((await sa.patch(MF(`/users/${u.body.user.id}`), { samityIds: [] })).body.samityIds).toEqual([]);
    const am = await sa.post(MF('/users'), { name: { bn: 'এরিয়া' }, phone: '01700000503', role: 'mf_area_manager', branchIds: [branchA], samityIds: [s1], employeeCode: 'AMX' });
    expect(am.body.user.samityIds).toEqual([]);
  });
});

describe('members and their samity', () => {
  it('creates with a samity, without, and refuses a samity of another branch or an inactive one', async () => {
    const a = await sa.post(MF('/customers'), member('01700000601', { samityId: s1 }), idem());
    expect(a.status).toBe(201);
    expect(a.body.samity).toEqual({ id: s1, code: 'ONE', name: { bn: 'প্রথম সমিতি', en: 'First' } });
    expect(a.body.samityId).toBe(s1);
    m1 = a.body.id;
    const b = await sa.post(MF('/customers'), member('01700000602', { samityId: s2 }), idem());
    m2 = b.body.id;
    const c = await sa.post(MF('/customers'), member('01700000603'), idem());
    expect(c.status).toBe(201);
    expect(c.body.samity).toBeNull();
    m0 = c.body.id;
    expect((await sa.post(MF('/customers'), member('01700000604', { samityId: sB }), idem())).status).toBe(400);
    expect((await sa.post(MF('/customers'), member('01700000604', { samityId: 'nope' }), idem())).status).toBe(400);
    await sa.patch(MF(`/samities/${s2}`), { active: false });
    expect((await sa.post(MF('/customers'), member('01700000604', { samityId: s2 }), idem())).status).toBe(400);
    await sa.patch(MF(`/samities/${s2}`), { active: true });
    expect((await sa.get(MF(`/samities/${s1}`))).body.memberCount).toBe(1);
  });
  it('mf.customers.samityRequired makes it mandatory where the branch has an active samity', async () => {
    await sa.patch(MF('/settings'), { values: { 'mf.customers.samityRequired': true }, reason: 'test' });
    try {
      expect((await sa.post(MF('/customers'), member('01700000605'), idem())).status).toBe(400);
      expect((await sa.post(MF('/customers'), member('01700000605', { samityId: s1 }), idem())).status).toBe(201);
    } finally {
      await sa.patch(MF('/settings'), { values: { 'mf.customers.samityRequired': false }, reason: 'test' });
    }
  });
  it('the list filters by samity (several, or none) and by code; a member can be moved, with the old and new samity in the audit', async () => {
    expect(ids(await sa.get(MF(`/customers?samityId=${s2}`)))).toEqual([m2]);
    expect(ids(await sa.get(MF(`/customers?samityId=${s1},${s2}`)))).toContain(m1);
    expect(ids(await sa.get(MF('/customers?samityId=none')))).toEqual([m0]);
    expect(ids(await sa.get(MF('/customers?q=two')))).toEqual([m2]);
  });
  it('moves a member to another samity (reason optional), refuses a samity of another branch; the audit shows names; the history keeps the change', async () => {
    expect((await sa.patch(MF(`/customers/${m2}`), { samityId: sB })).status).toBe(400);
    const mv = await sa.patch(MF(`/customers/${m2}`), { samityId: s1, reason: 'ঠিকানা বদল' });
    expect(mv.status).toBe(200);
    expect(mv.body.samity.code).toBe('ONE');
    const audit = (await sa.get(MF(`/audit?entity=customer&entityId=${m2}&action=mf.customer.updated`))).body.items[0];
    expect(audit.before.samity).toEqual({ code: 'TWO', name: { bn: 'দ্বিতীয় (নতুন)' } });
    expect(audit.after.samity).toMatchObject({ code: 'ONE' });
    expect((await sa.get(MF(`/customers/${m2}/history`))).body.items.map((h: { action: string }) => h.action)).toContain('field.samityId');
    const none = await sa.patch(MF(`/customers/${m2}`), { samityId: null });
    expect(none.body.samity).toBeNull();
    expect(ids(await sa.get(MF('/customers?samityId=none')))).toEqual(expect.arrayContaining([m0, m2]));
    await sa.patch(MF(`/customers/${m2}`), { samityId: s2 });
    expect((await sa.get(MF(`/samities/${s1}`))).body.memberCount).toBe(2);
  });
  it('a transfer to another branch clears the samity', async () => {
    const r = await sa.post(MF(`/customers/${m1}/transfer`), { toBranchId: branchB, reason: 'শাখা বদল হয়েছে' });
    expect(r.status).toBe(200);
    expect(r.body.samity).toBeNull();
    expect((await sa.get(MF(`/samities/${s1}`))).body.memberCount).toBe(1);
  });
});
