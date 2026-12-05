import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, login, PASSWORD, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging, verifyMfChain } from '../../src/modules/microfinance/index.js';
import { MfUser } from '../../src/modules/microfinance/models.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

let t: TestApp;
let s: Seeded;
const MFPW = 'Mf-Test-Pass-1';
const MF = (path: string) => `/api/v1/mf${path}`;
let saTok = '';
let hwTok = '';

beforeAll(async () => {
  t = await createTestApp({ env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
  s = await seedBasics(t);
  await seedMfStaging(MFPW);
  hwTok = (await login(t.app, '01700000001')).accessToken; // Howlader super admin
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});

const mfLogin = async (phone: string, password = MFPW, extra: Record<string, unknown> = {}) =>
  t.app.inject({ method: 'POST', url: MF('/auth/login'), payload: { login: phone, password, ...extra } });

describe('MF master flag', () => {
  it('is off by default: every MF path except app-config answers 403 FEATURE_DISABLED', async () => {
    expect((await mfLogin('+8801700000101')).statusCode).toBe(403);
    const cfg = await t.app.inject({ method: 'GET', url: MF('/meta/app-config') });
    expect(cfg.statusCode).toBe(200);
    expect(cfg.json()).toEqual({ enabled: false });
  });
});

describe('MF identity and isolation (NFR-MF-SEC-002)', () => {
  beforeAll(async () => {
    await setFlagSystem('module.microfinance', true);
  });

  it('MF login works; a wrong password is refused; a Howlader login is not an MF login', async () => {
    expect((await mfLogin('+8801700000101', 'wrong-password')).statusCode).toBe(401);
    expect((await mfLogin('01700000001', PASSWORD)).statusCode).toBe(401);
    const ok = await mfLogin('01700000101');
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(body.user.role).toBe('mf_super_admin');
    expect(body.user.mustChangePassword).toBe(true);
    expect(body.user.branches).toHaveLength(2);
    expect(ok.headers['set-cookie']).toMatch(/mf_rt=.*HttpOnly/);
    saTok = body.accessToken;
  });

  it('a first-login user must change the password before anything else', async () => {
    const c = client(t.app, saTok);
    expect((await c.get(MF('/branches'))).status).toBe(403);
    expect((await c.get(MF('/branches'))).body.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await c.post(MF('/auth/password/change'), { current: MFPW, next: 'Mf-New-Pass-22' })).status).toBe(204);
    const again = await mfLogin('01700000101', 'Mf-New-Pass-22');
    saTok = again.json().accessToken;
    const me = await client(t.app, saTok).get(MF('/auth/me'));
    expect(me.body.permissions).toContain('mf.user.manage');
  });

  it('a Howlader token on /mf and an MF token on a Howlader route both answer 401 TOKEN_AUDIENCE_MISMATCH', async () => {
    const a = await client(t.app, hwTok).get(MF('/auth/me'));
    expect(a.status).toBe(401);
    expect(a.body.code).toBe('TOKEN_AUDIENCE_MISMATCH');
    expect((await client(t.app, hwTok).get(MF('/samities'))).body.code).toBe('TOKEN_AUDIENCE_MISMATCH');
    for (const path of ['/auth/me', '/branches', '/customers']) {
      const b = await client(t.app, saTok).get(path);
      expect(b.status).toBe(401);
      expect(b.body.code).toBe('TOKEN_AUDIENCE_MISMATCH');
    }
  });

  it('exchange: a Howlader super admin becomes an MF super admin on first use; another Howlader user gets 404 NOT_LINKED', async () => {
    const mgrTok = (await login(t.app, '01700000002')).accessToken; // a Howlader user who is not a super admin
    const noLink = await t.app.inject({ method: 'POST', url: MF('/auth/exchange'), headers: { authorization: `Bearer ${mgrTok}` }, payload: {} });
    expect(noLink.statusCode).toBe(404);
    expect(noLink.json().code).toBe('NOT_LINKED');
    const ex = await t.app.inject({ method: 'POST', url: MF('/auth/exchange'), headers: { authorization: `Bearer ${hwTok}` }, payload: {} });
    expect(ex.statusCode).toBe(200);
    expect(ex.json().user.role).toBe('mf_super_admin');
    expect(ex.headers['set-cookie']).toMatch(/mf_rt=/);
    // a super admin is never switched off from the Users page; the test switches the automatic account off in the database
    expect((await client(t.app, saTok).post(MF(`/users/${ex.json().user.id}/deactivate`))).status).toBe(422);
    await MfUser().updateOne({ _id: ex.json().user.id }, { $set: { active: false } });
    // an MF token cannot be exchanged (it is not a Howlader token)
    const bad = await t.app.inject({ method: 'POST', url: MF('/auth/exchange'), headers: { authorization: `Bearer ${saTok}` }, payload: {} });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().code).toBe('TOKEN_AUDIENCE_MISMATCH');
  });

  it('refresh rotates; reusing the old refresh token revokes the session', async () => {
    const l = (await mfLogin('01700000103', MFPW, { deviceId: 'dev-fs' }));
    expect(l.statusCode).toBe(403); // field staff device waits for approval
    expect(l.json().details.pendingDeviceId).toBeTruthy();
    const c = client(t.app, saTok);
    const devs = await c.get(MF('/devices?status=pending'));
    expect(devs.body.items).toHaveLength(1);
    expect((await c.post(MF(`/devices/${devs.body.items[0].id}/approve`))).status).toBe(200);
    const ok = (await mfLogin('01700000103', MFPW, { deviceId: 'dev-fs' })).json();
    expect(ok.refreshToken).toMatch(/^mrt_/);
    const r1 = await t.app.inject({ method: 'POST', url: MF('/auth/refresh'), payload: { refreshToken: ok.refreshToken } });
    expect(r1.statusCode).toBe(200);
    const reuse = await t.app.inject({ method: 'POST', url: MF('/auth/refresh'), payload: { refreshToken: ok.refreshToken } });
    expect(reuse.json().code).toBe('REFRESH_REUSED');
    const after = await t.app.inject({ method: 'POST', url: MF('/auth/refresh'), payload: { refreshToken: r1.json().refreshToken } });
    expect(after.statusCode).toBe(401);
  });

  it('five wrong passwords lock the account (423 ACCOUNT_LOCKED)', async () => {
    for (let i = 0; i < 5; i++) await mfLogin('01700000104', 'nope-nope-1');
    const r = await mfLogin('01700000104');
    expect(r.statusCode).toBe(423);
    expect(r.json().code).toBe('ACCOUNT_LOCKED');
  });
});

