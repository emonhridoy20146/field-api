import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, handIn, login, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { getByErpId } from '../../src/modules/customers/index.js';

// Contract 1.84.0: small additions the admin panel asked for.
let t: TestApp;
let customerId = '';
const geo = { lat: 22.7106, lng: 90.3703, accuracyM: 9 };
const BM = '01700000002';
const FS = '01700000003';
const OTHER = '01700000005'; // field staff of the other branch

beforeAll(async () => {
  t = await createTestApp();
  await seedBasics(t, { flagsOn: true });
  await deltaSync();
  customerId = (await getByErpId('100245'))!.id;
});
afterAll(async () => t.close());

describe('visits: note and read by id', () => {
  it('stores the note, returns it on the visit and the list, and reads one visit in scope only', async () => {
    const bm = await as(t, BM);
    const v = await bm.post('/visits', { clientId: randomUUID(), customerId, checkInAt: '2026-11-15T03:30:00Z', outcome: 'not_home', geo: null, geoUnavailableReason: 'no_fix', note: '  Shop closed, neighbour says back on Friday  ' });
    expect(v.status).toBe(201);
    expectConforms('POST', '/visits', 201, v.body);
    expect(v.body.note).toBe('Shop closed, neighbour says back on Friday');
    const one = await bm.get(`/visits/${v.body.id}`);
    expect(one.status).toBe(200);
    expectConforms('GET', '/visits/{id}', 200, one.body);
    expect(one.body).toMatchObject({ id: v.body.id, note: v.body.note });
    // 1.92.0: the same display refs as the list row
    const row = (await bm.get('/visits')).body.items.find((x: { id: string }) => x.id === v.body.id);
    expect(one.body).toMatchObject({ customer: row.customer, user: row.user, businessDate: '2026-11-15', checkInLocalTime: '09:30' });
    expect(one.body.customer.name.bn || one.body.customer.name.en).toBeTruthy();
    expect((await bm.get('/visits')).body.items.find((x: { id: string }) => x.id === v.body.id).note).toBe(v.body.note);
    const plain = await bm.post('/visits', { clientId: randomUUID(), customerId, checkInAt: '2026-11-15T03:40:00Z', outcome: 'not_home', geo: null });
    expect(plain.body.note).toBeNull();
    expect((await bm.post('/visits', { clientId: randomUUID(), customerId, checkInAt: '2026-11-15T03:40:00Z', outcome: 'not_home', geo: null, note: 'x'.repeat(501) })).status).toBe(400);
    expect((await (await as(t, OTHER)).get(`/visits/${v.body.id}`)).status).toBe(404);
    expect((await bm.get(`/visits/${'a'.repeat(24)}`)).status).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: `/api/v1/visits/${v.body.id}` })).statusCode).toBe(401);
  });
});

describe('promises: read by id', () => {
  it('answers one promise in scope, 404 outside it', async () => {
    const fs = await as(t, FS);
    const p = await fs.post('/promises', { clientId: randomUUID(), customerId, promisedDate: '2026-11-17', promisedAmountPoisha: 100_000 });
    expect(p.status).toBe(201);
    const one = await (await as(t, BM)).get(`/promises/${p.body.id}`);
    expect(one.status).toBe(200);
    expectConforms('GET', '/promises/{id}', 200, one.body);
    expect(one.body.id).toBe(p.body.id);
    // 1.92.0: the same display refs as the list row
    expect(one.body.customer).toMatchObject({ id: customerId, code: expect.any(String) });
    expect(one.body.owner).toMatchObject({ id: expect.any(String), name: expect.any(String) });
    expect((await (await as(t, OTHER)).get(`/promises/${p.body.id}`)).status).toBe(404);
    expect((await fs.get('/promises/not-an-id')).status).toBe(404);
  });
});

