import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { as, createTestApp, seedBasics, type Seeded, type TestApp } from '../helpers/app.js';
import { expectConforms } from '../helpers/openapi.js';
import { deltaSync, reconcile } from '../../src/modules/erp-gateway/index.js';
import { getByErpId } from '../../src/modules/customers/index.js';

/** FR-CUS-025, contract 1.65.0: a customer's secondary address. Default visibility: staff see their whole branch. */
let t: TestApp;
let s: Seeded;
const ids: Record<string, string> = {};
type Client = Awaited<ReturnType<typeof as>>;
let fs1: Client;
let fs2: Client;
let bm: Client;
let sa: Client;
let vw: Client;
let fsB: Client;
const events: { name: string; payload: Record<string, unknown> }[] = [];

const push = (c: Client, phone: string, payload: Record<string, unknown>, mutationId = randomUUID(), op = 'create') =>
  c.post('/sync/push', { deviceId: `dev-${phone}`, mutations: [{ mutationId, entity: 'customer_secondary_address', op, payload }] });

beforeAll(async () => {
  t = await createTestApp();
  s = await seedBasics(t);
  for (const n of ['customer.address_request.created', 'customer.address_request.decided']) t.ctx.bus.on(n, async (p) => void events.push({ name: n, payload: p as Record<string, unknown> }));
  await deltaSync();
  for (const e of ['100245', '100246', '100247', '100248', '200301']) ids[e] = (await getByErpId(e))!.id;
  fs1 = await as(t, '01700000003');
  fs2 = await as(t, '01700000004');
  bm = await as(t, '01700000002');
  sa = await as(t, '01700000001');
  vw = await as(t, '01700000006');
  fsB = await as(t, '01700000005');
});
afterAll(async () => t.close());

