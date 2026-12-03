import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, client, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { record } from '../../src/modules/audit/index.js';

/** 1.61.0: GET /settings/catalog, GET /audit/catalog, readable audit entries, GET /users/directory, User.homeBranch. */
let t: TestApp;
let s: Seeded;
const SA = '01700000001';
const BM = '01700000002';
const FS = '01700000003';

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t);
});
afterAll(async () => t.close());

describe('GET /settings/catalog (FR-SET-004)', () => {
  it('settings.manage: every setting with label, help, group, unit and the value in words', async () => {
    const sa = await as(t, SA);
    const r = await sa.get('/settings/catalog');
    expect(r.status).toBe(200);
    expectConforms('GET', '/settings/catalog', 200, r.body);
    const cash = r.body.items.find((i: { key: string }) => i.key === 'cash.limitPoisha');
    expect(cash).toMatchObject({ group: 'collections', unit: 'poisha', label: { en: 'Cash in hand limit' }, formatted: { en: '৳50,000', bn: '৳৫০,০০০' }, source: 'default', module: 'cash' });
    const mode = r.body.items.find((i: { key: string }) => i.key === 'cash.limitMode');
    expect(mode.options).toEqual([
      { value: 'warn', label: { en: 'Warn', bn: 'সতর্ক' } },
      { value: 'block', label: { en: 'Block', bn: 'বন্ধ' } },
    ]);
    // Every item reads as words: no item without a label in both languages, groups in display order.
    for (const i of r.body.items) expect(i.label.en && i.label.bn, i.key).toBeTruthy();
    expect(r.body.groups[0].key).toBe('attendance');
    expect(r.body.items.some((i: { key: string }) => i.key === 'erp.hrSync')).toBe(true);
  });

  it('a branch override shows as source branch; field staff see only app settings; sensitive stays hidden', async () => {
    const sa = await as(t, SA);
    expect((await sa.patch('/settings', { branchId: s.branchA, changes: { 'cash.limitPoisha': 6000000 }, reason: 'Busy market branch' })).status).toBe(200);
    const branch = await sa.get(`/settings/catalog?branchId=${s.branchA}`);
    expect(branch.body.branchId).toBe(s.branchA);
    expect(branch.body.items.find((i: { key: string }) => i.key === 'cash.limitPoisha')).toMatchObject({ source: 'branch', value: 6000000, formatted: { en: '৳60,000' } });
    const fs = await as(t, FS);
    const own = await fs.get('/settings/catalog');
    expect(own.status).toBe(200);
    expectConforms('GET', '/settings/catalog', 200, own.body);
    expect(own.body.branchId).toBe(s.branchA);
    expect(own.body.items.find((i: { key: string }) => i.key === 'cash.limitPoisha').value).toBe(6000000);
    expect(own.body.items.every((i: { exposeToApp: boolean }) => i.exposeToApp)).toBe(true);
    expect(own.body.items.some((i: { key: string }) => i.key === 'erp.hrSync')).toBe(false);
  });

  it('400 bad branchId, 401 without a token, 404 for a branch outside the caller scope', async () => {
    const bm = await as(t, BM);
    const far = await bm.get(`/settings/catalog?branchId=${s.branchB}`);
    expect(far.status).toBe(404);
    expectConforms('GET', '/settings/catalog', 404, far.body);
    const bad = await bm.get(`/settings/catalog?branchId=${'x'.repeat(65)}`);
    expect(bad.status).toBe(400);
    expectConforms('GET', '/settings/catalog', 400, bad.body);
    expect((await client(t.app).get('/settings/catalog')).status).toBe(401);
  });
});

