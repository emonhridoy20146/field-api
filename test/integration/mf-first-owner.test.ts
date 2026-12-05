import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, login, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging } from '../../src/modules/microfinance/index.js';
import { MfUser } from '../../src/modules/microfinance/models.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

let t: TestApp;
const MF = (path: string) => `/api/v1/mf${path}`;
let hwTok = '';
let mgrTok = '';

beforeAll(async () => {
  t = await createTestApp({ env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
  await seedBasics(t);
  await setFlagSystem('module.microfinance', true);
  hwTok = (await login(t.app, '01700000001')).accessToken; // Howlader super admin
  mgrTok = (await login(t.app, '01700000002')).accessToken; // a Howlader user who is not a super admin
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});
const exchange = (tok: string) => t.app.inject({ method: 'POST', url: MF('/auth/exchange'), headers: { authorization: `Bearer ${tok}` }, payload: {} });

describe('first MF owner', () => {
  it('a Howlader user who is not a super admin is not linked', async () => {
    expect((await exchange(mgrTok)).statusCode).toBe(404);
  });
  it('the Howlader super admin becomes an MF super admin on first use; the second call reuses it', async () => {
    const a = await exchange(hwTok);
    expect(a.statusCode).toBe(200);
    expect(a.json().user.role).toBe('mf_super_admin');
    const b = await exchange(hwTok);
    expect(b.statusCode).toBe(200);
    expect(b.json().user.id).toBe(a.json().user.id);
    const me = client(t.app, a.json().accessToken);
    const users = await me.get(MF('/users'));
    expect(users.body.items.filter((u: { role: string }) => u.role === 'mf_super_admin')).toHaveLength(1);
  });
  it('a link that was switched off on purpose is not recreated; switching it on again works', async () => {
    await MfUser().updateMany({ phone: /^linked-/ }, { $set: { active: false } });
    expect((await exchange(hwTok)).statusCode).toBe(404);
    await MfUser().updateMany({ phone: /^linked-/ }, { $set: { active: true } });
    expect((await exchange(hwTok)).statusCode).toBe(200);
  });
  it('it also works when other MF super admins already exist', async () => {
    await seedMfStaging('Mf-Test-Pass-1');
    const ex = await exchange(hwTok);
    expect(ex.statusCode).toBe(200);
    const users = await client(t.app, ex.json().accessToken).get(MF('/users'));
    expect(users.body.items.filter((u: { role: string }) => u.role === 'mf_super_admin').length).toBeGreaterThanOrEqual(2);
  });
  it('the linked owner can be edited and given every branch: the unchanged placeholder phone is not re-validated', async () => {
    const seeded = await seedMfStaging('Mf-Test-Pass-1');
    const ex = await exchange(hwTok);
    const me = client(t.app, ex.json().accessToken);
    const mine = (await me.get(MF('/users'))).body.items.find((u: { phone: string }) => /^linked-/.test(u.phone));
    expect(mine).toBeTruthy();
    const r = await me.patch(MF(`/users/${mine.id}`), { name: mine.name, phone: mine.phone, role: 'mf_super_admin', branchIds: seeded.branches, employeeCode: mine.employeeCode });
    expect(r.status).toBe(200);
    expect(r.body.branchIds.sort()).toEqual([...seeded.branches].sort());
  });
  it('the linked owner has no branch list of their own but /auth/me still lists every branch (the customer form needs it)', async () => {
    const seeded = await seedMfStaging('Mf-Test-Pass-1');
    const ex = await exchange(hwTok);
    const me = await client(t.app, ex.json().accessToken).get(MF('/auth/me'));
    expect(me.status).toBe(200);
    expect(me.body.branches.map((b: { id: string }) => b.id).sort()).toEqual([...seeded.branches].sort());
    expect(me.body.homeBranchId).toBeTruthy();
  });
});