describe('staff add (sync mutation and REST)', () => {
  it('a staff add from the phone applies at once, reaches every device, list/detail/sync carry it, ERP address unchanged', async () => {
    const id = ids['100245']!;
    const before = (await fs2.get(`/customers/${id}`)).body;
    expect(before.secondaryAddress).toBeNull();
    expect(before.secondaryAddressPending).toBeNull();
    const clientId = randomUUID();
    const mutationId = randomUUID();
    const r = await push(fs1, '01700000003', { customerId: id, clientId, action: 'set', text: '  Bazar Road,\n near the mosque ' }, mutationId);
    expect(r.status).toBe(200);
    expectConforms('POST', '/sync/push', 200, r.body);
    expect(r.body.results[0]).toMatchObject({ result: 'applied', entityId: id, status: 'added', outcome: 'added', requestId: null });

    // the same mutation twice: replayed, nothing new
    const again = await push(fs1, '01700000003', { customerId: id, clientId, action: 'set', text: '  Bazar Road,\n near the mosque ' }, mutationId);
    expect(again.body.results[0]).toMatchObject({ result: 'replayed', entityId: id, status: 'added' });
    // the same clientId through REST (another path, same key): a replay too
    const rest = await fs1.post(`/customers/${id}/secondary-address`, { clientId, text: 'Bazar Road, near the mosque' });
    expect(rest.status).toBe(200);
    expect(rest.body).toMatchObject({ outcome: 'added', replayed: true });

    // another staff member of the branch sees both addresses everywhere
    const det = await fs2.get(`/customers/${id}`);
    expectConforms('GET', '/customers/{id}', 200, det.body);
    expect(det.body.address).toBe(before.address);
    expect(det.body.secondaryAddress).toMatchObject({ text: 'Bazar Road, near the mosque', addedBy: { id: s.fs1.id, name: 'Rakib Hasan', branchCode: 'BRL01' }, updatedBy: null, updatedAt: null, source: 'field' });
    expect(det.body.version).toBeGreaterThan(before.version);
    const list = await fs2.get('/customers?limit=50');
    expectConforms('GET', '/customers', 200, list.body);
    expect(list.body.items.find((x: { id: string }) => x.id === id).secondaryAddress.text).toBe('Bazar Road, near the mosque');
    const pull = await fs2.get('/sync/pull?cursor=s_0');
    const change = pull.body.changes.find((c: { entity: string; id: string }) => c.entity === 'customer' && c.id === id);
    expect(change.data.secondaryAddress.text).toBe('Bazar Road, near the mosque');

    // history and audit
    const h = await bm.get(`/customers/${id}/secondary-address/history`);
    expectConforms('GET', '/customers/{id}/secondary-address/history', 200, h.body);
    expect(h.body.items).toHaveLength(1);
    expect(h.body.items[0]).toMatchObject({ kind: 'set', mode: 'add', status: 'applied', source: 'field', text: 'Bazar Road, near the mosque', requestedBy: { id: s.fs1.id } });
    expect(JSON.stringify((await sa.get(`/audit?entity=customer&entityId=${id}`)).body)).toContain('customer.address.added');

    // the ERP sync never touches it
    await reconcile();
    await deltaSync();
    expect((await fs1.get(`/customers/${id}`)).body.secondaryAddress.text).toBe('Bazar Road, near the mosque');
  });

  it('two staff add at once: the second is kept as an edit request (offlineConflict), answered conflict, not dropped', async () => {
    const id = ids['100246']!;
    const first = await fs2.post(`/customers/${id}/secondary-address`, { clientId: randomUUID(), text: 'Shop lane 2' });
    expect(first.status).toBe(201);
    expectConforms('POST', '/customers/{id}/secondary-address', 201, first.body);
    expect(first.body).toMatchObject({ outcome: 'added', replayed: false, offlineConflict: false, request: { kind: 'set', mode: 'add' } });

    const clientId = randomUUID();
    const late = await push(fs1, '01700000003', { customerId: id, clientId, action: 'set', text: 'Ward 5, river side' });
    expect(late.body.results[0]).toMatchObject({ result: 'conflict', entityId: id, status: 'pending', outcome: 'requested', conflict: { code: 'SECONDARY_ADDRESS_EXISTS', resolutionHint: 'sent_for_approval' } });
    expect(late.body.results[0].conflict.notifiedAt).toBeTruthy(); // 1.100.0
    const requestId = late.body.results[0].requestId as string;
    expect(requestId).toBeTruthy();

    const det = (await bm.get(`/customers/${id}`)).body;
    expect(det.secondaryAddress.text).toBe('Shop lane 2'); // the current address keeps showing
    expect(det.secondaryAddressPending).toMatchObject({ requestId, kind: 'edit', text: 'Ward 5, river side', reason: 'Added offline while another address existed', offlineConflict: true, requestedBy: { id: s.fs1.id } });

    // inbox item for the approvers, with customer, staff and text
    const inbox = await bm.get('/inbox');
    const item = inbox.body.items.find((i: { type: string; entityId: string }) => i.type === 'customer.address_request' && i.entityId === requestId);
    expect(item).toMatchObject({ typeLabel: { en: 'Second address to approve' }, context: { customer: { id }, staff: { id: s.fs1.id, branchCode: 'BRL01' }, text: 'Ward 5, river side' } });
    expect(item.summary.en).toContain('Second address change request');

    // a replay of the same offline add answers the same, nothing more is created
    const replay = await fs1.post(`/customers/${id}/secondary-address`, { clientId, text: 'Ward 5, river side' });
    expect(replay.body).toMatchObject({ outcome: 'requested', replayed: true, offlineConflict: true });
    expect((await bm.get('/customers/address-requests')).body.items.filter((x: { customerId: string }) => x.customerId === id)).toHaveLength(1);
  });

  it('the same text again is unchanged; 400 for empty or too long text and a bad clientId', async () => {
    const id = ids['100245']!;
    const same = await fs2.post(`/customers/${id}/secondary-address`, { clientId: randomUUID(), text: 'bazar road, near the mosque' });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ outcome: 'unchanged', request: null });
    expect((await fs1.post(`/customers/${id}/secondary-address`, { clientId: randomUUID(), text: '   ' })).status).toBe(400);
    expect((await fs1.post(`/customers/${id}/secondary-address`, { clientId: randomUUID(), text: 'x'.repeat(501) })).status).toBe(400);
    expect((await fs1.post(`/customers/${id}/secondary-address`, { clientId: 'nope', text: 'House 1' })).status).toBe(400);
    const bad = await push(fs1, '01700000003', { customerId: id, clientId: randomUUID(), action: 'edit', text: 'House 1', reason: 'no' });
    expect(bad.body.results[0]).toMatchObject({ result: 'rejected', error: { code: 'VALIDATION_FAILED' } });
  });
});

