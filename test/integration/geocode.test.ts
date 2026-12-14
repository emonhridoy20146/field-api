import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { GeocodeCacheModel, setGeocodeFetch } from '../../src/modules/system/geocode.js';

// 1.97.0 (FR-SET-006, ADR-088): reverse geocoding for pin suggestions through Barikoi; the key never leaves the server.
let t: TestApp;
const KEY = 'bkoi_test_key_123456';
let calls: string[] = [];
let answer: () => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
const PLACE = { place: { address: 'House 12, Road 3, Barishal Sadar', address_bn: 'বাড়ি ১২, রোড ৩, বরিশাল সদর', area: 'Barishal Sadar', city: 'Barishal', district: 'Barishal', postCode: 8200 }, status: 200 };

beforeAll(async () => {
  t = await createTestApp();
  await seedBasics(t, { flagsOn: true });
  setGeocodeFetch(async (url) => {
    calls.push(url);
    return answer();
  });
});
afterAll(async () => t.close());
beforeEach(async () => {
  calls = [];
  answer = async () => ({ ok: true, status: 200, json: async () => PLACE });
  await GeocodeCacheModel.deleteMany({});
});

const set = async (changes: Record<string, unknown>) => expect((await (await as(t, '01700000001')).patch('/settings', { changes, reason: 'geocode test' })).status).toBe(200);
const reverse = async (q: string, phone = '01700000003') => (await as(t, phone)).get(`/geocode/reverse?${q}`);

describe('GET /geocode/reverse (1.97.0)', () => {
  it('off without a Barikoi key: available false, no call', async () => {
    const r = await reverse('lat=22.7105&lng=90.3702');
    expect(r.status).toBe(200);
    expectConforms('GET', '/geocode/reverse', 200, r.body);
    expect(r.body).toEqual({ available: false, provider: null, address: null, cached: false, problem: 'KEY_MISSING' });
    expect(calls).toHaveLength(0);
  });

  it('asks Barikoi once with the key, maps the address, then answers nearby points from the cache; the key is never returned', async () => {
    await set({ 'map.keys': { barikoi: KEY } });
    const r = await reverse('lat=22.71051&lng=90.37022');
    expect(r.status).toBe(200);
    expectConforms('GET', '/geocode/reverse', 200, r.body);
    expect(r.body).toEqual({ available: true, provider: 'barikoi', cached: false, problem: null, address: { line: 'House 12, Road 3, Barishal Sadar', lineBn: 'বাড়ি ১২, রোড ৩, বরিশাল সদর', area: 'Barishal Sadar', city: 'Barishal', district: 'Barishal', postCode: '8200' } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(`api_key=${KEY}`);
    expect(calls[0]).toContain('latitude=22.71051');
    expect(JSON.stringify(r.body)).not.toContain(KEY);
    // ~4 m away: same rounded point, no second call
    const again = await reverse('lat=22.71053&lng=90.37018');
    expect(again.body).toMatchObject({ cached: true, address: { city: 'Barishal' } });
    expect(calls).toHaveLength(1);
  });

  it('a provider failure is 200 with a problem; a refused key says so', async () => {
    await set({ 'map.keys': { barikoi: KEY } });
    answer = async () => ({ ok: false, status: 401, json: async () => ({}) });
    expect((await reverse('lat=22.70&lng=90.36')).body).toMatchObject({ available: true, address: null, problem: 'KEY_REFUSED' });
    answer = async () => {
      throw new Error('timeout');
    };
    expect((await reverse('lat=22.71&lng=90.36')).body).toMatchObject({ address: null, problem: 'UNREACHABLE' });
    expect(await GeocodeCacheModel.countDocuments()).toBe(0); // failures are not cached
  });

  it('the owner can turn it off', async () => {
    await set({ 'map.keys': { barikoi: KEY }, 'map.reverseGeocode': false });
    expect((await reverse('lat=22.7105&lng=90.3702')).body).toMatchObject({ available: false, problem: 'TURNED_OFF' });
    expect(calls).toHaveLength(0);
    await set({ 'map.reverseGeocode': true });
  });

  it('400 bad or outside Bangladesh; 401 without a token; 403 without customer.location.propose', async () => {
    expect((await reverse('lat=abc&lng=90.37')).status).toBe(400);
    const london = await reverse('lat=51.5&lng=-0.12');
    expect(london.status).toBe(400);
    expect(london.body.details.rule).toBe('OUTSIDE_BANGLADESH');
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/geocode/reverse?lat=22.7&lng=90.37' })).statusCode).toBe(401);
    const vw = await reverse('lat=22.7105&lng=90.3702', '01700000006');
    expect(vw.status).toBe(403);
    expect(vw.body.details.permission).toBe('customer.location.propose');
  });
});
