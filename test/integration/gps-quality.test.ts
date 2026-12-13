import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { setSystem } from '../../src/modules/settings/index.js';
import { summarizeDay } from '../../src/modules/location/service.js';
import { DailySummaryModel, LocationPointModel } from '../../src/modules/location/models/location.model.js';
import { InboxItemModel } from '../../src/modules/inbox/models/inbox.model.js';

// 1.96.0: pinCheck on visits and collections; fake-GPS points are not travel.
let t: TestApp;
let s: Seeded;
const ids: Record<string, string> = {};
const PIN = { lat: 22.7105, lng: 90.3702 }; // customer 100245
let seq = 0;

beforeAll(async () => {
  t = await createTestApp(); // 2026-11-15 10:00 Dhaka
  s = await seedBasics(t, { flagsOn: true });
  await setSystem('customers.staffVisibility', 'assigned');
  await deltaSync();
  for (const e of ['100245', '100247', '100248']) ids[e] = (await getByErpId(e))!.id;
  await applyAssignments([
    { customerId: ids['100245']!, assigneeId: s.fs1.id },
    { customerId: ids['100247']!, assigneeId: s.fs1.id },
    { customerId: ids['100248']!, assigneeId: s.fs1.id },
  ]);
  const fs = await as(t, '01700000003');
  await fs.post('/attendance/events', { clientId: randomUUID(), type: 'work_in', at: '2026-11-15T03:00:00Z', geo: { lat: PIN.lat, lng: PIN.lng, accuracyM: 9 } });
});
afterAll(async () => t.close());

const visit = async (customer: string, geo: { lat: number; lng: number; accuracyM: number } | null) => {
  const fs = await as(t, '01700000003');
  const r = await fs.post('/visits', { clientId: randomUUID(), customerId: ids[customer], checkInAt: `2026-11-15T03:${String(10 + ++seq).padStart(2, '0')}:00Z`, outcome: 'not_home', geo, ...(geo ? {} : { geoUnavailableReason: 'timeout' }) });
  expect(r.status).toBe(201);
  return r.body as { id: string; pinCheck: string; flags: string[] };
};

describe('pinCheck (1.96.0)', () => {
  it('near only with a good fix; far only when certain; no_pin and no_location said plainly', async () => {
    expect((await visit('100245', { ...PIN, accuracyM: 9 })).pinCheck).toBe('near');
    expect((await visit('100245', { ...PIN, accuracyM: 800 })).pinCheck).toBe('uncertain'); // close, but ±800 m
    const far = await visit('100245', { lat: PIN.lat + 0.02, lng: PIN.lng, accuracyM: 10 }); // about 2.2 km north
    expect(far.pinCheck).toBe('far');
    expect(far.flags).toContain('far_from_pin');
    const noPin = await visit('100247', { ...PIN, accuracyM: 9 }); // the customer has no pin
    expect(noPin.pinCheck).toBe('no_pin');
    expect(noPin.flags).not.toContain('far_from_pin');
    expect((await visit('100245', null)).pinCheck).toBe('no_location');

    const fs = await as(t, '01700000003');
    const one = await fs.get(`/visits/${noPin.id}`);
    expectConforms('GET', '/visits/{id}', 200, one.body);
    expect(one.body.pinCheck).toBe('no_pin');
    const list = await fs.get('/visits');
    expectConforms('GET', '/visits', 200, list.body);
    expect((list.body.items as { id: string; pinCheck: string }[]).find((v) => v.id === far.id)?.pinCheck).toBe('far');
  });

  it('collections carry it too', async () => {
    const fs = await as(t, '01700000003');
    const post = (n: number, geo: { lat: number; lng: number; accuracyM: number } | null) =>
      fs.post(
        '/collections',
        { clientId: randomUUID(), customerId: ids['100245'], amountPoisha: 10_000, method: 'cash', receiptNo: `BRL01-FS014-261115-000${n}`, recordedAt: '2026-11-15T03:30:00Z', geo, ...(geo ? {} : { geoUnavailableReason: 'timeout' }) },
        { 'idempotency-key': randomUUID() },
      );
    const near = await post(1, { ...PIN, accuracyM: 9 });
    expect(near.status).toBe(201);
    expectConforms('POST', '/collections', 201, near.body);
    expect(near.body.pinCheck).toBe('near');
    const none = await post(2, null);
    expect(none.status).toBe(201);
    expect(none.body.pinCheck).toBe('no_location');
    expect((await fs.get(`/collections/${near.body.id}`)).body.pinCheck).toBe('near');
  });
});