describe('staff requests, approval, rejection, supersede', () => {
  it('edit request needs a reason; one pending per customer; own request replaced, another user gets 409', async () => {
    const id = ids['100246']!; // fs1's offline-conflict request is pending
    const short = await fs2.post(`/customers/${id}/secondary-address/requests`, { clientId: randomUUID(), kind: 'edit', text: 'Shop lane 3', reason: 'x' });
    expect(short.status).toBe(400);
    const blocked = await fs2.post(`/customers/${id}/secondary-address/requests`, { clientId: randomUUID(), kind: 'edit', text: 'Shop lane 3', reason: 'Shop moved next door' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('INVALID_STATE');
    expect(blocked.body.details.reason).toBe('ADDRESS_REQUEST_PENDING');
    // through sync the same is a rejected item (not retryable)
    const blockedSync = await push(fs2, '01700000004', { customerId: id, clientId: randomUUID(), action: 'remove', reason: 'Customer moved away' }, randomUUID(), 'update');
    expect(blockedSync.body.results[0]).toMatchObject({ result: 'rejected', retryable: false, error: { code: 'INVALID_STATE' } });

    const oldRequestId = (await bm.get(`/customers/${id}`)).body.secondaryAddressPending.requestId as string;
    const own = await fs1.post(`/customers/${id}/secondary-address/requests`, { clientId: randomUUID(), kind: 'edit', text: 'Ward 5, river side, blue gate', reason: 'Gate colour helps find it' });
    expect(own.status).toBe(201);
    expectConforms('POST', '/customers/{id}/secondary-address/requests', 201, own.body);
    expect(own.body).toMatchObject({ outcome: 'requested', offlineConflict: false, secondaryAddress: { text: 'Shop lane 2' }, secondaryAddressPending: { kind: 'edit', text: 'Ward 5, river side, blue gate' } });
    const h = (await fs1.get(`/customers/${id}/secondary-address/history`)).body.items;
    expect(h.find((x: { id: string }) => x.id === oldRequestId)).toMatchObject({ status: 'superseded', decisionReason: 'Replaced by a newer request' });
    // the replaced item left the inbox; the requester is not notified about replacing their own request
    const open = (await bm.get('/inbox')).body.items.filter((i: { type: string; status: string }) => i.type === 'customer.address_request' && i.status !== 'resolved');
    expect(open.map((i: { entityId: string }) => i.entityId)).toEqual([own.body.request.id]);
  });

  it('approve applies the text, closes the inbox item, notifies the requester; deciding again is 409', async () => {
    const id = ids['100246']!;
    const list = await bm.get('/customers/address-requests');
    expect(list.status).toBe(200);
    expectConforms('GET', '/customers/address-requests', 200, list.body);
    const req = list.body.items.find((x: { customerId: string }) => x.customerId === id);
    expect(req).toMatchObject({ status: 'pending', kind: 'edit', customer: { id, secondaryAddress: 'Shop lane 2' }, requestedBy: { id: s.fs1.id } });
    expect(req.customer.address).toBeTypeOf('string');

    const ok = await bm.post(`/customers/address-requests/${req.id}/approve`, { note: 'checked by phone' });
    expect(ok.status).toBe(200);
    expectConforms('POST', '/customers/address-requests/{id}/approve', 200, ok.body);
    expect(ok.body).toMatchObject({ request: { status: 'approved', decidedBy: { id: s.bm.id }, decisionReason: 'checked by phone' }, secondaryAddressPending: null });
    expect(ok.body.secondaryAddress).toMatchObject({ text: 'Ward 5, river side, blue gate', addedBy: { id: s.fs2.id }, updatedBy: { id: s.fs1.id }, source: 'field' });
    expect((await fs2.get(`/customers/${id}`)).body.secondaryAddress.text).toBe('Ward 5, river side, blue gate');

    const notes = (await fs1.get('/notifications')).body.items.filter((n: { type: string }) => n.type === 'customer.address_request.decided');
    expect(notes).toHaveLength(1);
    expect(notes[0].body.en).toContain('approved');
    expect(notes[0].data).toMatchObject({ customerId: id, requestId: req.id, decision: 'approve' });
    const item = (await bm.get('/inbox?status=resolved')).body.items?.find((i: { entityId: string }) => i.entityId === req.id);
    if (item) expect(item.status).toBe('resolved');
    expect((await bm.get('/inbox')).body.items.some((i: { entityId: string; status: string }) => i.entityId === req.id && i.status === 'open')).toBe(false);

    const twice = await bm.post(`/customers/address-requests/${req.id}/approve`, {});
    expect(twice.status).toBe(409);
    expect(twice.body.details.reason).toBe('ALREADY_DECIDED');
    expect(JSON.stringify((await sa.get(`/audit?entity=customer&entityId=${id}`)).body)).toContain('customer.address.approved');
  });

  it('remove request rejected with a reason: address stays, requester told the reason', async () => {
    const id = ids['100245']!;
    const r = await push(fs2, '01700000004', { customerId: id, clientId: randomUUID(), action: 'remove', reason: 'Customer moved away' }, randomUUID(), 'update');
    expect(r.body.results[0]).toMatchObject({ result: 'applied', status: 'pending', outcome: 'requested' });
    const requestId = r.body.results[0].requestId as string;
    expect((await bm.post(`/customers/address-requests/${requestId}/reject`, {})).status).toBe(400);
    expect((await bm.post(`/customers/address-requests/${requestId}/reject`, { reason: 'no' })).status).toBe(400);
    const no = await bm.post(`/customers/address-requests/${requestId}/reject`, { reason: 'Customer still lives there' });
    expect(no.status).toBe(200);
    expectConforms('POST', '/customers/address-requests/{id}/reject', 200, no.body);
    expect(no.body).toMatchObject({ request: { status: 'rejected', kind: 'remove', decisionReason: 'Customer still lives there' }, secondaryAddress: { text: 'Bazar Road, near the mosque' }, secondaryAddressPending: null });
    const note = (await fs2.get('/notifications')).body.items.find((n: { type: string; data: { requestId: string } }) => n.type === 'customer.address_request.decided' && n.data.requestId === requestId);
    expect(note.body.en).toContain('Customer still lives there');
    expect((await bm.get('/customers/address-requests?status=rejected')).body.items.map((x: { id: string }) => x.id)).toContain(requestId);
  });
});

describe('office direct change (customer.address.manage)', () => {
  it('PUT changes at once and supersedes a pending staff request (requester told); a change needs a reason', async () => {
    const id = ids['100245']!;
    const pending = await fs1.post(`/customers/${id}/secondary-address/requests`, { clientId: randomUUID(), kind: 'edit', text: 'Bazar Road 12', reason: 'House number added' });
    expect(pending.status).toBe(201);
    const requestId = pending.body.request.id as string;
    const noReason = await sa.put(`/customers/${id}/secondary-address`, { text: 'Bazar Road 12/A' });
    expect(noReason.status).toBe(422);
    expect(noReason.body.details.rule).toBe('REASON_REQUIRED');
    const r = await sa.put(`/customers/${id}/secondary-address`, { text: 'Bazar Road 12/A', reason: 'Confirmed with the customer' });
    expect(r.status).toBe(200);
    expectConforms('PUT', '/customers/{id}/secondary-address', 200, r.body);
    expect(r.body).toMatchObject({ outcome: 'applied', secondaryAddress: { text: 'Bazar Road 12/A', source: 'office', updatedBy: { id: s.sa.id }, addedBy: { id: s.fs1.id } }, secondaryAddressPending: null, request: { mode: 'direct', status: 'applied', kind: 'edit' } });
    const h = (await fs1.get(`/customers/${id}/secondary-address/history`)).body.items;
    expect(h.find((x: { id: string }) => x.id === requestId)).toMatchObject({ status: 'superseded', decidedBy: { id: s.sa.id } });
    const note = (await fs1.get('/notifications')).body.items.find((n: { data: { requestId: string } }) => n.data?.requestId === requestId);
    expect(note.data.decision).toBe('superseded');
    expect(events.some((e) => e.name === 'customer.address_request.decided' && e.payload.requestId === requestId && e.payload.decision === 'superseded')).toBe(true);
    // same text again changes nothing
    expect((await sa.put(`/customers/${id}/secondary-address`, { text: 'Bazar Road 12/A' })).body.outcome).toBe('unchanged');
  });

  it('an office user\'s request from the app applies at once; DELETE needs a reason and is idempotent', async () => {
    const id = ids['100247']!;
    const add = await sa.put(`/customers/${id}/secondary-address`, { text: 'College Road' });
    expect(add.body).toMatchObject({ outcome: 'applied', secondaryAddress: { text: 'College Road', source: 'office', addedBy: { id: s.sa.id } } });
    const fromApp = await sa.post(`/customers/${id}/secondary-address/requests`, { clientId: randomUUID(), kind: 'edit', text: 'College Road 3', reason: 'Exact number now known' });
    expect(fromApp.status).toBe(201);
    expect(fromApp.body).toMatchObject({ outcome: 'applied', secondaryAddress: { text: 'College Road 3', source: 'office' }, secondaryAddressPending: null });
    expect((await sa.delete(`/customers/${id}/secondary-address`)).status).toBe(400);
    const del = await sa.delete(`/customers/${id}/secondary-address?reason=${encodeURIComponent('Wrong customer')}`);
    expect(del.status).toBe(200);
    expectConforms('DELETE', '/customers/{id}/secondary-address', 200, del.body);
    expect(del.body).toMatchObject({ outcome: 'applied', secondaryAddress: null, request: { kind: 'remove', mode: 'direct' } });
    expect((await sa.delete(`/customers/${id}/secondary-address?reason=${encodeURIComponent('Wrong customer')}`)).body.outcome).toBe('unchanged');
    expect(JSON.stringify((await sa.get(`/audit?entity=customer&entityId=${id}`)).body)).toContain('customer.address.removed');
    // after removal, staff may add once again
    expect((await fs2.post(`/customers/${id}/secondary-address`, { clientId: randomUUID(), text: 'Hospital Road' })).body.outcome).toBe('added');
  });
});

describe('permissions and scope', () => {
  it('401 without a token, 403 for a viewer / staff on office routes, 404 out of scope or unknown', async () => {
    const id = ids['100248']!;
    const body = { clientId: randomUUID(), text: 'Somewhere 1' };
    expect((await t.app.inject({ method: 'POST', url: `/api/v1/customers/${id}/secondary-address`, payload: body })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/customers/address-requests' })).statusCode).toBe(401);
    expect((await vw.post(`/customers/${id}/secondary-address`, body)).status).toBe(403);
    expect((await vw.get(`/customers/${id}/secondary-address/history`)).status).toBe(200);
    expect((await fs1.put(`/customers/${id}/secondary-address`, { text: 'X road' })).status).toBe(403);
    expect((await fs1.delete(`/customers/${id}/secondary-address?reason=whatever`)).status).toBe(403);
    expect((await fs1.get('/customers/address-requests')).status).toBe(403);
    expect((await fs1.post(`/customers/address-requests/${'a'.repeat(24)}/approve`, {})).status).toBe(403);
    const vwPush = await push(vw, '01700000006', { customerId: id, clientId: randomUUID(), action: 'set', text: 'X' });
    expect(vwPush.body.results[0]).toMatchObject({ result: 'rejected', error: { code: 'FORBIDDEN' } });

    // branch B staff: branch A customers are out of scope
    expect((await fsB.post(`/customers/${id}/secondary-address`, body)).status).toBe(404);
    expect((await fsB.post(`/customers/${id}/secondary-address/requests`, { clientId: randomUUID(), kind: 'remove', reason: 'Not here anymore' })).status).toBe(404);
    expect((await fsB.get(`/customers/${id}/secondary-address/history`)).status).toBe(404);
    expect((await fs1.post('/customers/not-an-id/secondary-address', body)).status).toBe(404);
    const outPush = await push(fsB, '01700000005', { customerId: id, clientId: randomUUID(), action: 'set', text: 'X' });
    expect(outPush.body.results[0]).toMatchObject({ result: 'rejected', error: { code: 'NOT_FOUND' } });

    // a branch B request is invisible to the branch A manager: not listed, 404 to decide
    const b = ids['200301']!;
    await fsB.post(`/customers/${b}/secondary-address`, { clientId: randomUUID(), text: 'Patuakhali 1' });
    const reqB = await fsB.post(`/customers/${b}/secondary-address/requests`, { clientId: randomUUID(), kind: 'edit', text: 'Patuakhali 2', reason: 'Moved to next lane' });
    expect(reqB.status).toBe(201);
    expect((await bm.get('/customers/address-requests')).body.items.some((x: { id: string }) => x.id === reqB.body.request.id)).toBe(false);
    expect((await bm.post(`/customers/address-requests/${reqB.body.request.id}/approve`, {})).status).toBe(404);
    expect((await bm.put(`/customers/${b}/secondary-address`, { text: 'X', reason: 'Wrong address' })).status).toBe(403); // direct change is super admin only (1.71.0)
    expect((await bm.delete(`/customers/${b}/secondary-address?reason=Wrong+address`)).status).toBe(403);
    expect((await bm.post('/customers/address-requests/not-an-id/reject', { reason: 'whatever reason' })).status).toBe(404);
    // the super admin sees every branch
    expect((await sa.get(`/customers/address-requests?branchId=${s.branchB}`)).body.items.map((x: { id: string }) => x.id)).toContain(reqB.body.request.id);
    expect((await bm.get('/customers/address-requests?status=nope')).status).toBe(400);
  });
});
