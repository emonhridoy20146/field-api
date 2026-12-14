import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, client, createTestApp, seedBasics, PASSWORD, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { createSystemUser } from '../../src/modules/users/index.js';
import { setSystem } from '../../src/modules/settings/index.js';

// 1.105.0 (FR-COL-019): a staff member gets the manager(s) of their own branch for a "call manager" button.
let t: TestApp;
let s: Seeded;

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t, { flagsOn: true });
  // an area manager covering both branches; branch B has no branch manager of its own
  await createSystemUser({ name: { en: 'Area Boss', bn: 'এরিয়া' }, phone: '01700000041', role: 'area_manager', branchIds: [s.branchA, s.branchB], employeeCode: 'AM041', password: PASSWORD });
});
afterAll(async () => t.close());

describe('GET /collections/contacts (1.105.0)', () => {
  it('by default (the owner has not decided, OD-45) no phone is given: name and tier only', async () => {
    const r = await (await as(t, '01700000003')).get('/collections/contacts');
    expect(r.status).toBe(200);
    expectConforms('GET', '/collections/contacts', 200, r.body);
    expect(r.body.items).toEqual([{ userId: s.bm.id, name: expect.objectContaining({ en: 'Manager A' }), phone: null, tier: 'branch' }]);
    await setSystem('collections.shareManagerPhone', true); // the owner turns it on for the tests below
  });

  it('a branch-A staff member gets only the branch manager of branch A (not the owner, not the area, not themselves)', async () => {
    const r = await (await as(t, '01700000003')).get('/collections/contacts');
    expect(r.status).toBe(200);
    expectConforms('GET', '/collections/contacts', 200, r.body);
    expect(r.body).toEqual({ branchId: s.branchA, items: [{ userId: s.bm.id, name: { en: 'Manager A', bn: expect.any(String) }, phone: s.bm.phone, tier: 'branch' }] });
  });

  it('a branch with no branch manager falls back to the area manager; never another branch manager', async () => {
    const r = await (await as(t, '01700000005')).get('/collections/contacts');
    expect(r.body.branchId).toBe(s.branchB);
    expect(r.body.items).toHaveLength(1);
    expect(r.body.items[0]).toMatchObject({ name: { en: 'Area Boss' }, phone: '+8801700000041', tier: 'area' });
    expect(r.body.items.some((i: { userId: string }) => i.userId === s.bm.id)).toBe(false);
  });

  it('by default (owner has not decided) no phone: name and tier only; 401 without a token; 403 without collection.record', async () => {
    await setSystem('collections.shareManagerPhone', false);
    const r = await (await as(t, '01700000003')).get('/collections/contacts');
    expect(r.body.items).toEqual([{ userId: s.bm.id, name: expect.objectContaining({ en: 'Manager A' }), phone: null, tier: 'branch' }]);
    expectConforms('GET', '/collections/contacts', 200, r.body);
    await setSystem('collections.shareManagerPhone', true);
    expect((await client(t.app).get('/collections/contacts')).status).toBe(401);
    expect((await (await as(t, '01700000006')).get('/collections/contacts')).status).toBe(403);
  });
});
