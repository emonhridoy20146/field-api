import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';

// 1.93.0: GET /broadcasts/{id}, sync loader and bootstrap snapshot for `broadcast` with the list's scope.
let t: TestApp;

let id = '';
type Item = { entity: string; id: string; data: Record<string, unknown> };

const bootstrapBroadcasts = async (phone: string) => {
  const c = await as(t, phone);
  const out: Item[] = [];
  let cursor: string | null = null;
  do {
    const r: { body: { items: Item[]; nextCursor: string | null } } = await c.get(`/sync/bootstrap?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    out.push(...r.body.items);
    cursor = r.body.nextCursor;
  } while (cursor);
  return out.filter((i) => i.entity === 'broadcast');
};

beforeAll(async () => {
  t = await createTestApp();
  await seedBasics(t, { flagsOn: true });
  const bm = await as(t, '01700000002');
  const b = await bm.post('/broadcasts', { title: { bn: 'সভা' }, body: { bn: 'কাল ৯টায়' }, requireAck: true });
  expect(b.status).toBe(201);
  id = b.body.id;
});
afterAll(async () => t.close());

describe('reading one broadcast (1.93.0)', () => {
  it('recipients and senders in scope read it; others get 404; no token 401', async () => {
    const fs = await (await as(t, '01700000003')).get(`/broadcasts/${id}`);
    expect(fs.status).toBe(200);
    expectConforms('GET', '/broadcasts/{id}', 200, fs.body);
    expect(fs.body).toMatchObject({ id, acked: false });
    // a super admin is not a recipient (default roles: field staff) but reads it; no ack is counted for them
    const sa = await (await as(t, '01700000001')).get(`/broadcasts/${id}`);
    expect(sa.status).toBe(200);
    expect(sa.body.ackCount).toBe(0);
    expect((await (await as(t, '01700000002')).get(`/broadcasts/${id}`)).status).toBe(200); // the sender
    const other = await (await as(t, '01700000005')).get(`/broadcasts/${id}`); // field staff of branch B, not a recipient
    expect(other.status).toBe(404);
    expectConforms('GET', '/broadcasts/{id}', 404, other.body);
    expect((await (await as(t, '01700000003')).get(`/broadcasts/${'a'.repeat(24)}`)).status).toBe(404);
    expect((await (await as(t, '01700000003')).get('/broadcasts/nope')).status).toBe(404);
    expect((await client(t.app).get(`/broadcasts/${id}`)).status).toBe(401);
  });

  it('a fresh phone gets it in the bootstrap: recipients and senders in scope, not others', async () => {
    expect((await bootstrapBroadcasts('01700000003')).map((i) => i.id)).toContain(id);
    expect((await bootstrapBroadcasts('01700000001')).map((i) => i.id)).toContain(id);
    expect((await bootstrapBroadcasts('01700000005')).map((i) => i.id)).not.toContain(id);
  });

  it('a broadcast to every branch is in scope for a branch manager who is not a recipient', async () => {
    const sa = await as(t, '01700000001');
    const all = await sa.post('/broadcasts', { title: { bn: 'সবাই' }, body: { bn: 'সব শাখা' } });
    expect(all.status).toBe(201);
    expect(all.body.branchIds).toEqual([]);
    const bm = await as(t, '01700000002'); // branch A manager; default roles are field staff only
    expect((await bm.get(`/broadcasts/${all.body.id}`)).status).toBe(200);
    expect((await bm.get('/broadcasts')).body.items.map((b: { id: string }) => b.id)).toContain(all.body.id);
    expect((await bootstrapBroadcasts('01700000002')).map((i) => i.id)).toContain(all.body.id);
    expect((await (await as(t, '01700000003')).get(`/broadcasts/${all.body.id}`)).status).toBe(200); // a recipient
  });

  it('older than 60 days is not in the bootstrap', async () => {
    t.clock.advance(61 * 86_400_000);
    expect((await bootstrapBroadcasts('01700000003')).map((i) => i.id)).not.toContain(id);
  });
});
