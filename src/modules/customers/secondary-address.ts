import { ctx } from '../../core/context/index.js';
import { AppError, businessRule, notFound } from '../../core/errors/index.js';
import { isDuplicateKey, isOid, type LeanDoc } from '../../core/db/index.js';
import { recordChange } from '../../core/changefeed/index.js';
import { branchQuery, type AuthUser } from '../../core/security/types.js';
import type { RequestMeta } from '../../core/http/router.js';
import * as audit from '../audit/index.js';
import { branchCodesOf, getUsers } from '../users/index.js';
import { AddressRequestModel, CustomerModel } from './models/customer.model.js';
import { customerFeed, displayName, loadInScope, scopeFilter } from './service.js';
import {
  OFFLINE_CONFLICT_REASON,
  addressPeople,
  addressView,
  nextAddress,
  pendingRule,
  pendingView,
  planChange,
  planStaffAdd,
  sameAddress,
  type AddressChangeMode,
  type AddressRequestKind,
  type PersonOf,
  type StoredAddressPending,
  type StoredSecondaryAddress,
} from './domain/secondary-address.js';

/**
 * Secondary address of a customer (FR-CUS-025, ADR-081): one text address kept in FOS next to the ERP `address`.
 * Staff add it once (applied at once, offline-first, idempotent by the client's `clientId`); staff change or remove it
 * through a request with a reason that an approver decides; the office (customer.address.manage) changes it directly.
 * Every change is a row in `customer_address_requests`, which is also the history.
 */

type Doc = LeanDoc;
const now = () => ctx().clock.now();

export type AddressOutcome = 'added' | 'requested' | 'applied' | 'unchanged';
const OUTCOME_OF: Record<AddressChangeMode, AddressOutcome> = { add: 'added', request: 'requested', direct: 'applied' };

const stored = (c: Doc) => (c.fos?.secondaryAddress ?? null) as StoredSecondaryAddress | null;
const storedPending = (c: Doc) => (c.fos?.secondaryAddressPending ?? null) as StoredAddressPending | null;
const customerIdOf = (c: Doc) => (c._id as { toHexString(): string }).toHexString();

async function personResolver(ids: string[]): Promise<PersonOf> {
  const uniq = [...new Set(ids.filter(Boolean))];
  const [users, codes] = await Promise.all([getUsers(uniq), branchCodesOf(uniq)]);
  return (id, storedName) => {
    const u = users.get(id);
    return { id, name: (u ? u.name.en || u.name.bn : '') || storedName || '', branchCode: codes.get(id) ?? null };
  };
}

/** The two customer fields as the list item shows them. */
async function stateOf(c: Doc) {
  const a = stored(c);
  const p = storedPending(c);
  const person = await personResolver(addressPeople(a, p));
  return { secondaryAddress: addressView(a, person), secondaryAddressPending: pendingView(p, person) };
}

/** One history / request row (`SecondaryAddressChange`). */
function changeView(r: Doc, person: PersonOf) {
  return {
    id: (r._id as { toHexString(): string }).toHexString(),
    customerId: r.customerId as string,
    kind: r.kind as AddressRequestKind,
    mode: r.mode as AddressChangeMode,
    text: (r.text ?? null) as string | null,
    previousText: (r.previousText ?? null) as string | null,
    reason: (r.reason ?? null) as string | null,
    offlineConflict: !!r.offlineConflict,
    source: r.source as 'field' | 'office',
    status: r.status as string,
    requestedBy: person(r.requestedBy as string),
    requestedAt: (r.createdAt as Date).toISOString(),
    decidedBy: r.decidedBy ? person(r.decidedBy as string) : null,
    decidedAt: r.decidedAt ? (r.decidedAt as Date).toISOString() : null,
    decisionReason: (r.decisionReason ?? null) as string | null,
  };
}

async function changeViews(rows: Doc[]) {
  const person = await personResolver(rows.flatMap((r) => [r.requestedBy, r.decidedBy].filter(Boolean) as string[]));
  return rows.map((r) => changeView(r, person));
}

async function result(outcome: AddressOutcome, c: Doc, request: Doc | null, replayed = false) {
  return {
    outcome,
    replayed,
    offlineConflict: !!request?.offlineConflict,
    request: request ? (await changeViews([request]))[0]! : null,
    ...(await stateOf(c)),
  };
}
export type AddressResult = Awaited<ReturnType<typeof result>>;

