import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, client, createTestApp, fixture, seedBasics, PASSWORD, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { LocationProposalModel } from '../../src/modules/customers/models/customer.model.js';
import { clearSettingsCache, setSystem } from '../../src/modules/settings/index.js';
import { createSystemUser, type UserView } from '../../src/modules/users/index.js';
import { evaluateDue } from '../../src/modules/promises/service.js';
import { AuditLogModel } from '../../src/modules/audit/models/audit-log.model.js';

/**
 * 1.62.0: inbox context + type labels, richer broken-promise items, promise list refs, GET /reports/broken-promises
 * (FR-INB-004, FR-PRM-008); GET /hr/performance + PUT /hr/targets (FR-HR-012); GET /reports/staff-activity (+ items)
 * (FR-REP-012). Everything on Sunday 2026-11-15 first; the promise judging moves the clock last.
 */
let t: TestApp;
let s: Seeded;
let nolink: UserView;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const SA = '01700000001';
const BM = '01700000002';
const FS1 = '01700000003';
const VW = '01700000006';
const geo = { lat: 22.7106, lng: 90.3703, accuracyM: 9 };

async function setting(key: string, value: unknown) {
  await setSystem(key, value);
  clearSettingsCache();
}

beforeAll(async () => {
  t = await createTestApp(); // Sunday 2026-11-15 10:00 Dhaka
  s = await seedBasics(t);
  nolink = await createSystemUser({ name: { en: 'No Link', bn: 'No Link' }, phone: '01700000041', role: 'field_staff', branchIds: [s.branchA], employeeCode: 'FS041', password: PASSWORD });
  await deltaSync();
  for (const e of ['100245', '100246', '100247']) ids[e] = (await getByErpId(e))!.id;
  await applyAssignments(['100245', '100246', '100247'].map((e) => ({ customerId: ids[e]!, assigneeId: s.fs1.id })));
  t.erp.hr.seedLaravel({ targets: fixture('hr.employee-targets.ok.json'), performance: fixture('hr.employee-performance.ok.json'), report: fixture('hr.performance.ok.json') });

  // fs1's day: a visit, two promises, a collection, a pin, a place, two phone numbers and a note.
  const fs = await as(t, FS1);
  await fs.post('/attendance/events', { clientId: randomUUID(), type: 'work_in', at: '2026-11-15T03:00:00Z', geo });
  expect((await fs.post('/visits', { clientId: randomUUID(), customerId: ids['100245'], checkInAt: '2026-11-15T03:30:00Z', outcome: 'promised', geo })).status).toBe(201);
  for (const c of ['100245', '100247']) expect((await fs.post('/promises', { clientId: randomUUID(), customerId: ids[c], promisedDate: '2026-11-15', promisedAmountPoisha: 200_000 })).status).toBe(201);
  const col = await fs.post('/collections', { clientId: randomUUID(), customerId: ids['100246'], amountPoisha: 150_000, method: 'cash', recordedAt: '2026-11-15T03:35:00Z', receiptNo: 'BRL01-FS014-261115-0001', geo }, { 'idempotency-key': randomUUID() });
  expect(col.status).toBe(201);
  expect((await fs.post(`/customers/${ids['100247']}/location-proposals`, { clientId: randomUUID(), method: 'map', geo: { lat: 22.7112, lng: 90.3712, accuracyM: 0 }, deviceGeo: { lat: 22.713, lng: 90.3712, accuracyM: 14 } })).status).toBe(201);
  // Mongoose stamps createdAt with the wall clock; the test clock is 2026-11-15.
  await LocationProposalModel.collection.updateMany({}, { $set: { createdAt: t.clock.now() } });
  expect((await fs.post('/places', { clientId: randomUUID(), name: 'Karim Store', icon: 'shop', note: 'Blue gate', location: { lat: 22.7012, lng: 90.3711 } })).status).toBe(201);
  expect((await fs.post(`/customers/${ids['100246']}/phones`, { phones: [{ number: '01811000004' }, { number: '01311000005' }] })).status).toBe(200);
  expect((await fs.post(`/customers/${ids['100246']}/notes`, { clientId: randomUUID(), text: 'Pays after the harvest', category: 'payment' })).status).toBe(201);
});
afterAll(async () => t.close());

