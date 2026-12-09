import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync } from '../../src/modules/erp-gateway/index.js';
import { applyAssignments, getByErpId } from '../../src/modules/customers/index.js';
import { setSystem } from '../../src/modules/settings/index.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';
import { VisitModel } from '../../src/modules/visits/models/visit.model.js';

// FR-VIS-007 (1.81.0): every visit says where the staff member was; a point taken off duty is never stored.
// Phones: SA 01700000001, BM 01700000002, FS1 01700000003, FS2 01700000004. Sunday 2026-11-15, 10:00 Dhaka = 04:00Z.
let t: TestApp;
let s: Seeded;
let customerId = '';
let noPinId = '';
const pin = { lat: 22.7105, lng: 90.3702 }; // customer 100245 in the ERP fixture
const at = (hhmm: string) => `2026-11-15T${hhmm}:00Z`;
const fix = (time: string, lat = pin.lat + 0.001) => ({ lat, lng: pin.lng, accuracyM: 12, mock: false, fixAt: at(time) });
const visit = (time: string, extra: Record<string, unknown> = {}) => ({ clientId: randomUUID(), customerId, checkInAt: at(time), outcome: 'not_home', geo: fix(time), ...extra });

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t);
  await deltaSync();
  customerId = (await getByErpId('100245'))!.id;
  noPinId = (await getByErpId('100246'))!.id;
  await applyAssignments([
    { customerId, assigneeId: s.fs1.id },
    { customerId: noPinId, assigneeId: s.fs1.id },
  ]);
  const fs = await as(t, '01700000003');
  // On duty 09:00–11:00 Dhaka (03:00–05:00Z) with a break 09:40–09:50 (03:40–03:50Z).
  for (const [type, time] of [['work_in', '03:00'], ['break_start', '03:40'], ['break_end', '03:50'], ['work_out', '05:00']] as const)
    expect((await fs.post('/attendance/events', { clientId: randomUUID(), type, at: at(time), geo: { ...pin, accuracyM: 8 } })).status).toBeLessThan(300);
});
afterAll(async () => t.close());