/** Everyone whose device should get the customer again: the assignee and the people named. */
async function feed(c: Doc, userIds: (string | null | undefined)[]) {
  await recordChange(await customerFeed(customerIdOf(c), c.branchId, [c.fos?.assigneeId, ...userIds]));
}

/** Whether the caller holds customer.address.manage for the customer's branch (the key, never the role; ADR-052 pattern). */
async function canManageIn(user: AuthUser, branchId: string | null | undefined): Promise<boolean> {
  const subject = branchId ? { ...user, branchIds: [branchId] } : user;
  return (await ctx().ports.permissions?.(subject))?.has('customer.address.manage') ?? false;
}

/** A clientId sent before: answer what it did, from what is stored now. */
async function replay(user: AuthUser, customerId: string, prior: Doc): Promise<AddressResult> {
  if (prior.customerId !== customerId || prior.requestedBy !== user.id) throw new AppError('INVALID_STATE', { reason: 'CLIENT_ID_REUSED' });
  const c = await loadInScope(user, customerId);
  return result(OUTCOME_OF[prior.mode as AddressChangeMode], c, prior, true);
}

async function customerEvent(c: Doc) {
  return { customerId: customerIdOf(c), branchId: c.branchId ?? null, customerName: { bn: c.name?.bn ?? '', en: c.name?.en ?? '' }, customerCode: c.code ?? '' };
}

/**
 * Staff add (REST POST /customers/{id}/secondary-address, sync `customer_secondary_address` action `set`). Applied at
 * once when the customer has none. When another user added one first, the typed text is not dropped: it becomes an
 * edit request with the reason OFFLINE_CONFLICT_REASON (`offlineConflict: true`).
 */
export async function staffAdd(user: AuthUser, customerId: string, input: { clientId: string; text: string }, meta: RequestMeta): Promise<AddressResult> {
  const c = await loadInScope(user, customerId);
  const prior = await AddressRequestModel.findOne({ clientId: input.clientId }).lean();
  if (prior) return replay(user, customerId, prior as Doc);
  const plan = planStaffAdd(stored(c), input.text);
  if (plan === 'unchanged') return result('unchanged', c, null);
  if (plan === 'convert') return createRequest(user, c, { clientId: input.clientId, kind: 'edit', text: input.text, reason: OFFLINE_CONFLICT_REASON, offlineConflict: true }, meta);
  const at = now();
  const value = nextAddress(null, input.text, { id: user.id, name: displayName(user) }, at, 'field');
  // Only while there is none: two staff adding at once cannot both win.
  const after = (await CustomerModel.findOneAndUpdate({ _id: customerId, 'fos.secondaryAddress': null }, { $set: { 'fos.secondaryAddress': value }, $inc: { version: 1 } }, { new: true }).lean()) as Doc | null;
  if (!after) return staffAdd(user, customerId, input, meta); // someone else got there first: convert
  let row: Doc;
  try {
    row = (await AddressRequestModel.create({ clientId: input.clientId, customerId, branchId: c.branchId ?? null, kind: 'set', mode: 'add', text: input.text, source: 'field', requestedBy: user.id, status: 'applied', decidedAt: at })).toObject() as Doc;
  } catch (e) {
    if (!isDuplicateKey(e)) throw e;
    row = (await AddressRequestModel.findOne({ clientId: input.clientId }).lean()) as Doc;
  }
  await feed(after, [user.id]);
  await audit.record({ actor: user, action: 'customer.address.added', entity: 'customer', entityId: customerId, branchId: c.branchId ?? null, before: { secondaryAddress: null }, after: { secondaryAddress: input.text }, reason: null, meta });
  return result('added', after, row);
}

/**
 * Staff change or removal (REST POST /customers/{id}/secondary-address/requests, sync action `edit` / `remove`).
 * An edit while there is no address is an add; the same text or removing nothing changes nothing. Someone who may
 * manage the address in the customer's branch changes it at once.
 */