describe('GET /hr/performance and PUT /hr/targets (FR-HR-012)', () => {
  it('403 FEATURE_DISABLED while erp.hrSync is off', async () => {
    const bm = await as(t, BM);
    const r = await bm.get('/hr/performance?month=2026-11');
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'FEATURE_DISABLED' });
    expectConforms('GET', '/hr/performance', 403, r.body);
    expect((await bm.put('/hr/targets', { month: '2026-12', items: [{ userId: s.fs1.id, salesTargetPoisha: 1, collectionTargetPoisha: null }] })).status).toBe(403);
    await setting('erp.hrSync', true);
  });

  it('the whole team in one ERP call, next to the field month; cached; ETag / 304', async () => {
    const bm = await as(t, BM);
    const reads = t.erp.hr.calls.reads;
    const r = await bm.get('/hr/performance?month=2026-11');
    expect(r.status).toBe(200);
    expectConforms('GET', '/hr/performance', 200, r.body);
    expect(t.erp.hr.calls.reads - reads).toBe(1);
    expect(r.body).toMatchObject({ month: '2026-11', branchId: null, expectedToDatePct: 50, stale: false, erpFetchedAt: '2026-11-15T04:00:00.000Z' });
    const row = (id: string) => r.body.items.find((i: { user: { id: string } }) => i.user.id === id);
    expect(row(s.fs1.id)).toMatchObject({ user: { employeeCode: 'FS014', branchCode: 'BRL01', role: 'field_staff' }, linked: true, salesTargetPoisha: 50_000_000, collectionsPoisha: 12_345_678, collectionAchievementPct: 41.15 });
    expect(row(s.fs1.id).fos).toMatchObject({ collectedPoisha: 150_000 });
    expect(row(s.fs2.id)).toMatchObject({ linked: true, salesTargetPoisha: null, collectionsPoisha: 1_500_000 });
    expect(row(s.bm.id)).toMatchObject({ linked: true, salesPoisha: 0, fos: null });
    expect(row(nolink.id)).toMatchObject({ linked: false, salesTargetPoisha: null, collectionsPoisha: 0 });
    expect(row(s.fsB.id)).toBeUndefined(); // another branch
    expect(r.body.linked).toBe(r.body.items.length - 1);
    // second call: from the cache, and the same tag answers 304
    const again = await bm.get('/hr/performance?month=2026-11', { 'if-none-match': String(r.headers.etag) });
    expect(again.status).toBe(304);
    expect(t.erp.hr.calls.reads - reads).toBe(1);
    const branch = await bm.get(`/hr/performance?month=2026-11&branchId=${s.branchA}`);
    expect(branch.body.items).toHaveLength(r.body.items.length);
  });

  it('400 bad month, 401, 403 without target.view, 404 branch outside scope', async () => {
    const bm = await as(t, BM);
    expect((await bm.get('/hr/performance?month=2026-13')).status).toBe(400);
    expect((await bm.get('/hr/performance')).status).toBe(400);
    expect((await client(t.app).get('/hr/performance?month=2026-11')).status).toBe(401);
    const fs = await as(t, FS1);
    const denied = await fs.get('/hr/performance?month=2026-11');
    expect(denied.status).toBe(403);
    const far = await bm.get(`/hr/performance?month=2026-11&branchId=${s.branchB}`);
    expect(far.status).toBe(404);
    expectConforms('GET', '/hr/performance', 404, far.body);
  });

  it('bulk targets: one ERP request, per-person results in request order, each audited; the team list re-reads', async () => {
    const bm = await as(t, BM);
    const audits = await AuditLogModel.countDocuments({ action: 'hr.target_set' });
    const r = await bm.put('/hr/targets', {
      month: '2026-12',
      items: [
        { userId: nolink.id, salesTargetPoisha: 1, collectionTargetPoisha: 1 },
        { userId: s.fs1.id, salesTargetPoisha: 20_000_000, collectionTargetPoisha: 10_000_000, notes: 'eid month' },
        { userId: s.fsB.id, salesTargetPoisha: 1, collectionTargetPoisha: 1 },
        { userId: s.fs2.id, salesTargetPoisha: null, collectionTargetPoisha: 5_000_000 },
      ],
    });
    expect(r.status).toBe(200);
    expectConforms('PUT', '/hr/targets', 200, r.body);
    expect(r.body).toEqual({
      month: '2026-12',
      saved: 2,
      results: [
        { userId: nolink.id, status: 'not_linked' },
        { userId: s.fs1.id, status: 'saved' },
        { userId: s.fsB.id, status: 'not_found' },
        { userId: s.fs2.id, status: 'saved' },
      ],
    });
    expect(t.erp.hr.targets.get('7:2026-12')).toMatchObject({ salesTargetPoisha: 20_000_000, notes: 'eid month' });
    expect(t.erp.hr.targets.get('8:2026-12')).toMatchObject({ salesTargetPoisha: null, collectionTargetPoisha: 5_000_000 });
    expect(await AuditLogModel.countDocuments({ action: 'hr.target_set' })).toBe(audits + 2);
    const dec = await bm.get('/hr/performance?month=2026-12');
    expectConforms('GET', '/hr/performance', 200, dec.body);
    expect(dec.body.expectedToDatePct).toBe(0);
    expect(dec.body.items.find((i: { user: { id: string } }) => i.user.id === s.fs1.id)).toMatchObject({ salesTargetPoisha: 20_000_000, fos: null });
  });

  it('an ERP refusal saves nothing (422), an outage is 503; 400 duplicates or too many; 403 without target.manage', async () => {
    const bm = await as(t, BM);
    const body = { month: '2027-01', items: [{ userId: s.fs1.id, salesTargetPoisha: 1, collectionTargetPoisha: null }] };
    t.erp.hr.failNext('reject');
    const refused = await bm.put('/hr/targets', body);
    expect(refused.status).toBe(422);
    expectConforms('PUT', '/hr/targets', 422, refused.body);
    expect(t.erp.hr.targets.has('7:2027-01')).toBe(false);
    t.erp.hr.failNext('transient');
    expect((await bm.put('/hr/targets', body)).status).toBe(503);
    expect((await bm.put('/hr/targets', { month: '2027-01', items: [body.items[0], body.items[0]] })).status).toBe(400);
    expect((await bm.put('/hr/targets', { month: '2027-01', items: Array.from({ length: 201 }, () => body.items[0]) })).status).toBe(400);
    expect((await bm.put('/hr/targets', { month: '2027-01', items: [] })).status).toBe(400);
    expect((await (await as(t, VW)).put('/hr/targets', body)).status).toBe(403);
    expect((await client(t.app).put('/hr/targets', body)).status).toBe(401);
  });
});