describe('fake-GPS points are not travel (1.96.0)', () => {
  it('the day distance and stops leave mock points out; mockPoints still counts them', async () => {
    const base = { meta: { userId: s.fs2.id, branchId: s.branchA, deviceId: 'dev-mock' }, accuracyM: 10, receivedAt: new Date('2026-11-14T12:00:00Z') };
    const at = (min: number) => new Date(Date.UTC(2026, 10, 14, 3, min));
    // real: about 1.1 km walked north in 30 minutes
    const real = [0, 10, 20, 30].map((m, i) => ({ ...base, recordedAt: at(m), lat: 22.7 + i * 0.0033, lng: 90.37, mock: false }));
    // fake: jumps of about 11 km in between
    const fake = [5, 15, 25].map((m) => ({ ...base, recordedAt: at(m), lat: 22.8, lng: 90.37, mock: true }));
    await LocationPointModel.insertMany([...real, ...fake]);
    await summarizeDay('2026-11-14');
    const day = (await DailySummaryModel.findOne({ userId: s.fs2.id, businessDate: '2026-11-14' }).lean()) as { distanceKm: number; mockPoints: number } | null;
    expect(day).not.toBeNull();
    expect(day!.mockPoints).toBe(3);
    expect(day!.distanceKm).toBeGreaterThan(0.9);
    expect(day!.distanceKm).toBeLessThan(1.5); // with the mock points it was over 60 km
  });
});

// Runs last: it gives 100247 a pin.
describe('map pins set from far away (1.96.0, FR-CUS-027)', () => {
  const pick = { lat: 22.7112, lng: 90.3712, accuracyM: 0 };
  const far = { lat: 22.7212, lng: 90.3712, accuracyM: 12 }; // ~1.1 km north of the pick

  it('with no limit the pin still applies at once, and the office gets a "pin set from far away" item', async () => {
    const fs = await as(t, '01700000003');
    const r = await fs.post(`/customers/${ids['100247']}/location-proposals`, { clientId: randomUUID(), method: 'map', geo: pick, deviceGeo: far });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('approved'); // today's behaviour is kept
    const item = await InboxItemModel.findOne({ type: 'customer.pin_far' }).lean();
    expect(item).toMatchObject({ branchId: s.branchA, status: 'open', severity: 'medium' });
    expect(item!.summary.en).toMatch(/^Pin set 1\d{3} m away from the phone/);
    const bm = await as(t, '01700000002');
    const inbox = await bm.get('/inbox');
    expect(inbox.status).toBe(200);
    expectConforms('GET', '/inbox', 200, inbox.body);
  });

  it('a limit keeps a far (or phone-less) map pin waiting for a manager, without a far-pin item', async () => {
    await setSystem('customers.mapPinAutoApplyMaxDistanceM', 500);
    try {
      const fs = await as(t, '01700000003');
      const before = await InboxItemModel.countDocuments({ type: 'customer.pin_far' });
      const r = await fs.post(`/customers/${ids['100248']}/location-proposals`, { clientId: randomUUID(), method: 'map', geo: pick, deviceGeo: far });
      expect(r.status).toBe(201);
      expect(r.body.status).toBe('pending');
      expect(await InboxItemModel.countDocuments({ type: 'customer.pin_far' })).toBe(before);
      // within the limit it still applies at once
      const near = await fs.post(`/customers/${ids['100248']}/location-proposals`, { clientId: randomUUID(), method: 'map', geo: pick, deviceGeo: { lat: 22.7115, lng: 90.3712, accuracyM: 8 } });
      expect(near.body.status).toBe('approved');
    } finally {
      await setSystem('customers.mapPinAutoApplyMaxDistanceM', 0);
    }
  });
});
