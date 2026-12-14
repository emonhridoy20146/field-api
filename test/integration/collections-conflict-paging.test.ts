import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { getByErpId } from '../../src/modules/customers/index.js';
import { CollectionModel } from '../../src/modules/collections/models/collection.model.js';

// Audit 2026-12-13 (item 3): the conflict queue shrinks while the office resolves it; offset paging skipped rows.
let t: TestApp;
const ids: string[] = [];

beforeAll(async () => {
  t = await createTestApp();
  await seedBasics(t, { flagsOn: true });
  await deltaSync();
  const customerId = (await getByErpId('100246'))!.id;
  const fs = await as(t, '01700000003');
  for (let i = 0; i < 6; i++) {
    const r = await fs.post(
      '/collections',
      { clientId: randomUUID(), customerId, amountPoisha: 10_000 * (i + 1), method: 'cash', recordedAt: '2026-11-15T03:35:00Z', receiptNo: `BRL01-FS014-261115-09${String(i).padStart(2, '0')}`, geo: { lat: 22.7106, lng: 90.3703, accuracyM: 9 } },
      { 'idempotency-key': randomUUID() },
    );
    expect(r.status).toBe(201);
    ids.push(r.body.id as string);
  }
  // Six conflicts; two share a raisedAt so the _id tie-break matters.
  const at = (m: number) => new Date(Date.UTC(2026, 10, 15, 4, m));
  for (const [i, id] of ids.entries()) await CollectionModel.updateOne({ _id: id }, { $set: { status: 'conflict', conflict: { code: 'PLAN_SETTLED', message: { en: 'x', bn: 'x' }, raisedAt: at(i < 2 ? 0 : i) } } });
});
afterAll(async () => t.close());

describe('GET /collections/conflicts paging (audit item 3)', () => {
  it('resolving the first page does not skip anything on the next page', async () => {
    const bm = await as(t, '01700000002');
    const p1 = await bm.get('/collections/conflicts?limit=2');
    expect(p1.status).toBe(200);
    expectConforms('GET', '/collections/conflicts', 200, p1.body);
    const seen = p1.body.items.map((x: { id: string }) => x.id);
    expect(seen).toHaveLength(2);
    // the office resolves the two it just saw
    await CollectionModel.updateMany({ _id: { $in: seen } }, { $set: { status: 'resolved_posted' } });
    let cursor = p1.body.nextCursor as string | null;
    while (cursor) {
      const p = await bm.get(`/collections/conflicts?limit=2&cursor=${encodeURIComponent(cursor)}`);
      seen.push(...p.body.items.map((x: { id: string }) => x.id));
      cursor = p.body.nextCursor;
    }
    expect([...seen].sort()).toEqual([...ids].sort()); // all six, none twice
  });

  it('a damaged cursor is 400, not 500', async () => {
    const bm = await as(t, '01700000002');
    const bad = Buffer.from(JSON.stringify({ r: 'nope', v: 'x', id: 'y' })).toString('base64url');
    expect((await bm.get(`/collections/conflicts?cursor=${bad}`)).status).toBe(400);
  });
});