export async function requestChange(
  user: AuthUser,
  customerId: string,
  input: { clientId: string; kind: 'edit' | 'remove'; text?: string | null | undefined; reason: string },
  meta: RequestMeta,
): Promise<AddressResult> {
  const c = await loadInScope(user, customerId);
  const prior = await AddressRequestModel.findOne({ clientId: input.clientId }).lean();
  if (prior) return replay(user, customerId, prior as Doc);
  const text = input.kind === 'edit' ? (input.text ?? '') : null;
  const plan = planChange(stored(c), input.kind, text);
  if (plan === 'add') return staffAdd(user, customerId, { clientId: input.clientId, text: text! }, meta);
  if (plan === 'unchanged') return result('unchanged', c, null);
  if (await canManageIn(user, c.branchId)) return applyDirect(user, c, { kind: input.kind, text, reason: input.reason, clientId: input.clientId }, meta);
  return createRequest(user, c, { clientId: input.clientId, kind: input.kind, text, reason: input.reason, offlineConflict: false }, meta);
}

async function createRequest(
  user: AuthUser,
  c: Doc,
  input: { clientId: string; kind: 'edit' | 'remove'; text: string | null; reason: string; offlineConflict: boolean },
  meta: RequestMeta,
): Promise<AddressResult> {
  const customerId = customerIdOf(c);
  const pending = (await AddressRequestModel.findOne({ customerId, status: 'pending' }).lean()) as Doc | null;
  const rule = pendingRule(pending as { requestedBy: string } | null, user.id);
  if (rule === 'blocked') throw new AppError('INVALID_STATE', { reason: 'ADDRESS_REQUEST_PENDING', requestId: pending!._id.toHexString() });
  const at = now();
  if (rule === 'replace')
    await AddressRequestModel.updateOne({ _id: pending!._id, status: 'pending' }, { $set: { status: 'superseded', decidedBy: user.id, decidedAt: at, decisionReason: 'Replaced by a newer request' } });
  let row: Doc;
  try {
    row = (
      await AddressRequestModel.create({
        clientId: input.clientId,
        customerId,
        branchId: c.branchId ?? null,
        kind: input.kind,
        mode: 'request',
        text: input.text,
        previousText: stored(c)?.text ?? null,
        reason: input.reason,
        offlineConflict: input.offlineConflict,
        source: 'field',
        requestedBy: user.id,
        status: 'pending',
      })
    ).toObject() as Doc;
  } catch (e) {
    if (!isDuplicateKey(e)) throw e;
    const again = await AddressRequestModel.findOne({ clientId: input.clientId }).lean();
    if (again) return replay(user, customerId, again as Doc);
    // Another user's request was created in between (one pending per customer).
    const other = await AddressRequestModel.findOne({ customerId, status: 'pending' }).lean();
    throw new AppError('INVALID_STATE', { reason: 'ADDRESS_REQUEST_PENDING', ...(other ? { requestId: other._id.toHexString() } : {}) });
  }
  const requestId = row._id.toHexString();
  const mirror: StoredAddressPending = { requestId, kind: input.kind, text: input.text, reason: input.reason, requestedBy: user.id, requestedByName: displayName(user), requestedAt: at, offlineConflict: input.offlineConflict };
  const after = (await CustomerModel.findByIdAndUpdate(customerId, { $set: { 'fos.secondaryAddressPending': mirror }, $inc: { version: 1 } }, { new: true }).lean()) as Doc;
  await feed(after, [user.id]);
  await audit.record({
    actor: user,
    action: 'customer.address.requested',
    entity: 'customer',
    entityId: customerId,
    branchId: c.branchId ?? null,
    before: { secondaryAddress: stored(c)?.text ?? null },
    after: { kind: input.kind, text: input.text, requestId, offlineConflict: input.offlineConflict, ...(rule === 'replace' ? { replaced: pending!._id.toHexString() } : {}) },
    reason: input.reason,
    meta,
  });
  if (rule === 'replace')
    await ctx().bus.emit('customer.address_request.decided', { ...(await customerEvent(c)), requestId: pending!._id.toHexString(), decision: 'superseded', requestedBy: user.id, decidedBy: user.id, notify: false });
  await ctx().bus.emit('customer.address_request.created', { ...(await customerEvent(c)), requestId, kind: input.kind, text: input.text, requestedBy: user.id, offlineConflict: input.offlineConflict });
  return result('requested', after, row);
}

