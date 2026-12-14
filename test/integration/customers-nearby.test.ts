import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { seedDoc } from '../helpers/customer-seed.js';
import { CustomerModel } from '../../src/modules/customers/models/customer.model.js';

// Audit 2026-12-13 (item 1): sort=distance read at most 2000 rows of the radius in no order and sorted those, so with more
// than 2000 customers in the radius the nearest could be missing. The database now orders by distance ($geoNear).
let t: TestApp;
let s: Seeded;
const HERE = { lat: 22.71, lng: 90.37 };

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t);
  const doc = (i: number, prefix: string, lng: number, lat: number) => ({ ...seedDoc(i, s.branchA, prefix, s.fs1.id), plans: [], location: { type: 'Point', coordinates: [lng, lat] } });
  // 2,050 customers about 25 km away, stored first; then 3 customers a few metres from HERE.
  await CustomerModel.insertMany(Array.from({ length: 2050 }, (_, i) => doc(i, 'F', 90.6 + (i % 50) / 10_000, 22.8 + Math.floor(i / 50) / 10_000)));
  await CustomerModel.insertMany([0, 1, 2].map((i) => doc(i, 'N', HERE.lng + i / 100_000, HERE.lat)));
});
afterAll(async () => t.close());

describe('GET /customers?sort=distance (audit item 1)', () => {
  it('the nearest customers come first even with more than 2000 in the radius', async () => {
    const bm = await as(t, '01700000002');
    const r = await bm.get(`/customers?sort=distance&near=${HERE.lat},${HERE.lng}&radiusM=100000&limit=5`);
    expect(r.status).toBe(200);
    const codes = r.body.items.map((x: { code: string }) => x.code);
    expect(codes.slice(0, 3)).toEqual(['CN0', 'CN1', 'CN2']);
    const d = r.body.items.map((x: { distanceM: number }) => x.distanceM);
    expect(d).toEqual([...d].sort((a, b) => a - b));
    expect(r.body.nextCursor).toBeTruthy();
  });

  it('the radius still limits the answer', async () => {
    const bm = await as(t, '01700000002');
    const r = await bm.get(`/customers?sort=distance&near=${HERE.lat},${HERE.lng}&radiusM=1000&limit=50`);
    expect(r.body.items.map((x: { code: string }) => x.code)).toEqual(['CN0', 'CN1', 'CN2']);
    expect(r.body.nextCursor).toBeNull();
  });
});

describe('GET /customers/map over more than 5000 customers (audit item 9)', () => {
  it('says the box was cut and how many it really holds', async () => {
    const doc = (i: number) => ({ ...seedDoc(i, s.branchA, 'M', s.fs1.id), plans: [], location: { type: 'Point', coordinates: [90.6 + (i % 60) / 10_000, 22.85 + Math.floor(i / 60) / 10_000] } });
    await CustomerModel.insertMany(Array.from({ length: 3000 }, (_, i) => doc(i))); // 2,053 + 3,000 > 5,000
    const bm = await as(t, '01700000002');
    const big = await bm.get('/customers/map?bbox=90.30,22.60,90.70,22.95&zoom=9');
    expect(big.status).toBe(200);
    expect(big.body).toMatchObject({ truncated: true, totalInBox: 5053 });
    const drawn = big.body.clusters.reduce((n: number, c: { count: number }) => n + c.count, 0);
    expect(drawn).toBe(5000);
    const small = await bm.get(`/customers/map?bbox=90.36,22.70,90.38,22.72&zoom=16`);
    expect(small.body).toMatchObject({ truncated: false, totalInBox: 3 });
  });
});