describe('GET /audit/catalog and readable entries (FR-AUD-005)', () => {
  it('catalog: every action with bn/en label and group; 403 without audit.view; 401', async () => {
    const sa = await as(t, SA);
    const r = await sa.get('/audit/catalog');
    expect(r.status).toBe(200);
    expectConforms('GET', '/audit/catalog', 200, r.body);
    const changed = r.body.actions.find((a: { action: string }) => a.action === 'settings.changed');
    expect(changed).toEqual({ action: 'settings.changed', entity: 'setting', group: 'system', label: { en: 'Setting changed', bn: 'সেটিং পরিবর্তন' }, module: 'settings' });
    for (const a of r.body.actions) expect(a.label.en && a.label.bn, a.action).toBeTruthy();
    expect(r.body.groups.map((g: { key: string }) => g.key)).toContain('money');
    const fs = await as(t, FS);
    const no = await fs.get('/audit/catalog');
    expect(no.status).toBe(403);
    expectConforms('GET', '/audit/catalog', 403, no.body);
    expect((await client(t.app).get('/audit/catalog')).status).toBe(401);
  });

  it('entries carry label, group, named target, actor branch code and a summary in words', async () => {
    const sa = await as(t, SA);
    const r = await sa.get('/audit?entity=setting&limit=5');
    expect(r.status).toBe(200);
    expectConforms('GET', '/audit', 200, r.body);
    const e = r.body.items.find((i: { entityId: string }) => i.entityId === 'cash.limitPoisha');
    expect(e.label).toEqual({ en: 'Setting changed', bn: 'সেটিং পরিবর্তন' });
    expect(e.group).toBe('system');
    expect(e.target).toEqual({ type: 'setting', id: 'cash.limitPoisha', name: { en: 'Cash in hand limit', bn: 'হাতে নগদের সীমা' }, code: 'cash.limitPoisha' });
    expect(e.summary.en).toBe('Cash in hand limit: ৳50,000 → ৳60,000');
    expect(e.summary.bn).toBe('হাতে নগদের সীমা: ৳৫০,০০০ → ৳৬০,০০০');
    expect(e.actor.branchCode).toBe('BRL01');

    // A user target is named with the employee code; an unknown code reads as words in group other.
    await record({ actor: { id: s.sa.id, role: 'super_admin', name: 'Owner' }, action: 'user.updated', entity: 'user', entityId: s.fs1.id, branchId: s.branchA });
    await record({ actor: null, action: 'x.something_new', entity: 'thing', entityId: 'T1', branchId: s.branchA });
    const users = await sa.get(`/audit?entity=user&entityId=${s.fs1.id}`);
    expect(users.body.items[0]).toMatchObject({ group: 'users', target: { type: 'user', name: { en: 'Rakib Hasan' }, code: 'FS014' }, summary: { en: 'Staff changed: Rakib Hasan (FS014)' } });
    const other = await sa.get('/audit?group=other');
    expectConforms('GET', '/audit', 200, other.body);
    expect(other.body.items.map((i: { action: string }) => i.action)).toEqual(['x.something_new']);
    expect(other.body.items[0]).toMatchObject({ label: { en: 'X something new' }, target: { type: 'thing', id: 'T1', name: null, code: null }, actor: { branchCode: null } });
    const sys = await sa.get('/audit?group=system');
    expect(sys.body.items.every((i: { group: string }) => i.group === 'system')).toBe(true);
  });
});

describe('GET /users/directory and User.homeBranch (FR-USER-004)', () => {
  it('everyone in scope with home branch code; ETag and 304', async () => {
    const sa = await as(t, SA);
    const r = await sa.get('/users/directory');
    expect(r.status).toBe(200);
    expectConforms('GET', '/users/directory', 200, r.body);
    expect(r.body.items).toHaveLength(6);
    const fs1 = r.body.items.find((i: { id: string }) => i.id === s.fs1.id);
    expect(fs1).toMatchObject({ employeeCode: 'FS014', role: 'field_staff', active: true, homeBranch: { id: s.branchA, code: 'BRL01' }, branchCodes: ['BRL01'] });
    expect(r.body.items.find((i: { id: string }) => i.id === s.sa.id).branchCodes).toEqual(['BRL01', 'PTK01']);
    const tag = r.headers.etag as string;
    expect(tag).toMatch(/^W\/"/);
    const again = await sa.get('/users/directory', { 'if-none-match': tag });
    expect(again.status).toBe(304);
    expect(again.headers.etag).toBe(tag);
    // A change moves the tag. (`updatedAt` is stamped by MongoDB time, so take `since` from the same wall clock here;
    // in production the API clock is that clock and `serverTime` is what clients send back.)
    const since = new Date(Date.now() - 1).toISOString();
    await new Promise((ok) => setTimeout(ok, 5));
    expect((await sa.post(`/users/${s.fs2.id}/deactivate`, { reason: 'Left the company' })).status).toBe(200);
    const changed = await sa.get('/users/directory', { 'if-none-match': tag });
    expect(changed.status).toBe(200);
    const delta = await sa.get(`/users/directory?since=${encodeURIComponent(since)}`);
    expect(delta.body.items.map((i: { id: string; active: boolean }) => [i.id, i.active])).toEqual([[s.fs2.id, false]]);
  });

  it('branch scope: a manager sees only their branch; out-of-scope branch 404; 400 bad since; 403; 401', async () => {
    const bm = await as(t, BM);
    const r = await bm.get('/users/directory');
    expect(r.status).toBe(200);
    expect(r.body.items.some((i: { id: string }) => i.id === s.fsB.id)).toBe(false);
    expect(r.body.items.some((i: { id: string }) => i.id === s.fs1.id)).toBe(true);
    const far = await bm.get(`/users/directory?branchId=${s.branchB}`);
    expect(far.status).toBe(404);
    expectConforms('GET', '/users/directory', 404, far.body);
    const bad = await bm.get('/users/directory?since=yesterday');
    expect(bad.status).toBe(400);
    expectConforms('GET', '/users/directory', 400, bad.body);
    const fs = await as(t, FS);
    const no = await fs.get('/users/directory');
    expect(no.status).toBe(403);
    expectConforms('GET', '/users/directory', 403, no.body);
    expect((await client(t.app).get('/users/directory')).status).toBe(401);
  });

  it('GET /users and /users/{id} carry homeBranch', async () => {
    const sa = await as(t, SA);
    const one = await sa.get(`/users/${s.fsB.id}`);
    expectConforms('GET', `/users/${s.fsB.id}`, 200, one.body);
    expect(one.body.homeBranch).toEqual({ id: s.branchB, code: 'PTK01', name: expect.any(Object) });
    const list = await sa.get('/users?limit=100');
    expectConforms('GET', '/users', 200, list.body);
    expect(list.body.items.every((u: { homeBranch: unknown }) => u.homeBranch !== undefined)).toBe(true);
  });
});