/** An office change, applied at once; closes an open request as superseded (the requester is told). */
async function applyDirect(
  user: AuthUser,
  c: Doc,
  input: { kind: 'edit' | 'remove'; text: string | null; reason: string | null; clientId: string | null },
  meta: RequestMeta,
): Promise<AddressResult> {
  const customerId = customerIdOf(c);
  const at = now();
  const prev = stored(c);
  const value = input.kind === 'remove' ? null : nextAddress(prev, input.text!, { id: user.id, name: displayName(user) }, at, 'office');
  const superseded = (await AddressRequestModel.findOneAndUpdate(
    { customerId, status: 'pending' },
    { $set: { status: 'superseded', decidedBy: user.id, decidedAt: at, decisionReason: 'Changed directly by the office' } },
    { new: true },
  ).lean()) as Doc | null;
  let row: Doc;
  try {
    row = (
      await AddressRequestModel.create({
        clientId: input.clientId,
        customerId,
        branchId: c.branchId ?? null,
        kind: input.kind === 'remove' ? 'remove' : prev ? 'edit' : 'set',
        mode: 'direct',
        text: input.text,
        previousText: prev?.text ?? null,
        reason: input.reason,
        source: 'office',
        requestedBy: user.id,
        status: 'applied',
        decidedBy: user.id,
        decidedAt: at,
      })
    ).toObject() as Doc;
  } catch (e) {
    if (isDuplicateKey(e) && input.clientId) {
      const again = await AddressRequestModel.findOne({ clientId: input.clientId }).lean();
      if (again) return replay(user, customerId, again as Doc);
    }
    throw e;
  }
  const after = (await CustomerModel.findByIdAndUpdate(customerId, { $set: { 'fos.secondaryAddress': value, 'fos.secondaryAddressPending': null }, $inc: { version: 1 } }, { new: true }).lean()) as Doc;
  await feed(after, [user.id, superseded?.requestedBy as string | undefined]);
  await audit.record({
    actor: user,
    action: input.kind === 'remove' ? 'customer.address.removed' : 'customer.address.set',
    entity: 'customer',
    entityId: customerId,
    branchId: c.branchId ?? null,
    before: { secondaryAddress: prev?.text ?? null },
    after: { secondaryAddress: value?.text ?? null, ...(superseded ? { superseded: superseded._id.toHexString() } : {}) },
    reason: input.reason,
    meta,
  });
  if (superseded)
    await ctx().bus.emit('customer.address_request.decided', {
      ...(await customerEvent(c)),
      requestId: superseded._id.toHexString(),
      decision: 'superseded',
      requestedBy: superseded.requestedBy,
      decidedBy: user.id,
      notify: superseded.requestedBy !== user.id,
    });
  return result('applied', after, row);
}

/** PUT /customers/{id}/secondary-address (customer.address.manage): add or change at once; a change needs a reason. */
export async function officeSet(user: AuthUser, customerId: string, input: { text: string; reason?: string | undefined }, meta: RequestMeta): Promise<AddressResult> {
  const c = await loadInScope(user, customerId);
  const prev = stored(c);
  if (prev && sameAddress(prev.text, input.text)) return result('unchanged', c, null);
  if (prev && !input.reason) throw businessRule('REASON_REQUIRED');
  return applyDirect(user, c, { kind: 'edit', text: input.text, reason: input.reason ?? null, clientId: null }, meta);
}

/** DELETE /customers/{id}/secondary-address?reason= (customer.address.manage). Removing nothing changes nothing. */
export async function officeRemove(user: AuthUser, customerId: string, reason: string, meta: RequestMeta): Promise<AddressResult> {
  const c = await loadInScope(user, customerId);
  if (!stored(c)) return result('unchanged', c, null);
  return applyDirect(user, c, { kind: 'remove', text: null, reason, clientId: null }, meta);
}

/** GET /customers/{id}/secondary-address/history: every change, newest first. */
export async function history(user: AuthUser, customerId: string) {
  await loadInScope(user, customerId);
  const rows = (await AddressRequestModel.find({ customerId }).sort({ createdAt: -1, _id: -1 }).limit(200).lean()) as Doc[];
  return { items: await changeViews(rows) };
}

