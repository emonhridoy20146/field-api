import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, login, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';

// Audit 2026-12-13 (item 8): /assignments, /devices and /handovers answer bare arrays and used to cut off silently.
// Now a short page says so (X-Truncated, X-Next-Cursor) and `limit` / `cursor` walk the rest. Old clients: same body.
let t: TestApp;
let s: Seeded;

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t, { flagsOn: true });
  await deltaSync();
  const ids = await Promise.all(['100245', '100246', '100247'].map(async (e) => (await getByErpId(e))!.id));
  for (const [i, id] of ids.entries()) {
    t.clock.advance(60_000 * (i + 1));
    await applyAssignments([{ customerId: id, assigneeId: s.fs1.id }]);
  }
  for (const phone of ['01700000003', '01700000004']) await login(t.app, phone, { deviceId: `dev-${phone}` });
});
afterAll(async () => t.close());

async function walk(path: string, limit: number) {
  const c = await as(t, '01700000002');
  const all: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const sep = path.includes('?') ? '&' : '?';
    const r: { status: number; body: unknown; headers: Record<string, unknown> } = await c.get(`${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    expect(r.status).toBe(200);
    all.push(...(r.body as { id: string }[]).map((x) => x.id));
    cursor = (r.headers['x-next-cursor'] as string | undefined) ?? null;
    if (cursor) expect(r.headers['x-truncated']).toBe('true');
    pages++;
  } while (cursor && pages < 20);
  return all;
}

describe('bare-array lists say when they are cut (audit item 8)', () => {
  it('assignments: one per page walks the same rows as one page, none twice', async () => {
    const bm = await as(t, '01700000002');
    const full = await bm.get('/assignments');
    expectConforms('GET', '/assignments', 200, full.body);
    expect(full.headers['x-truncated']).toBeUndefined();
    const paged = await walk('/assignments', 1);
    expect(paged).toEqual(full.body.map((x: { id: string }) => x.id));
    expect(new Set(paged).size).toBe(paged.length);
  });

  it('devices: paging works; a branch out of scope is an empty list, not all of mine', async () => {
    const bm = await as(t, '01700000002');
    const full = await bm.get('/devices');
    expect(full.body.length).toBeGreaterThanOrEqual(2);
    expect(await walk('/devices', 1)).toEqual(full.body.map((x: { id: string }) => x.id));
    const other = await bm.get(`/devices?branchId=${s.branchB}`);
    expect(other.status).toBe(200);
    expect(other.body).toEqual([]);
  });

  it('a damaged cursor is 400', async () => {
    const bm = await as(t, '01700000002');
    expect((await bm.get('/handovers?cursor=eyJhdCI6MX0')).status).toBe(400);
  });
});
