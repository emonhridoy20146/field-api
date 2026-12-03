import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, client, createTestApp, login, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

// 1.63.0 (FR-DSH-004, NFR-PERF-005): GET /admin/summary, and ETag / 304 + Server-Timing on the admin reads.
let t: TestApp;
let s: Seeded;
const SA = '01700000001';
const BM = '01700000002';
const FS1 = '01700000003';
const FS2 = '01700000004';
const geo = { lat: 22.7, lng: 90.37, accuracyM: 8 };
const web = async (phone: string) => client(t.app, (await login(t.app, phone, { client: 'web', deviceId: `web-${phone}` })).accessToken);

beforeAll(async () => {
  t = await createTestApp(); // Sunday 2026-11-15 10:00 Dhaka
  s = await seedBasics(t);
  expect((await (await as(t, FS1)).post('/attendance/events', { clientId: randomUUID(), type: 'work_in', at: '2026-11-15T03:50:00Z', geo })).status).toBe(201);
  expect((await (await as(t, FS2)).post('/leave-requests', { type: 'sick', from: '2026-11-17', to: '2026-11-18', reason: 'fever' })).status).toBe(201);
});
afterAll(async () => t.close());

describe('GET /admin/summary', () => {
  it('401, 403, 400 unknown parameter, out-of-scope branch 404', async () => {
    expect((await client(t.app).get('/admin/summary')).status).toBe(401);
    const fs = await (await as(t, FS1)).get('/admin/summary');
    expect(fs.status).toBe(403);
    expectConforms('GET', '/admin/summary', 403, fs.body);
    const bm = await web(BM);
    const bad = await bm.get('/admin/summary?userId=x');
    expect(bad.status).toBe(400);
    expectConforms('GET', '/admin/summary', 400, bad.body);
    const out = await bm.get(`/admin/summary?branchId=${s.branchB}`);
    expect(out.status).toBe(404);
    expectConforms('GET', '/admin/summary', 404, out.body);
  });

  it('the hub counts in the caller scope; ETag answers 304 until something changes', async () => {
    const bm = await web(BM);
    const r = await bm.get('/admin/summary');
    expect(r.status).toBe(200);
    expectConforms('GET', '/admin/summary', 200, r.body);
    expect(r.body).toMatchObject({
      date: '2026-11-15',
      branchId: null,
      attendance: { present: 1, onDutyNow: 1 },
      approvals: { leave: 1, pins: 0, devices: 0, deposits: 0 },
      attention: { open: expect.any(Number) },
      cash: { onHandPoisha: 0 },
      promises: { dueToday: 0 },
      erp: { mode: expect.any(String) },
    });
    expect(r.headers['server-timing']).toMatch(/^app;dur=\d+(\.\d)?$/);
    const etag = r.headers.etag as string;
    expect((await bm.get('/admin/summary', { 'if-none-match': etag })).status).toBe(304);
    // fs2 checks in: the answer and its tag change
    expect((await (await as(t, FS2)).post('/attendance/events', { clientId: randomUUID(), type: 'work_in', at: '2026-11-15T03:55:00Z', geo })).status).toBe(201);
    const next = await bm.get('/admin/summary', { 'if-none-match': etag });
    expect(next.status).toBe(200);
    expect(next.body.attendance.present).toBe(2);
    // a branch the manager runs; a super admin sees the other branch
    expect((await bm.get(`/admin/summary?branchId=${s.branchA}`)).body.branchId).toBe(s.branchA);
    const other = await (await web(SA)).get(`/admin/summary?branchId=${s.branchB}`);
    expect(other.body).toMatchObject({ attendance: { present: 0 }, approvals: { leave: 0 } });
  });

  it('a module that is off is null', async () => {
    await setFlagSystem('module.cash', false);
    const r = await (await web(SA)).get('/admin/summary');
    expectConforms('GET', '/admin/summary', 200, r.body);
    expect(r.body.cash).toBeNull();
    expect(r.body.approvals.deposits).toBeNull();
    await setFlagSystem('module.cash', true);
  });
});

describe('ETag / 304 on the admin reads (NFR-PERF-005)', () => {
  it('dashboard, attendance days, reports: same answer → 304; data-quality ignores generatedAt', async () => {
    const bm = await web(BM);
    for (const url of [
      '/dashboard/overview',
      '/attendance/days?from=2026-11-01&to=2026-11-15',
      '/reports/staff-performance?period=daily&date=2026-11-15',
      '/reports/branch-trends?from=2026-11-01&to=2026-11-15',
      '/reports/reconciliation?date=2026-11-15',
      '/reports/data-quality',
    ]) {
      const r = await bm.get(url);
      expect(r.status, url).toBe(200);
      expect(r.headers.etag, url).toMatch(/^W\/"/);
      expect(r.headers['cache-control'], url).toBe('private, no-cache');
      t.clock.advance(1_000);
      expect((await bm.get(url, { 'if-none-match': r.headers.etag as string })).status, url).toBe(304);
    }
  });
});