describe('MF admin: branches, multi-branch users, scope, RBAC', () => {
  it('creates two branches and a field staff assigned to both; a branch manager sees only their branch users', async () => {
    const sa = client(t.app, saTok);
    const b1 = await sa.post(MF('/branches'), { code: 'T1', name: { bn: 'পরীক্ষা ১' } });
    const b2 = await sa.post(MF('/branches'), { code: 'T2', name: { bn: 'পরীক্ষা ২' } });
    expect([b1.status, b2.status]).toEqual([201, 201]);
    const fs = await sa.post(MF('/users'), { name: { bn: 'পরীক্ষা কর্মী' }, phone: '01700000201', role: 'mf_field_staff', branchIds: [b1.body.id, b2.body.id], employeeCode: 'T-FS' });
    expect(fs.status).toBe(201);
    expect(fs.body.user.branchIds).toEqual([b1.body.id, b2.body.id]);
    expect(fs.body.temporaryPassword).toBeTruthy();
    const bm = await sa.post(MF('/users'), { name: { bn: 'পরীক্ষা ম্যানেজার' }, phone: '01700000202', role: 'mf_branch_manager', branchIds: [b1.body.id], employeeCode: 'T-BM' });
    const bmLogin = await mfLogin('01700000202', bm.body.temporaryPassword, { deviceId: 'dev-bm' });
    expect(bmLogin.statusCode).toBe(403); // device approval, as every non-multi-device role
    const dev = (await sa.get(MF('/devices?status=pending'))).body.items.find((d: { userId: string }) => d.userId === bm.body.user.id);
    await sa.post(MF(`/devices/${dev.id}/approve`));
    const tok = (await mfLogin('01700000202', bm.body.temporaryPassword, { deviceId: 'dev-bm' })).json().accessToken;
    const bmc = client(t.app, tok);
    expect((await bmc.post(MF('/auth/password/change'), { current: bm.body.temporaryPassword, next: 'Mf-Mgr-Pass-33' })).status).toBe(204);
    const list = await bmc.get(MF('/users'));
    expect(list.status).toBe(200);
    const phones = list.body.items.map((u: { phone: string }) => u.phone);
    expect(phones).toContain('+8801700000201'); // shares branch T1
    expect(phones).not.toContain('+8801700000101'); // super admin is in the seeded branches only
    // a branch manager never creates admins (catalog: only SA manages SA/AM/BM) and cannot manage users without the key
    expect((await bmc.post(MF('/users'), { name: { bn: 'x' }, phone: '01700000203', role: 'mf_branch_manager', branchIds: [b1.body.id], employeeCode: 'X' })).status).toBe(403);
    expect((await bmc.get(MF(`/branches/${b2.body.id}`))).status).toBe(404);
    // branch in use cannot be deactivated; code locked after first user
    expect((await sa.patch(MF(`/branches/${b1.body.id}`), { active: false })).body.code).toBe('BRANCH_IN_USE');
    expect((await sa.patch(MF(`/branches/${b1.body.id}`), { code: 'ZZ' })).body.code).toBe('BRANCH_CODE_LOCKED');
  });

  it('permission overrides change effective permissions; neverFor cannot be overridden', async () => {
    const sa = client(t.app, saTok);
    const users = (await sa.get(MF('/users'))).body.items;
    const viewer = users.find((u: { role: string }) => u.role === 'mf_viewer');
    const before = (await sa.get(MF(`/rbac/users/${viewer.id}/effective`))).body.items.find((e: { key: string }) => e.key === 'mf.user.manage');
    expect(before.allowed).toBe(false);
    expect((await sa.put(MF(`/rbac/overrides/user/${viewer.id}`), { key: 'mf.user.manage', effect: 'allow', reason: 'test grant' })).status).toBe(204);
    const after = (await sa.get(MF(`/rbac/users/${viewer.id}/effective`))).body.items.find((e: { key: string }) => e.key === 'mf.user.manage');
    expect(after).toMatchObject({ allowed: true, source: 'user' });
    const am = users.find((u: { role: string }) => u.role === 'mf_area_manager');
    if (am) expect((await sa.put(MF(`/rbac/overrides/user/${am.id}`), { role: 'mf_area_manager', key: 'mf.user.manage', effect: 'allow', reason: 'try' })).status).toBe(422);
  });

  it('the last active super admin cannot be deactivated', async () => {
    const sa = client(t.app, saTok);
    const owner = (await sa.get(MF('/users?role=mf_super_admin'))).body.items[0];
    const r = await sa.post(MF(`/users/${owner.id}/deactivate`), {});
    expect(r.status).toBe(422);
  });

  it('settings: defaults, validation, audited change with ETag', async () => {
    const sa = client(t.app, saTok);
    const cur = await sa.get(MF('/settings'));
    expect(cur.body.values['mf.loans.maxActivePerCustomer']).toBe(1);
    expect((await sa.patch(MF('/settings'), { values: { 'mf.loans.maxActivePerCustomer': 'x' } })).status).toBe(400);
    const up = await sa.patch(MF('/settings'), { values: { 'mf.loans.maxActivePerCustomer': 2 }, reason: 'test' });
    expect(up.body.values['mf.loans.maxActivePerCustomer']).toBe(2);
    expect(up.body.version).toBe(cur.body.version + 1);
    expect((await sa.patch(MF('/settings'), { values: { 'mf.loans.maxActivePerCustomer': 3 } }, { 'if-match': `W/"${cur.body.version}"` })).status).toBe(412);
  });

  it('flags default OFF and toggle per branch', async () => {
    const sa = client(t.app, saTok);
    const me0 = await sa.get(MF('/auth/me'));
    expect(me0.body.flags['mf.module.customers']).toBe(false);
    expect((await sa.put(MF('/feature-flags/mf.module.customers'), { enabled: true, reason: 'pilot' })).status).toBe(200);
    expect((await sa.get(MF('/auth/me'))).body.flags['mf.module.customers']).toBe(true);
  });

  it('the MF audit chain is intact and separate from Howlader audit', async () => {
    expect(await verifyMfChain()).toBeNull();
    const a = await client(t.app, saTok).get(MF('/audit?limit=5'));
    expect(a.status).toBe(200);
    expect(a.body.items.length).toBeGreaterThan(0);
    void s;
  });
});