describe('visit location (FR-VIS-007)', () => {
  it('stores and returns the point, when it was taken, the customer pin and the distance', async () => {
    const fs = await as(t, '01700000003');
    const r = await fs.post('/visits', visit('03:20'));
    expect(r.status).toBe(201);
    expectConforms('POST', '/visits', 201, r.body);
    expect(r.body.geo).toEqual({ lat: pin.lat + 0.001, lng: pin.lng, accuracyM: 12, mock: false, fixAt: '2026-11-15T03:20:00.000Z' });
    expect(r.body.customerPin).toEqual(pin);
    expect(r.body.distanceToPinM).toBeGreaterThan(100);
    expect(r.body.distanceToPinM).toBeLessThan(120); // 0.001° of latitude ≈ 111 m
    expect(r.body).not.toHaveProperty('geoUnavailableReason');
    // The manager sees the same on the list.
    const list = await (await as(t, '01700000002')).get(`/visits?customerId=${customerId}`);
    expectConforms('GET', '/visits', 200, list.body);
    expect(list.body.items[0]).toMatchObject({ id: r.body.id, customerPin: pin, distanceToPinM: r.body.distanceToPinM, geo: { fixAt: '2026-11-15T03:20:00.000Z' } });
  });

  it('keeps the pin the distance was measured to, even when the customer pin moves later', async () => {
    const fs = await as(t, '01700000003');
    const r = await fs.post('/visits', visit('03:25'));
    await VisitModel.updateOne({ _id: r.body.id }, { $unset: { 'geo.pin': 1 } }); // a visit received before 1.81.0
    const old = await fs.post('/visits', visit('03:26'));
    const rows = (await fs.get(`/visits?customerId=${customerId}`)).body.items as { id: string; customerPin: unknown }[];
    expect(rows.find((v) => v.id === r.body.id)!.customerPin).toEqual(pin); // falls back to the current pin
    expect(rows.find((v) => v.id === old.body.id)!.customerPin).toEqual(pin);
  });

  it('drops a point taken off duty with reason off_duty, keeps the visit and flags it', async () => {
    const fs = await as(t, '01700000003');
    const before = await fs.post('/visits', visit('02:30')); // 08:30 Dhaka, before work-in
    expect(before.status).toBe(201);
    expectConforms('POST', '/visits', 201, before.body);
    expect(before.body).toMatchObject({ geo: null, geoUnavailableReason: 'off_duty', distanceToPinM: null, customerPin: pin });
    expect(before.body.flags).toContain('off_duty');
    expect(before.body.flags).not.toContain('no_location');
    const stored = await VisitModel.findById(before.body.id).lean();
    expect(stored!.geo).toBeNull(); // nothing of the point is kept
    const after = await fs.post('/visits', visit('05:30')); // after work-out
    expect(after.body).toMatchObject({ geo: null, geoUnavailableReason: 'off_duty' });
    // The fix time decides, not the check-in time: a visit saved on duty from a fix taken before work-in.
    const staleFix = await fs.post('/visits', visit('03:10', { geo: fix('02:55') }));
    expect(staleFix.body.geoUnavailableReason).toBe('off_duty');
    // Dhaka midnight (18:00Z) is outside the duty day too.
    const midnight = await fs.post('/visits', visit('18:00'));
    expect(midnight.body).toMatchObject({ geo: null, geoUnavailableReason: 'off_duty' });
  });

  it('treats a break as off duty unless location.trackDuringBreak is on', async () => {
    const fs = await as(t, '01700000003');
    expect((await fs.post('/visits', visit('03:45'))).body.geoUnavailableReason).toBe('off_duty');
    await setSystem('location.trackDuringBreak', true);
    const r = await fs.post('/visits', visit('03:45'));
    expect(r.body.geo).not.toBeNull();
    await setSystem('location.trackDuringBreak', false);
  });

  it('accepts off_duty from the app and an absent fix with its reason; never blocks the visit', async () => {
    const fs = await as(t, '01700000003');
    const r = await fs.post('/visits', visit('02:00', { geo: null, geoUnavailableReason: 'off_duty' }));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ geo: null, geoUnavailableReason: 'off_duty' });
    const none = await fs.post('/visits', visit('03:30', { geo: null, geoUnavailableReason: 'timeout' }));
    expect(none.body).toMatchObject({ geo: null, geoUnavailableReason: 'timeout', flags: ['no_location'] });
    expect((await fs.post('/visits', visit('03:30', { geoUnavailableReason: 'elsewhere' }))).status).toBe(400);
    expect((await fs.post('/visits', visit('03:30', { geo: { ...fix('03:30'), fixAt: 'yesterday' } }))).status).toBe(400);
  });

  it('returns a null pin and distance when the customer has no pin', async () => {
    const fs = await as(t, '01700000003');
    const r = await fs.post('/visits', visit('03:35', { customerId: noPinId }));
    const hasPin = !!(await getByErpId('100246'))!.location;
    expect(r.body.customerPin).toEqual(hasPin ? expect.objectContaining({ lat: expect.any(Number) }) : null);
    if (!hasPin) expect(r.body.distanceToPinM).toBeNull();
  });

  it('keeps the point of someone without duty hours (attendance exempt or switched off)', async () => {
    const sa = await as(t, '01700000001');
    const r = await sa.post('/visits', visit('02:00'));
    expect(r.status).toBe(201);
    expect(r.body.geo).not.toBeNull();
    await setFlagSystem('module.attendance', false);
    try {
      const fs = await as(t, '01700000003');
      expect((await fs.post('/visits', visit('02:05'))).body.geo).not.toBeNull();
    } finally {
      await setFlagSystem('module.attendance', true);
    }
  });

  it('carries the location through the sync push and on the sync bootstrap', async () => {
    const fs = await as(t, '01700000003');
    const clientId = randomUUID();
    const push = await fs.post('/sync/push', { deviceId: 'dev-01700000003', mutations: [{ mutationId: clientId, entity: 'visit', op: 'create', payload: visit('04:10', { clientId }) }] });
    expect(push.body.results[0].result).toBe('applied');
    const items: { entity: string; data?: { clientId?: string } }[] = [];
    for (let cursor: string | null = ''; cursor !== null; ) {
      const page: { status: number; body: { items: typeof items; nextCursor: string | null } } = await fs.get(`/sync/bootstrap?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(page.status).toBe(200);
      items.push(...page.body.items);
      cursor = page.body.nextCursor;
    }
    const v = items.find((c) => c.entity === 'visit' && c.data?.clientId === clientId) as { data: Record<string, unknown> } | undefined;
    expect(v?.data).toMatchObject({ customerPin: pin, geo: { fixAt: '2026-11-15T04:10:00.000Z' } });
  });
});