/** GET /customers/address-requests (customer.address.approve): requests of customers in the caller's scope. */
export async function listRequests(user: AuthUser, q: { branchId?: string | undefined; status?: string | undefined }) {
  const rows = (await AddressRequestModel.find({ ...branchQuery(user, q.branchId), mode: 'request', status: q.status ?? 'pending' })
    .sort({ createdAt: -1, _id: -1 })
    .limit(200)
    .lean()) as Doc[];
  const customers = (await CustomerModel.find({ _id: { $in: [...new Set(rows.map((r) => r.customerId as string))].filter(isOid) }, ...(await scopeFilter(user)) })
    .select({ name: 1, code: 1, address: 1, 'fos.secondaryAddress': 1 })
    .lean()) as Doc[];
  const byId = new Map(customers.map((c) => [customerIdOf(c), c]));
  const inScope = rows.filter((r) => byId.has(r.customerId as string));
  const views = await changeViews(inScope);
  return {
    items: views.map((v) => {
      const c = byId.get(v.customerId)!;
      return { ...v, customer: { id: v.customerId, name: { bn: c.name?.bn ?? '', en: c.name?.en ?? '' }, code: c.code ?? '', address: c.address ?? '', secondaryAddress: stored(c)?.text ?? null } };
    }),
  };
}

/** POST /customers/address-requests/{id}/approve | reject (customer.address.approve). */
export async function decide(user: AuthUser, id: string, input: { decision: 'approve' | 'reject'; reason?: string | undefined }, meta: RequestMeta) {
  if (!isOid(id)) throw notFound('address_request');
  const r = (await AddressRequestModel.findOne({ _id: id, mode: 'request', ...branchQuery(user, undefined) }).lean()) as Doc | null;
  if (!r) throw notFound('address_request');
  await loadInScope(user, r.customerId as string).catch(() => {
    throw notFound('address_request');
  });
  if (r.status !== 'pending') throw new AppError('INVALID_STATE', { reason: 'ALREADY_DECIDED', status: r.status });
  const at = now();
  const approve = input.decision === 'approve';
  const claimed = (await AddressRequestModel.findOneAndUpdate(
    { _id: id, status: 'pending' },
    { $set: { status: approve ? 'approved' : 'rejected', decidedBy: user.id, decidedAt: at, decisionReason: input.reason ?? null } },
    { new: true },
  ).lean()) as Doc | null;
  if (!claimed) throw new AppError('INVALID_STATE', { reason: 'ALREADY_DECIDED' });
  const customerId = r.customerId as string;
  const before = (await CustomerModel.findById(customerId).lean()) as Doc;
  const prev = stored(before);
  const set: Record<string, unknown> = {};
  if (approve) {
    const requester = (await getUsers([r.requestedBy as string])).get(r.requestedBy as string);
    const by = { id: r.requestedBy as string, name: requester ? requester.name.bn || requester.name.en : '' };
    set['fos.secondaryAddress'] = r.kind === 'remove' ? null : nextAddress(prev, r.text as string, by, at, 'field');
  }
  // The mirror is cleared only if it still names this request.
  await CustomerModel.updateOne({ _id: customerId, 'fos.secondaryAddressPending.requestId': id }, { $set: { 'fos.secondaryAddressPending': null } });
  const after = (await CustomerModel.findByIdAndUpdate(customerId, { ...(approve ? { $set: set } : {}), $inc: { version: 1 } }, { new: true }).lean()) as Doc;
  await feed(after, [r.requestedBy as string]);
  await audit.record({
    actor: user,
    action: approve ? 'customer.address.approved' : 'customer.address.rejected',
    entity: 'customer',
    entityId: customerId,
    branchId: r.branchId ?? null,
    before: { secondaryAddress: prev?.text ?? null },
    after: { requestId: id, kind: r.kind, ...(approve ? { secondaryAddress: stored(after)?.text ?? null } : { requested: r.text ?? null }) },
    reason: input.reason ?? null,
    meta,
  });
  await ctx().bus.emit('customer.address_request.decided', {
    ...(await customerEvent(after)),
    requestId: id,
    decision: input.decision,
    reason: input.reason ?? null,
    requestedBy: r.requestedBy,
    decidedBy: user.id,
    notify: r.requestedBy !== user.id,
  });
  return { request: (await changeViews([claimed]))[0]!, ...(await stateOf(after)) };
}
