import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';

// Managers never reach above or beside themselves: sessions of office admin roles, and permission overrides
// outside their own branches, on themselves, or for keys they do not hold.
let t: TestApp;
let s: Seeded;
const SA = '01700000001';
const BM = '01700000002';
const FS = '01700000003';

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t, { flagsOn: true });
});
afterAll(async () => t.close());

describe('sessions of other people (device.manage)', () => {
  it('a branch manager lists and ends field staff sessions of the branch, never a super admin\'s', async () => {
    const sa = await as(t, SA);
    await as(t, FS);
    const bm = await as(t, BM);
    const saSessions = (await sa.get('/auth/sessions')).body as { id: string }[];
    expect(saSessions.length).toBeGreaterThan(0);
    // the super admin is of the manager's branch too, and still out of reach
    expect((await bm.get(`/auth/sessions?userId=${s.sa.id}`)).body).toEqual([]);
    expect((await bm.delete(`/auth/sessions/${saSessions[0]!.id}`)).status).toBe(404);
    expect((await sa.get('/auth/me')).status).toBe(200); // still signed in

    const staff = (await bm.get(`/auth/sessions?userId=${s.fs1.id}`)).body as { id: string }[];
    expect(staff.length).toBeGreaterThan(0);
    expect((await bm.delete(`/auth/sessions/${staff[0]!.id}`)).status).toBe(204);
    // other branch: nothing, as before
    expect((await bm.get(`/auth/sessions?userId=${s.fsB.id}`)).body).toEqual([]);
    // the super admin reaches everyone
    expect(((await sa.get(`/auth/sessions?userId=${s.bm.id}`)).body as unknown[]).length).toBeGreaterThan(0);
    // a field staff member has no device.manage
    expect((await (await as(t, FS)).get(`/auth/sessions?userId=${s.fs2.id}`)).status).toBe(403);
  });
});

describe('rbac.manage held by override', () => {
  it('changes only keys the manager holds, for staff of their own branches, never for themselves or a role above', async () => {
    const sa = await as(t, SA);
    expect((await sa.put(`/rbac/overrides/user/${s.bm.id}`, { changes: [{ key: 'rbac.manage', effect: 'allow' }], reason: 'delegate staff permissions' })).status).toBe(200);
    const bm = await as(t, BM);
    const put = (path: string, body: Record<string, unknown>) => bm.put(`/rbac/overrides/${path}`, { reason: 'test change', ...body });

    // a key the manager holds, for a field staff member of the branch
    expect((await put(`user/${s.fs1.id}`, { changes: [{ key: 'collection.record', effect: 'deny' }] })).status).toBe(200);
    expect((await put(`user/${s.fs1.id}`, { changes: [{ key: 'collection.record', effect: 'inherit' }] })).status).toBe(200);
    // a key the manager does not hold
    const notHeld = await put(`user/${s.fs1.id}`, { changes: [{ key: 'settings.manage', effect: 'allow' }] });
    expect(notHeld.status).toBe(403);
    expect(notHeld.body.details).toMatchObject({ reason: 'PERMISSION_NOT_HELD', keys: ['settings.manage'] });
    // themselves
    const own = await put(`user/${s.bm.id}`, { changes: [{ key: 'collection.record', effect: 'allow' }] });
    expect(own.status).toBe(403);
    expect(own.body.details.reason).toBe('OWN_PERMISSIONS');
    // another branch: like a user that does not exist
    expect((await put(`user/${s.fsB.id}`, { changes: [{ key: 'collection.record', effect: 'deny' }] })).status).toBe(404);
    expect((await put(`branch/${s.branchB}`, { role: 'field_staff', changes: [{ key: 'collection.record', effect: 'deny' }] })).status).toBe(404);
    // own branch: field staff yes, the manager role no
    expect((await put(`branch/${s.branchA}`, { role: 'viewer', changes: [{ key: 'collection.view', effect: 'deny' }] })).status).toBe(200);
    expect((await put(`branch/${s.branchA}`, { role: 'viewer', changes: [{ key: 'collection.view', effect: 'inherit' }] })).status).toBe(200);
    const above = await put(`branch/${s.branchA}`, { role: 'branch_manager', changes: [{ key: 'collection.record', effect: 'allow' }] });
    expect(above.status).toBe(403);
    // the super admin is not limited
    expect((await sa.put(`/rbac/overrides/user/${s.fsB.id}`, { changes: [{ key: 'settings.manage', effect: 'deny' }], reason: 'super admin may' })).status).toBe(200);
    expect((await sa.put(`/rbac/overrides/user/${s.bm.id}`, { changes: [{ key: 'rbac.manage', effect: 'inherit' }], reason: 'undo the delegation' })).status).toBe(200);
  });
});