describe('GET /reports/staff-activity (FR-REP-012)', () => {
  it('one row per field staff: visits, promises, field money vs the ERP figure, pins, places, edits, notes', async () => {
    const bm = await as(t, BM);
    const r = await bm.get('/reports/staff-activity?period=day&date=2026-11-15');
    expect(r.status).toBe(200);
    expectConforms('GET', '/reports/staff-activity', 200, r.body);
    expect(r.body).toMatchObject({ period: 'day', from: '2026-11-15', to: '2026-11-15', branchId: null, erp: { available: true, stale: false, erpFetchedAt: '2026-11-15T04:00:00.000Z' } });
    const me = r.body.items.find((i: { user: { id: string } }) => i.user.id === s.fs1.id);
    expect(me).toMatchObject({
      user: { employeeCode: 'FS014', branchCode: 'BRL01' },
      visits: 1,
      uniqueCustomers: 1,
      promises: { made: 2, kept: 0, broken: 0, partiallyKept: 0 },
      repeatCustomers: 0,
      collections: { count: 1, amountPoisha: 150_000, postedPoisha: 0, pendingInErpPoisha: 150_000 },
      erpLinked: true,
      erpPosted: { amountPoisha: 2_350_000, fieldAppPoisha: 1_800_000, officePoisha: 550_000, salesPoisha: 6_100_000, salesCount: 3 },
      pins: { proposed: 1, autoApplied: 1, approved: 0, rejected: 0, pending: 0, setDirectly: 0 },
      placesCreated: 1,
      customerEdits: { phonesAdded: 1, phonesRemoved: 0, tagRequests: 0, notes: 1 },
      presentDays: 1,
    });
    // fs2 is linked but the ERP has nothing for them: zeros, not null; nobody linked → null.
    expect(r.body.items.find((i: { user: { id: string } }) => i.user.id === s.fs2.id)).toMatchObject({ erpLinked: true, erpPosted: { amountPoisha: 0 }, visits: 0 });
    expect(r.body.items.find((i: { user: { id: string } }) => i.user.id === nolink.id)).toMatchObject({ erpLinked: false, erpPosted: null });
    expect(r.body.items.some((i: { user: { id: string } }) => i.user.id === s.fsB.id)).toBe(false);
    expect((await bm.get('/reports/staff-activity?period=day&date=2026-11-15', { 'if-none-match': String(r.headers.etag) })).status).toBe(304);
  });

  it('the ERP part falls back to the last answer (stale) and is simply missing without one', async () => {
    const bm = await as(t, BM);
    t.clock.advance(11 * 60_000); // past erp.hrCacheMin (10)
    t.erp.hr.unavailable = true;
    const stale = await bm.get(`/reports/staff-activity?period=day&date=2026-11-15&userId=${s.fs1.id}`);
    expect(stale.status).toBe(200);
    expect(stale.body.erp).toMatchObject({ available: true, stale: true, erpFetchedAt: '2026-11-15T04:00:00.000Z' });
    expect(stale.body.items).toHaveLength(1);
    const none = await bm.get('/reports/staff-activity?period=month&date=2026-11');
    expect(none.status).toBe(200);
    expectConforms('GET', '/reports/staff-activity', 200, none.body);
    expect(none.body.erp).toEqual({ available: false, stale: true, erpFetchedAt: null });
    expect(none.body.items.find((i: { user: { id: string } }) => i.user.id === s.fs1.id)).toMatchObject({ erpPosted: null, visits: 1 });
    t.erp.hr.unavailable = false;
  });

  it('drill-down rows: pins, places, phones, notes; visits and money have their own lists', async () => {
    const bm = await as(t, BM);
    const q = (kind: string) => `/reports/staff-activity/items?userId=${s.fs1.id}&period=day&date=2026-11-15&kind=${kind}`;
    const pins = await bm.get(q('pins'));
    expect(pins.status).toBe(200);
    expectConforms('GET', '/reports/staff-activity/items', 200, pins.body);
    expect(pins.body.items).toEqual([expect.objectContaining({ status: 'auto_applied', customer: expect.objectContaining({ id: ids['100247'] }) })]);
    const places = await bm.get(q('places'));
    expectConforms('GET', '/reports/staff-activity/items', 200, places.body);
    expect(places.body.items[0]).toMatchObject({ action: 'place.created', label: { en: expect.any(String) } });
    expect(places.body.items[0].ip).toBeUndefined();
    const phones = await bm.get(q('phones'));
    expect(phones.body.items).toHaveLength(1);
    const notes = await bm.get(q('notes'));
    expectConforms('GET', '/reports/staff-activity/items', 200, notes.body);
    expect(notes.body.items[0]).toMatchObject({ text: 'Pays after the harvest', category: 'payment', customer: { id: ids['100246'] } });
    expect((await bm.get(q('tag_requests'))).body.items).toEqual([]);
    expect((await bm.get(q('repeat_promises'))).body).toMatchObject({ items: [], nextCursor: null });
  });

  it('400 bad period/date/kind, 401, 403 without report.view, 404 out of scope', async () => {
    const bm = await as(t, BM);
    expect((await bm.get('/reports/staff-activity?period=week&date=2026-11-15')).status).toBe(400);
    expect((await bm.get('/reports/staff-activity?period=day&date=2026-12-01')).status).toBe(400);
    expect((await bm.get(`/reports/staff-activity/items?userId=${s.fs1.id}&period=day&date=2026-11-15&kind=visits`)).status).toBe(400);
    expect((await client(t.app).get('/reports/staff-activity?period=day&date=2026-11-15')).status).toBe(401);
    expect((await (await as(t, FS1)).get('/reports/staff-activity?period=day&date=2026-11-15')).status).toBe(403);
    const far = await bm.get(`/reports/staff-activity?period=day&date=2026-11-15&branchId=${s.branchB}`);
    expect(far.status).toBe(404);
    expectConforms('GET', '/reports/staff-activity', 404, far.body);
    expect((await bm.get(`/reports/staff-activity?period=day&date=2026-11-15&userId=${s.fsB.id}`)).status).toBe(404);
    expect((await bm.get(`/reports/staff-activity/items?userId=${s.fsB.id}&period=day&date=2026-11-15&kind=pins`)).status).toBe(404);
  });
});

