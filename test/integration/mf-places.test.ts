import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { client, createTestApp, seedBasics, type TestApp } from '../helpers/app.js';
import { mfConn, seedMfStaging } from '../../src/modules/microfinance/index.js';
import { setFlagSystem } from '../../src/modules/flags/index.js';

let t: TestApp;
const PW = 'Mf-Test-Pass-1';
const MF = (p: string) => `/api/v1/mf${p}`.replace('/api/v1', '');
let sa: ReturnType<typeof client>;
let fsA: ReturnType<typeof client>;
let branchA = '';
const login = (phone: string, password = PW, deviceId?: string) => t.app.inject({ method: 'POST', url: `/api/v1/mf/auth/login`, payload: { login: phone, password, ...(deviceId ? { deviceId } : {}) } });
const idem = () => ({ 'idempotency-key': randomUUID() });
const dhaka = { lat: 22.1612, lng: 90.4231 };

beforeAll(async () => {
  t = await createTestApp({ env: { MF_DB_NAME: `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}` } });
  await seedBasics(t);
  await setFlagSystem('module.microfinance', true);
  const s = await seedMfStaging(PW);
  [branchA] = s.branches as [string, string];
  await client(t.app, (await login('01700000101')).json().accessToken).post(MF('/auth/password/change'), { current: PW, next: 'Mf-New-Pass-22' });
  sa = client(t.app, (await login('01700000101', 'Mf-New-Pass-22')).json().accessToken);
  const u = await sa.post(MF('/users'), { name: { bn: 'কর্মী' }, phone: '01700000401', role: 'mf_field_staff', branchIds: [branchA], employeeCode: 'FSP' });
  const dev = 'dev-places';
  await login('01700000401', u.body.temporaryPassword, dev);
  const pending = (await sa.get(MF('/devices?status=pending'))).body.items.find((d: { userId: string }) => d.userId === u.body.user.id);
  await sa.post(MF(`/devices/${pending.id}/approve`));
  const tok = (await login('01700000401', u.body.temporaryPassword, dev)).json().accessToken;
  await client(t.app, tok).post(MF('/auth/password/change'), { current: u.body.temporaryPassword, next: 'Mf-Staff-Pass-9' });
  fsA = client(t.app, (await login('01700000401', 'Mf-Staff-Pass-9', dev)).json().accessToken);
});
afterAll(async () => {
  await mfConn().dropDatabase();
  await t.close();
});

