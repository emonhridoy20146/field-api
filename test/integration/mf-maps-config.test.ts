import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { mfConn, seedMfStaging } from '../../src/modules/microfinance/index.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';
import { setSystem } from '../../src/modules/settings/index.js';

// 1.104.0 (owner approval 2026-12-14): Ashar Alo reads the owner's one map choice; same answer as /maps/config (core/maps).
let t: TestApp;
const PW = 'Mf-Test-Pass-1';
const login = (phone: string, password = PW) => t.app.inject({ method: 'POST', url: '/api/v1/mf/auth/login', payload: { login: phone, password } });
let mf: ReturnType<typeof client>;

beforeAll(async () => {
  t = await createTestApp({ env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
  await seedBasics(t, { flagsOn: true });
  await setFlagSystem('module.microfinance', true);
  await seedMfStaging(PW);
  await client(t.app, (await login('01700000101')).json().accessToken).post('/mf/auth/password/change', { current: PW, next: 'Mf-New-Pass-22' });
  mf = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});

describe('GET /mf/maps/config (1.104.0)', () => {
  it('answers like /maps/config from the same owner setting', async () => {
    await setSystem('map.providers', { admin: { provider: 'osm' }, app: { provider: 'maptiler' } });
    await setSystem('map.keys', { maptiler: 'abcdefghijklmnop1234' });
    const r = await mf.get('/mf/maps/config?client=app');
    expect(r.status).toBe(200);
    expectConforms('GET', '/mf/maps/config', 200, r.body);
    expect(r.body).toMatchObject({ client: 'app', configuredProvider: 'maptiler', provider: 'maptiler', problem: null });
    const howlader = await (await as(t, '01700000003')).get('/maps/config?client=app');
    expect(r.body).toEqual(howlader.body);
  });

  it('400 without a valid client; 401 without a token; a Howlader token is refused', async () => {
    expect((await mf.get('/mf/maps/config?client=tv')).status).toBe(400);
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/mf/maps/config?client=app' })).statusCode).toBe(401);
    expect((await (await as(t, '01700000003')).get('/mf/maps/config?client=app')).status).toBe(401);
  });
});