describe('A27: permission overrides list, bulk and protected rules', () => {
  let sa: ReturnType<typeof client>;
  let branchA = '';
  let saId = '';
  let viewerId = '';
  let amId = '';
  const audits = async () => mfConn().collection('mf_audit_logs').countDocuments({ action: 'mf.rbac.override' });
  beforeAll(async () => {
    sa = client(t.app, saTok);
    branchA = (await sa.get(MF('/branches'))).body.items[0].id;
    const users = (await sa.get(MF('/users?limit=100'))).body.items as { id: string; role: string }[];
    saId = users.find((u) => u.role === 'mf_super_admin')!.id;
    viewerId = users.find((u) => u.role === 'mf_viewer')!.id;
    const amR = await sa.post(MF('/users'), { name: { bn: 'এএম' }, phone: '01700000355', role: 'mf_area_manager', branchIds: [branchA], employeeCode: 'AMX' });
    if (amR.status !== 201) throw new Error(JSON.stringify(amR.body));
    amId = amR.body.user.id;
  });

  it('lists branch overrides with key, effect, reason, who and when; a single-key PUT still works', async () => {
    expect((await sa.put(MF(`/rbac/overrides/branch/${branchA}`), { role: 'mf_field_staff', key: 'mf.note.create', effect: 'deny', reason: 'no notes here' })).status).toBe(204);
    const all = (await sa.get(MF('/rbac/overrides/branch'))).body.items as Record<string, unknown>[];
    const row = all.find((r) => r.key === 'mf.note.create')!;
    expect(row).toMatchObject({ branchId: branchA, role: 'mf_field_staff', effect: 'deny', reason: 'no notes here' });
    expect((row.updatedBy as { id: string }).id).toBe(saId);
    expect(typeof (row.updatedBy as { name: { bn: string } }).name.bn).toBe('string');
    expect(typeof row.updatedAt).toBe('string');
    expect(((await sa.get(MF(`/rbac/overrides/branch?branchId=${branchA}`))).body.items as unknown[]).length).toBeGreaterThan(0);
    // 'inherit' removes it from the list
    await sa.put(MF(`/rbac/overrides/branch/${branchA}`), { role: 'mf_field_staff', key: 'mf.note.create', effect: 'inherit', reason: 'back to default' });
    expect(((await sa.get(MF('/rbac/overrides/branch'))).body.items as { key: string }[]).some((r) => r.key === 'mf.note.create')).toBe(false);
  });

  it('bulk applies several keys with one reason, audited once per key', async () => {
    const before = await audits();
    const r = await sa.put(MF(`/rbac/overrides/branch/${branchA}/bulk`), { reason: 'branch policy', items: [
      { role: 'mf_field_staff', key: 'mf.note.create', effect: 'deny' },
      { role: 'mf_field_staff', key: 'mf.visit.record', effect: 'deny' },
      { role: 'mf_viewer', key: 'mf.report.export', effect: 'allow' },
    ] });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ applied: 3 });
    expect(await audits()).toBe(before + 3);
    const rows = (await sa.get(MF(`/rbac/overrides/branch?branchId=${branchA}`))).body.items as { key: string; reason: string }[];
    expect(rows.filter((x) => ['mf.note.create', 'mf.visit.record', 'mf.report.export'].includes(x.key)).every((x) => x.reason === 'branch policy')).toBe(true);
    const u = await sa.put(MF(`/rbac/overrides/user/${viewerId}/bulk`), { reason: 'user policy', items: [{ key: 'mf.report.export', effect: 'allow' }, { key: 'mf.audit.view', effect: 'deny' }] });
    expect(u.body).toEqual({ applied: 2 });
  });

  it('bulk is all-or-nothing: one bad item (unknown key, protected, duplicate, never-for) writes nothing', async () => {
    const before = await audits();
    const count = async () => ((await sa.get(MF(`/rbac/overrides/branch?branchId=${branchA}`))).body.items as unknown[]).length;
    const n0 = await count();
    const good = { role: 'mf_field_staff', key: 'mf.place.create', effect: 'deny' };
    const cases: [unknown, number][] = [
      [{ key: 'mf.nope', effect: 'deny' }, 400],
      [{ role: 'mf_super_admin', key: 'mf.rbac.manage', effect: 'deny' }, 422],
      [{ key: 'mf.flag.manage', effect: 'deny' }, 422],
      [good, 400], // duplicate of the first good item
      [{ role: 'mf_area_manager', key: 'mf.user.manage', effect: 'allow' }, 422],
    ];
    for (const [bad, status] of cases) {
      const r = await sa.put(MF(`/rbac/overrides/branch/${branchA}/bulk`), { reason: 'all or nothing', items: [good, bad] });
      expect(r.status).toBe(status);
    }
    expect((await sa.put(MF(`/rbac/overrides/branch/${branchA}/bulk`), { reason: 'x', items: [] })).status).toBe(400);
    expect((await sa.put(MF('/rbac/overrides/branch/000000000000000000000000/bulk'), { reason: 'nobody', items: [good] })).status).toBe(404);
    expect(await count()).toBe(n0);
    expect(await audits()).toBe(before);
  });

  it('protected rules: super admin keeps the manage keys; nobody denies themselves rbac; neverFor is never granted', async () => {
    const reasonOf = (r: { body: { details?: { reason?: string } } }) => r.body.details?.reason;
    for (const key of ['mf.rbac.view', 'mf.rbac.manage', 'mf.user.manage', 'mf.branch.manage', 'mf.settings.manage', 'mf.flag.manage']) {
      const r = await sa.put(MF(`/rbac/overrides/branch/${branchA}`), { role: 'mf_super_admin', key, effect: 'deny', reason: 'try to lock out' });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('BUSINESS_RULE');
      expect(reasonOf(r)).toBe('PROTECTED_PERMISSION');
    }
    // a branch override without a role would hit the super admins too
    expect(reasonOf(await sa.put(MF(`/rbac/overrides/branch/${branchA}`), { key: 'mf.rbac.manage', effect: 'deny', reason: 'all roles' }))).toBe('PROTECTED_PERMISSION');
    // limiting it to another role is fine
    expect((await sa.put(MF(`/rbac/overrides/branch/${branchA}`), { role: 'mf_branch_manager', key: 'mf.rbac.view', effect: 'deny', reason: 'managers do not see it' })).status).toBe(204);
    // user level: a super admin keeps the keys; nobody denies themselves rbac
    expect(reasonOf(await sa.put(MF(`/rbac/overrides/user/${saId}`), { key: 'mf.user.manage', effect: 'deny', reason: 'self' }))).toBe('PROTECTED_PERMISSION');
    const self = await sa.put(MF(`/rbac/overrides/user/${saId}`), { key: 'mf.rbac.view', effect: 'deny', reason: 'self' });
    expect(self.status).toBe(422);
    expect(['PROTECTED_PERMISSION', 'SELF_LOCKOUT']).toContain(reasonOf(self));
    // neverFor, by role and by the person's own role
    expect(reasonOf(await sa.put(MF(`/rbac/overrides/user/${amId}`), { role: 'mf_area_manager', key: 'mf.rbac.manage', effect: 'allow', reason: 'try' }))).toBe('NEVER_FOR_ROLE');
    expect(reasonOf(await sa.put(MF(`/rbac/overrides/user/${amId}`), { key: 'mf.rbac.manage', effect: 'allow', reason: 'try' }))).toBe('NEVER_FOR_ROLE');
    // the super admin still has every protected key
    const eff = (await sa.get(MF(`/rbac/users/${saId}/effective`))).body.items as { key: string; allowed: boolean }[];
    expect(['mf.rbac.view', 'mf.rbac.manage', 'mf.user.manage', 'mf.branch.manage', 'mf.settings.manage', 'mf.flag.manage'].every((k) => eff.find((e) => e.key === k)!.allowed)).toBe(true);
  });

  it('SELF_LOCKOUT: nobody can deny themselves mf.rbac.view or mf.rbac.manage, whatever their role', async () => {
    const { setOverride } = await import('../../src/modules/microfinance/admin.js');
    const me = { id: viewerId, role: 'mf_viewer', branchIds: [] } as never;
    for (const key of ['mf.rbac.view', 'mf.rbac.manage']) {
      await expect(setOverride(me, 'user', viewerId, { key, effect: 'deny', reason: 'self' })).rejects.toMatchObject({ code: 'BUSINESS_RULE', details: { reason: 'SELF_LOCKOUT' } });
    }
    // denying someone else is allowed
    expect((await sa.put(MF(`/rbac/overrides/user/${viewerId}`), { key: 'mf.rbac.view', effect: 'deny', reason: 'someone else may be denied' })).status).toBe(204);
  });
});