describe('places (FR-MF-043)', () => {
  it('a field staff member adds a place; the same clientId is a replay; everyone sees it', async () => {
    const body = { clientId: randomUUID(), name: 'চরকাজল বাজার', icon: 'market', note: 'শুক্রবার হাট', location: dhaka };
    const a = await fsA.post(MF('/places'), body);
    expect(a.status).toBe(201);
    expect(a.body.source).toBe('mf');
    const b = await fsA.post(MF('/places'), body);
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    const list = await sa.get(MF('/places'));
    expect(list.body.items.map((p: { id: string }) => p.id)).toContain(a.body.id);
  });
  it('validates name, icon and the place being inside Bangladesh', async () => {
    expect((await fsA.post(MF('/places'), { name: '', icon: 'shop', location: dhaka })).status).toBe(400);
    expect((await fsA.post(MF('/places'), { name: 'x', icon: 'castle', location: dhaka })).status).toBe(400);
    expect((await fsA.post(MF('/places'), { name: 'x', icon: 'shop', location: { lat: 51.5, lng: -0.12 } })).status).toBe(400);
  });
  it('staff edit only their own place and cannot move it; a manager moves and removes any', async () => {
    const mine = (await fsA.post(MF('/places'), { clientId: randomUUID(), name: 'আমার দোকান', icon: 'shop', location: dhaka })).body;
    expect((await fsA.patch(MF(`/places/${mine.id}`), { name: 'আমার নতুন দোকান' })).status).toBe(200);
    const move = await fsA.patch(MF(`/places/${mine.id}`), { location: { lat: 22.2, lng: 90.4 } });
    expect(move.status).toBe(403);
    expect((await sa.patch(MF(`/places/${mine.id}`), { location: { lat: 22.2, lng: 90.4 } })).body.location.lat).toBe(22.2);
    const other = (await sa.post(MF('/places'), { clientId: randomUUID(), name: 'অফিসের জায়গা', icon: 'office', location: dhaka })).body;
    expect((await fsA.patch(MF(`/places/${other.id}`), { name: 'বদল' })).status).toBe(403);
    expect((await fsA.delete(MF(`/places/${mine.id}`))).status).toBe(403);
    expect((await sa.delete(MF(`/places/${mine.id}`))).status).toBe(204);
    const list = await sa.get(MF('/places'));
    expect(list.body.items.map((p: { id: string }) => p.id)).not.toContain(mine.id);
  });
  it('the phone gets places in the snapshot and on the feed', async () => {
    const p = (await sa.post(MF('/places'), { clientId: randomUUID(), name: 'মসজিদ', icon: 'mosque', location: dhaka })).body;
    let cursor: string | undefined;
    const seen: string[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await fsA.get(MF(`/sync/bootstrap${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`));
      for (const it of r.body.items) if (it.entity === 'place') seen.push(it.id);
      if (r.body.done) break;
      cursor = r.body.nextCursor;
    }
    expect(seen).toContain(p.id);
    const feed = await fsA.get(MF('/sync/pull?cursor=0&limit=500'));
    expect(feed.body.changes.some((c: { entity: string; id: string }) => c.entity === 'place' && c.id === p.id)).toBe(true);
  });
  it('an offline create through the outbox is applied once', async () => {
    const mutationId = randomUUID();
    const push = (id: string) => fsA.post(MF('/sync/push'), { mutations: [{ mutationId: id, entity: 'place', op: 'create', payload: { name: 'ফার্মেসি', icon: 'hospital', location: dhaka }, clientTime: new Date().toISOString() }] }, idem());
    const r = await push(mutationId);
    expect(r.status).toBe(200);
    expect(r.body.results[0].status).toBe('applied');
    const again = await push(mutationId);
    expect(['replayed', 'applied']).toContain(again.body.results[0].status);
    const list = await sa.get(MF('/places?q=' + encodeURIComponent('ফার্মেসি')));
    expect(list.body.items.filter((p: { name: string }) => p.name === 'ফার্মেসি')).toHaveLength(1);
  });
  it('an edit made before the create synced names the place by its clientId', async () => {
    const mutationId = randomUUID();
    const send = (entity: string, payload: Record<string, unknown>, id: string) =>
      fsA.post(MF('/sync/push'), { mutations: [{ mutationId: id, entity, op: entity === 'place' ? 'create' : 'update', payload, clientTime: new Date().toISOString() }] }, idem());
    expect((await send('place', { name: 'দোকান-ক', icon: 'shop', location: dhaka }, mutationId)).body.results[0].status).toBe('applied');
    const e = await send('place_edit', { placeClientId: mutationId, name: 'দোকান-খ' }, randomUUID());
    expect(e.body.results[0].status).toBe('applied');
    const list = await sa.get(MF('/places?q=' + encodeURIComponent('দোকান-খ')));
    expect(list.body.items).toHaveLength(1);
    const bad = await send('place_edit', { placeClientId: randomUUID(), name: 'x' }, randomUUID());
    expect(bad.body.results[0].status).not.toBe('applied');
  });
  it('places set from the Howlader app are listed, reach the MF feed, and an MF place is stored in the same shared collection', async () => {
    const { SharedPlace } = await import('../../src/modules/microfinance/shared-places.js');
    const PlaceModel = SharedPlace();
    const { syncSharedPlaces } = await import('../../src/modules/microfinance/places.js');
    await syncSharedPlaces(true); // first look sets the watermark
    const now = new Date();
    await PlaceModel.create({ name: 'হাওলাদার-মসজিদ', icon: 'mosque', point: { type: 'Point', coordinates: [90.42, 22.16] }, createdBy: 'howlader-user-1', updatedBy: 'howlader-user-1', createdAt: new Date(now.getTime() + 1000), updatedAt: new Date(now.getTime() + 1000) });
    const list = await sa.get(MF('/places?q=' + encodeURIComponent('হাওলাদার')));
    expect(list.body.items.map((p: { name: string }) => p.name)).toContain('হাওলাদার-মসজিদ');
    const before = await PlaceModel.countDocuments({});
    const made = await sa.post(MF('/places'), { name: 'এমএফ-দোকান', icon: 'shop', location: dhaka }, idem());
    expect(made.status).toBe(201);
    expect(await PlaceModel.countDocuments({})).toBe(before + 1);
  });
});
