import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';

// Audit 2026-12-13 (items 4 and 5): the audit action filter is matched literally (only a trailing * is a wildcard) and
// bounded; a cursor or id the database cannot read is the caller's input (400), never a 500.
let t: TestApp;
const cursor = (v: Record<string, unknown>) => Buffer.from(JSON.stringify(v)).toString('base64url');

beforeAll(async () => {
  t = await createTestApp();
  await seedBasics(t, { flagsOn: true });
});
afterAll(async () => t.close());

describe('audit filter (item 4)', () => {
  it('regex characters are literal; the trailing * still works; long values are refused', async () => {
    const sa = await as(t, '01700000001');
    const evil = await sa.get(`/audit?action=${encodeURIComponent('(a+)+$*')}`);
    expect(evil.status).toBe(200);
    expect(evil.body.items).toEqual([]);
    const any = await sa.get(`/audit?action=${encodeURIComponent('.*')}`); // used to match every action
    expect(any.body.items).toEqual([]);
    expect((await sa.get('/audit?action=auth.*')).status).toBe(200);
    expect((await sa.get(`/audit?action=${'a'.repeat(121)}`)).status).toBe(400);
    expect((await sa.get(`/audit?entityId=${'a'.repeat(65)}`)).status).toBe(400);
  });
});

describe('unreadable cursor (item 5)', () => {
  it('a cursor whose id is not an ObjectId is 400 with a problem body', async () => {
    const bm = await as(t, '01700000002');
    const r = await bm.get(`/visits?cursor=${cursor({ id: 'not-an-object-id' })}`);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('VALIDATION_FAILED');
    expect((await bm.get('/visits?cursor=%%%')).status).toBe(400);
  });
});
