import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { as, client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { AuditLogModel } from '../../src/modules/audit/models/audit-log.model.js';
import { resetMapCaches, setMapFetch } from '../../src/modules/system/maps.js';

// 1.95.0 (FR-SET-005, ADR-085): map provider per client, keys sensitive, OSM fallback, key test.
let t: TestApp;
const MAPTILER = 'AbCdEfGhIjKlMnOpQrSt';
const GOOGLE = 'AIza' + 'x'.repeat(35);
let calls: string[] = [];
let answer: (url: string) => Promise<{ ok: boolean; status: number; json?: () => Promise<unknown> }> = async () => ({ ok: true, status: 200 });

beforeAll(async () => {
  t = await createTestApp();
  await seedBasics(t, { flagsOn: true });
  setMapFetch(async (url) => {
    calls.push(url);
    return answer(url);
  });
});
afterAll(async () => t.close());
beforeEach(() => {
  calls = [];
  resetMapCaches();
  answer = async () => ({ ok: true, status: 200 });
});

const set = async (changes: Record<string, unknown>) => (await as(t, '01700000001')).patch('/settings', { changes, reason: 'map test' });
const config = async (c: 'web' | 'app', phone = '01700000003') => (await as(t, phone)).get(`/maps/config?client=${c}`);

describe('GET /maps/config (1.95.0)', () => {
  it('OSM by default for both clients; 401 without a token; 400 for an unknown client', async () => {
    const r = await config('app');
    expect(r.status).toBe(200);
    expectConforms('GET', '/maps/config', 200, r.body);
    expect(r.body).toMatchObject({ client: 'app', provider: 'osm', configuredProvider: 'osm', problem: null, tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', offline: { allowed: false }, fallback: { provider: 'osm' } });
    expect((await client(t.app).get('/maps/config?client=app')).status).toBe(401);
    expect((await (await as(t, '01700000003')).get('/maps/config?client=tv')).status).toBe(400);
  });

  it('a provider without its key falls back to OSM and says why', async () => {
    expect((await set({ 'map.providers': { admin: { provider: 'barikoi' }, app: { provider: 'osm' } } })).status).toBe(200);
    const r = await config('web');
    expect(r.body).toMatchObject({ configuredProvider: 'barikoi', provider: 'osm', problem: 'KEY_MISSING' });
  });

  it('each client gets its own provider, with the key in the URL', async () => {
    expect((await set({ 'map.keys': { maptiler: MAPTILER }, 'map.providers': { admin: { provider: 'osm' }, app: { provider: 'maptiler', maxZoom: 18 } } })).status).toBe(200);
    const app = await config('app');
    expectConforms('GET', '/maps/config', 200, app.body);
    expect(app.body).toMatchObject({ provider: 'maptiler', problem: null, maxZoom: 18 });
    expect(app.body.tileUrl).toContain(`key=${MAPTILER}`);
    expect(app.body.styleUrl).toContain('style.json');
    expect((await config('web')).body.provider).toBe('osm');
  });

  it('Google gets a Map Tiles session; a refused session falls back to OSM', async () => {
    answer = async (url) => (url.includes('createSession') ? { ok: true, status: 200, json: async () => ({ session: 'sess-1' }) } : { ok: true, status: 200 });
    await set({ 'map.keys': { google: GOOGLE }, 'map.providers': { admin: { provider: 'google' }, app: { provider: 'osm' } } });
    const ok = await config('web', '01700000001');
    expect(ok.body.provider).toBe('google');
    expect(ok.body.tileUrl).toContain('session=sess-1');
    resetMapCaches();
    answer = async () => ({ ok: false, status: 403 });
    expect((await config('web', '01700000001')).body).toMatchObject({ provider: 'osm', problem: 'PROVIDER_UNAVAILABLE', configuredProvider: 'google' });
  });

  it('offline is allowed only when the owner allows it and the provider terms permit it', async () => {
    await set({ 'map.offline': { allowed: true, maxAreaKm2: 50, maxZoom: 17 }, 'map.providers': { admin: { provider: 'osm' }, app: { provider: 'maptiler' } } });
    expect((await config('app')).body.offline.allowed).toBe(false); // MapTiler Cloud: offline only self-hosted
    expect((await config('web')).body.offline.allowed).toBe(false); // OSM public tiles: never
    await set({ 'map.providers': { admin: { provider: 'osm' }, app: { provider: 'custom', url: 'https://tiles.example.com/{z}/{x}/{y}.png', attribution: 'Own tiles' } } });
    expect((await config('app')).body).toMatchObject({ provider: 'custom', attribution: 'Own tiles', offline: { allowed: true, maxAreaKm2: 50, maxZoom: 17 } });
    // 1.101.0: what may be saved, how much, how fast, for how long, and the terms note
    const app = (await config('app')).body;
    expectConforms('GET', '/maps/config', 200, app);
    expect(app.offline).toMatchObject({ downloadUrl: 'https://tiles.example.com/{z}/{x}/{y}.png', maxTiles: 20_000, maxRequestsPerSecond: 2, refreshDays: 30 });
    expect(app.offline.termsNote.en).toContain('own map server');
    const web = (await config('web')).body;
    expect(web.offline).toMatchObject({ allowed: false, downloadUrl: null });
    expect(web.offline.termsNote.en).toContain('OpenStreetMap');
    expect((await set({ 'map.offline': { allowed: true, maxAreaKm2: 50, maxZoom: 17, maxTiles: 5000, maxRequestsPerSecond: 4, refreshDays: 14 } })).status).toBe(200);
    expect((await config('app')).body.offline).toMatchObject({ maxTiles: 5000, maxRequestsPerSecond: 4, refreshDays: 14 });
  });

  it('settings validate the shapes and key formats', async () => {
    expect((await set({ 'map.keys': { google: 'not-a-key' } })).status).toBe(400);
    expect((await set({ 'map.providers': { admin: { provider: 'custom' }, app: { provider: 'osm' } } })).status).toBe(400); // custom needs url
    expect((await set({ 'map.providers': { admin: { provider: 'osm', url: 'http://plain.example.com/{z}/{x}/{y}.png' }, app: { provider: 'osm' } } })).status).toBe(400);
    expect((await set({ 'map.offline': { allowed: true, maxAreaKm2: 0, maxZoom: 16 } })).status).toBe(400);
    expect((await set({ 'map.offline': { allowed: true, maxAreaKm2: 10, maxZoom: 16, maxTiles: 10 } })).status).toBe(400);
  });
});

describe('map keys stay secret', () => {
  it('never in the audit log, hidden from users who cannot manage settings', async () => {
    await set({ 'map.keys': { maptiler: MAPTILER } });
    const entries = await AuditLogModel.find({ action: 'settings.changed', entityId: 'map.keys' }).lean();
    expect(entries.length).toBeGreaterThan(0);
    expect(JSON.stringify(entries)).not.toContain(MAPTILER);
    expect(JSON.stringify(entries)).not.toContain(GOOGLE);
    const fs = await as(t, '01700000003');
    expect(Object.keys((await fs.get('/settings')).body)).not.toContain('map.keys');
    const cat = (await fs.get('/settings/catalog')).body;
    expect(JSON.stringify(cat)).not.toContain(MAPTILER);
  });
});

describe('POST /maps/test-key (1.95.0)', () => {
  it('settings.manage only; checks one tile; never echoes the key', async () => {
    expect((await (await as(t, '01700000003')).post('/maps/test-key', { provider: 'maptiler' })).status).toBe(403);
    const sa = await as(t, '01700000001');
    const ok = await sa.post('/maps/test-key', { provider: 'maptiler', key: MAPTILER });
    expect(ok.status).toBe(200);
    expectConforms('POST', '/maps/test-key', 200, ok.body);
    expect(ok.body).toEqual({ ok: true, httpStatus: 200, message: 'OK' });
    expect(calls[0]).toContain('/12/3076/1768.png');
    expect(JSON.stringify(ok.body)).not.toContain(MAPTILER);
    answer = async () => ({ ok: false, status: 403 });
    expect((await sa.post('/maps/test-key', { provider: 'maptiler', key: MAPTILER })).body.message).toBe('KEY_REFUSED');
    answer = async () => {
      throw new Error('timeout');
    };
    expect((await sa.post('/maps/test-key', { provider: 'maptiler', key: MAPTILER })).body.message).toBe('UNREACHABLE');
    expect((await sa.post('/maps/test-key', { provider: 'google', key: 'wrong' })).status).toBe(400);
    expect((await sa.post('/maps/test-key', { provider: 'barikoi' })).body.message).toBe('KEY_MISSING');
  });
});