describe('collections: several methods or non-cash', () => {
  it('filters the rows and the totals the same way', async () => {
    const fs = await as(t, FS);
    const c = (method: string, amountPoisha: number, n: number, extra: Record<string, unknown> = {}) =>
      fs.post('/collections', { clientId: randomUUID(), customerId, amountPoisha, method, recordedAt: '2026-11-15T03:35:00Z', receiptNo: `BRL01-FS014-261115-05${n}0`, geo, ...extra }, { 'idempotency-key': randomUUID() });
    expect((await c('cash', 100_000, 1)).status).toBe(201);
    expect((await c('bkash', 200_000, 2, { transactionRef: 'AB12CD34EF' })).status).toBe(201);
    expect((await c('nagad', 300_000, 3, { transactionRef: '7ABCDEF1' })).status).toBe(201);
    await handIn(fs);
    const bm = await as(t, BM);
    const non = await bm.get('/collections?nonCash=true');
    expectConforms('GET', '/collections', 200, non.body);
    expect(non.body.items.map((x: { method: string }) => x.method).sort()).toEqual(['bkash', 'nagad']);
    expect(non.body.totals).toEqual({ bkash: 200_000, nagad: 300_000 });
    const two = await bm.get('/collections?method=cash,nagad');
    expect(two.body.items.map((x: { method: string }) => x.method).sort()).toEqual(['cash', 'nagad']);
    expect(two.body.totals).toEqual({ cash: 100_000, nagad: 300_000 });
    expect((await bm.get('/collections?method=bkash')).body.items).toHaveLength(1);
    expect((await bm.get('/collections?method=cash,gold')).status).toBe(400);
  });
});

describe('totals and the inbox severity filter', () => {
  it('GET /users says how many match, whatever the page', async () => {
    const sa = await as(t, '01700000001');
    const page = await sa.get('/users?limit=2');
    expectConforms('GET', '/users', 200, page.body);
    expect(page.body.items).toHaveLength(2);
    expect(page.body.total).toBeGreaterThan(2);
    const staff = await sa.get('/users?role=field_staff&limit=1');
    expect(staff.body.total).toBe(3);
    // a manager counts only their own branches
    expect((await (await as(t, BM)).get('/users?role=field_staff')).body.total).toBe(2);
  });

  it('GET /location-proposals carries the full count in X-Total-Count', async () => {
    const fs = await as(t, FS);
    for (const erp of ['100245', '100246']) {
      const id = (await getByErpId(erp))!.id;
      await fs.post(`/customers/${id}/location-proposals`, { clientId: randomUUID(), geo: { lat: 22.7061, lng: 90.3655, accuracyM: 9 } });
    }
    const r = await t.app.inject({ method: 'GET', url: '/api/v1/location-proposals', headers: { authorization: `Bearer ${(await login(t.app, BM)).accessToken}`, 'x-device-id': `dev-${BM}` } });
    expect(r.statusCode).toBe(200);
    expect(r.json().length).toBeGreaterThanOrEqual(1);
    expect(Number(r.headers['x-total-count'])).toBe(r.json().length);
  });

  it('GET /inbox narrows by severity', async () => {
    const bm = await as(t, BM);
    const all = await bm.get('/inbox');
    const severities = new Set(all.body.items.map((i: { severity: string }) => i.severity));
    expect(severities.size).toBeGreaterThan(0);
    const low = await bm.get('/inbox?severity=low');
    expectConforms('GET', '/inbox', 200, low.body);
    expect(low.body.items.every((i: { severity: string }) => i.severity === 'low')).toBe(true);
    const some = await bm.get('/inbox?severity=high,critical');
    expect(some.body.items.every((i: { severity: string }) => ['high', 'critical'].includes(i.severity))).toBe(true);
    expect(low.body.items.length + some.body.items.length).toBeLessThanOrEqual(all.body.items.length);
    expect(low.body.counts).toEqual(all.body.counts);
    expect((await bm.get('/inbox?severity=urgent')).status).toBe(400);
  });
});