describe('broken promises: inbox context, promise refs, report (FR-INB-004, FR-PRM-008)', () => {
  it('a broken promise reads on its own: label, customer, staff · branch, amount, date, break count', async () => {
    t.clock.advance(DAY); // Monday 16th: the 15th's promises are judged
    expect(await evaluateDue()).toBe(2);
    const fs = await as(t, FS1);
    // a follow-up for 100245, due today, breaks too
    expect((await fs.post('/promises', { clientId: randomUUID(), customerId: ids['100245'], promisedDate: '2026-11-16', promisedAmountPoisha: 150_000 })).status).toBe(201);
    t.clock.advance(DAY);
    expect(await evaluateDue()).toBe(1);

    const bm = await as(t, BM);
    const r = await bm.get('/inbox?type=promise.broken');
    expect(r.status).toBe(200);
    expectConforms('GET', '/inbox', 200, r.body);
    expect(r.body.items).toHaveLength(3);
    const latest = r.body.items.find((i: { context: { amountPoisha: number } }) => i.context.amountPoisha === 150_000);
    expect(latest).toMatchObject({
      typeLabel: { en: 'Broken promise', bn: 'ভাঙা প্রতিশ্রুতি' },
      context: { customer: { id: ids['100245'] }, staff: { id: s.fs1.id, name: { en: 'Rakib Hasan' }, branchCode: 'BRL01' }, amountPoisha: 150_000, date: '2026-11-16', breakCount: 2 },
    });
    expect(latest.context.customer.code).toBeTruthy();
    expect(latest.summary.en).toMatch(/^Broken promise: .+ · ৳1,500 due 2026-11-16 · 2 breaks$/);
    expect(latest.summary.bn).toContain('৳১,৫০০');
    // an event in the pre-1.62.0 shape still reads, and an item about a person gets the person as context
    await t.ctx.bus.emit('promise.broken', { promiseId: 'a'.repeat(24), customerId: ids['100246'], branchId: s.branchA, ownerId: s.fs2.id, status: 'broken', paidTowardsPoisha: 0 });
    await t.ctx.bus.emit('location.mock_detected', { userId: s.fs2.id, branchId: s.branchA, businessDate: '2026-11-17' });
    const old = (await bm.get('/inbox?type=promise.broken')).body.items.find((i: { entityId: string }) => i.entityId === 'a'.repeat(24));
    expect(old).toMatchObject({ summary: { en: 'Promise broken' }, context: { customer: { id: ids['100246'] }, staff: { id: s.fs2.id, branchCode: 'BRL01' } } });
    const mock = await bm.get('/inbox?type=location.mock');
    expectConforms('GET', '/inbox', 200, mock.body);
    expect(mock.body.items[0]).toMatchObject({ typeLabel: { en: 'Fake GPS' }, context: { staff: { id: s.fs2.id, name: { en: 'Sumon Mia' }, branchCode: 'BRL01' }, date: '2026-11-17' } });
    // every item reads as words
    const all = await bm.get('/inbox');
    for (const i of all.body.items) expect(i.typeLabel.en && i.typeLabel.bn, i.type).toBeTruthy();
  });

  it('promise lists carry the customer break count and the owner branch code', async () => {
    const bm = await as(t, BM);
    const r = await bm.get(`/promises?customerId=${ids['100245']}`);
    expectConforms('GET', '/promises', 200, r.body);
    expect(r.body.items[0]).toMatchObject({ customer: { breakCount: 2 }, owner: { id: s.fs1.id, branchCode: 'BRL01' } });
  });

  it('GET /reports/broken-promises by customer and by staff; ETag; 400/401/403/404', async () => {
    const bm = await as(t, BM);
    const byCustomer = await bm.get('/reports/broken-promises');
    expect(byCustomer.status).toBe(200);
    expectConforms('GET', '/reports/broken-promises', 200, byCustomer.body);
    expect(byCustomer.body).toMatchObject({ from: '2026-10-19', to: '2026-11-17', groupBy: 'customer', truncated: false, totals: { broken: 3, partiallyKept: 0, customers: 2, staff: 1 } });
    expect(byCustomer.body.items[0]).toMatchObject({
      customer: { id: ids['100245'], breakCount: 2 },
      broken: 2,
      promisedPoisha: 350_000,
      lastPromisedDate: '2026-11-16',
      staff: [{ id: s.fs1.id, branchCode: 'BRL01', count: 2 }],
    });
    const byStaff = await bm.get('/reports/broken-promises?groupBy=staff&from=2026-11-01&to=2026-11-17');
    expectConforms('GET', '/reports/broken-promises', 200, byStaff.body);
    expect(byStaff.body.items).toEqual([expect.objectContaining({ staff: expect.objectContaining({ id: s.fs1.id, branchCode: 'BRL01' }), broken: 3, customers: 2, repeatCustomers: 1 })]);
    expect((await bm.get('/reports/broken-promises', { 'if-none-match': String(byCustomer.headers.etag) })).status).toBe(304);
    expect((await bm.get('/reports/broken-promises?from=2026-11-17&to=2026-11-01')).status).toBe(400);
    expect((await bm.get('/reports/broken-promises?from=2025-01-01&to=2026-11-17')).status).toBe(400);
    expect((await bm.get('/reports/broken-promises?groupBy=branch')).status).toBe(400);
    expect((await client(t.app).get('/reports/broken-promises')).status).toBe(401);
    expect((await (await as(t, FS1)).get('/reports/broken-promises')).status).toBe(403);
    const far = await bm.get(`/reports/broken-promises?branchId=${s.branchB}`);
    expect(far.status).toBe(404);
    expectConforms('GET', '/reports/broken-promises', 404, far.body);
    // the month view of the person now shows the repeat customer
    const month = await bm.get(`/reports/staff-activity?period=month&date=2026-11&userId=${s.fs1.id}`);
    expect(month.body.items[0]).toMatchObject({ promises: { made: 3, broken: 3 }, repeatCustomers: 1, repeatPromises: [{ customer: { id: ids['100245'] }, count: 2, broken: 2 }] });
    const sa = await as(t, SA);
    expect((await sa.get(`/reports/staff-activity/items?userId=${s.fs1.id}&period=month&date=2026-11&kind=repeat_promises`)).body.items).toEqual([expect.objectContaining({ count: 2, broken: 2 })]);
  });
});
