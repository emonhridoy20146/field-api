import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, login, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn } from '../../src/modules/microfinance/index.js';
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
  it('with no MF super admin yet, the Howlader super admin becomes the first one; the second call reuses it', async () => {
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
});
