import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { AppError, businessRule, notFound } from '../../core/errors/index.js';
import { isDuplicateKey, isOid, newId, type LeanDoc } from '../../core/db/index.js';
import { recordChange } from '../../core/changefeed/index.js';
import { decodeCursor, encodeCursor } from '../../core/http/index.js';
import { formatBdt } from '../../core/money/index.js';
import { addDays, businessDate, isIsoDate } from '../../core/time/index.js';
import type { RequestMeta } from '../../core/http/router.js';
import type { JobRunOptions } from '../../core/jobs/index.js';
import { branchQuery, hasAllBranches, type AuthUser } from '../../core/security/types.js';
import * as audit from '../audit/index.js';
import { raiseInboxItem, resolveInboxItem } from '../inbox/index.js';
import { getSetting } from '../settings/index.js';
import { branchCodesOf, findByErpEmployeeId, getUsers } from '../users/index.js';
import { countedErpPayments, erpPaidBetween, getCustomerRef, getCustomerRefs, inScope, setOpenPromiseDates, setPromiseCycle, type ActivityPerson, type PromiseCycleOverlay, type TimelineItem } from '../customers/index.js';
import { collectionsOfCustomer, pendingFieldPayments } from '../collections/index.js';
import { BAD_ENDINGS, cycleOf, monthCounters, type CyclePromise } from './domain/cycle.js';
import { dateInRange, isDue, promiseFor, verdict } from './domain/evaluate.js';
import { FOLLOW_UP_STATUSES, attemptOf, chainRootOf, followUpOverdue, followUpProblem, newestFollowUp, nextInChain } from './domain/follow-up.js';
import { belongsTo, monthsOf } from './domain/history.js';
import { PromiseModel } from './models/promise.model.js';

type Lean = LeanDoc;
const today = () => businessDate(ctx().clock.now());

export const createSchema = z.object({
  clientId: z.string().uuid(),
  customerId: z.string().max(64),
  erpPlanId: z.string().max(64).optional(),
  promisedDate: z.string().refine(isIsoDate, 'YYYY-MM-DD'),
  promisedAmountPoisha: z.number().int().min(1),
  note: z.string().max(500).optional(),
  /** 1.45.0 (FR-PRM-006): the broken / partially kept promise of the same customer this one follows up. */
  followUpOf: z.string().max(64).nullish(),
  /** 1.58.0 (FR-LOC-018): where the staff member was; null with a reason when the phone had no fix. */
  geo: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracyM: z.number().min(0), mock: z.boolean().default(false), fixAt: z.string().optional() }).nullish(),
  geoUnavailableReason: z.enum(['permission_denied', 'location_off', 'timeout', 'no_fix']).optional(),
});

/**
 * FR-LOC-018 (1.58.0, ADR-076): a promise made in the staff app without a location is kept and flagged `no_location`,
 * like a visit or collection (never refused, ADR-018). The office records promises from admin-web without one.
 */
export function locationFlags(client: 'app' | 'web', geo: { mock?: boolean } | null | undefined): string[] {
  if (geo) return geo.mock ? ['mock_location'] : [];
  return client === 'app' ? ['no_location'] : [];
}

function view(p: Lean) {
  return {
    id: p._id.toHexString(),
    clientId: p.clientId,
    customerId: p.customerId,
    ...(p.erpPlanId ? { erpPlanId: p.erpPlanId } : {}),
    promisedDate: p.promisedDate,
    promisedAmountPoisha: p.promisedAmountPoisha,
    ...(p.note ? { note: p.note } : {}),
    ownerId: p.ownerId,
    createdBy: (p.createdBy as string | undefined) ?? p.ownerId,
    status: p.status,
    paidTowardsPoisha: p.paidTowardsPoisha ?? 0,
    createdAt: (p.createdAt as Date).toISOString(),
    // 1.54.0 (FR-PRM-007): the Dhaka day it was made (payments from this day count towards it).
    createdDate: p.createdDate as string,
    // 1.45.0 (FR-PRM-006): null on a first promise.
    followUpOf: (p.followUpOf as string | null | undefined) ?? null,
    followUpId: (p.followUpId as string | null | undefined) ?? null,
    attempt: attemptOf({ attempt: p.attempt as number | null | undefined }),
    chainRootId: chainRootOf({ id: p._id.toHexString(), chainRootId: p.chainRootId as string | null | undefined }),
    closedAt: p.closedAt ? (p.closedAt as Date).toISOString() : null,
    // 1.58.0 (FR-LOC-018): promises older than 1.58.0 have neither.
    geo: (p.geo as { lat: number; lng: number; accuracyM: number; mock: boolean } | null | undefined) ?? null,
    ...(p.geoUnavailableReason ? { geoUnavailableReason: p.geoUnavailableReason as string } : {}),
    flags: (p.flags as string[] | undefined) ?? [],
  };
}

export interface PersonRef {
  id: string;
  name: string;
  branchCode: string | null;
}

/** 1.64.0 (FR-PRM-009): display refs "name · branch code" of users, by id. */
async function personRefs(ids: string[]): Promise<(id: string) => PersonRef> {
  const unique = [...new Set(ids.filter(Boolean))];
  const [users, codes] = await Promise.all([getUsers(unique), branchCodesOf(unique)]);
  return (id: string) => {
    const u = users.get(id);
    return { id, name: u ? u.name.en || u.name.bn : '', branchCode: codes.get(id) ?? null };
  };
}

/**
 * The promise with the display names of its owner (the customer's assignee) and of who made it (contract 1.31.0),
 * and since 1.64.0 `maker` (who made it, with branch code).
 */
async function namedAll(rows: Lean[]) {
  const refOf = await personRefs(rows.flatMap((r) => [r.ownerId, r.createdBy ?? r.ownerId]));
  return rows.map((p) => {
    const by = refOf(p.createdBy ?? p.ownerId);
    return { ...view(p), ownerName: refOf(p.ownerId).name, createdByName: by.name, maker: by };
  });
}
const named = async (p: Lean) => (await namedAll([p]))[0]!;

/** Writes (cancel) stay with the owner; reads use [readScope]. */
export function scopeFilter(user: AuthUser): Record<string, unknown> {
  if (hasAllBranches(user)) return {};
  if (user.role === 'field_staff') return { ownerId: user.id };
  return { branchId: { $in: user.branchIds } };
}

/** Who may READ a promise (FR-ACT-002, ADR-046): staff see every promise of their branches. */
export function readScope(user: AuthUser): Record<string, unknown> {
  return hasAllBranches(user) ? {} : { branchId: { $in: user.branchIds } };
}

/** Keep the customers overlay (`promised_today` filter) in step with open promises. */
async function syncOverlay(customerId: string) {
  const open = await PromiseModel.find({ customerId, status: 'open' }).select('promisedDate').lean();
  await setOpenPromiseDates(customerId, [...new Set(open.map((p) => p.promisedDate))]);
}

async function touch(p: Lean) {
  await recordChange({ entity: 'promise', entityId: p._id.toHexString(), userIds: [p.ownerId, p.createdBy], branchId: p.branchId, fanoutBranchId: p.branchId });
}

const noFollowUpKey = (promiseId: string) => `promise.no_follow_up:${promiseId}`;

const asCyclePromise = (p: Lean): CyclePromise => ({
  id: p._id.toHexString(),
  status: p.status as string,
  createdDate: p.createdDate as string,
  promisedDate: p.promisedDate as string,
  promisedAmountPoisha: p.promisedAmountPoisha as number,
  paidTowardsPoisha: (p.paidTowardsPoisha as number | undefined) ?? 0,
  createdBy: (p.createdBy as string | undefined) ?? (p.ownerId as string),
  ownerId: p.ownerId as string,
  createdAt: p.createdAt as Date,
});

/**
 * FR-PRM-007 (ADR-072): work out the customer's promise cycle and store it on the customer (the customers module
 * sends it to phones when it changed). Runs when a promise is made, cancelled or judged and when an ERP payment or a
 * field collection of the customer arrives or goes away. Counted money: ERP payments (not removed, not to a returned
 * invoice) and field collections the ERP does not have yet (not on a returned invoice).
 */
export async function recomputeCycle(customerId: string): Promise<boolean> {
  const rows = (await PromiseModel.find({ customerId })
    .select({ status: 1, createdDate: 1, promisedDate: 1, promisedAmountPoisha: 1, paidTowardsPoisha: 1, createdBy: 1, ownerId: 1, createdAt: 1 })
    .lean()) as Lean[];
  // Promises are never deleted: a customer without one never had a cycle, so there is nothing to write.
  if (!rows.length) return false;
  const erp = await countedErpPayments(customerId);
  const returned = new Set(erp.returnedPlanIds);
  const field = (await pendingFieldPayments(customerId)).filter((f) => !f.erpPlanId || !returned.has(f.erpPlanId));
  const c = cycleOf(rows.map(asCyclePromise), [...erp.payments, ...field]);
  const overlay: PromiseCycleOverlay | null =
    c.state === 'none' || !c.latest
      ? null
      : {
          state: c.state,
          resolvedBy: c.resolvedBy,
          brokenDate: c.brokenDate,
          breakCount: c.breakCount,
          paidAfterLatestPromise: c.paidAfterLatestPromise,
          latest: {
            id: c.latest.id,
            status: c.latest.status,
            createdDate: c.latest.createdDate,
            promisedDate: c.latest.promisedDate,
            promisedAmountPoisha: c.latest.promisedAmountPoisha,
            paidTowardsPoisha: c.latest.paidTowardsPoisha,
            createdBy: c.latest.createdBy,
            // 1.64.0 (FR-PRM-009): the owner is shown next to who made it when they differ.
            ...(c.latest.ownerId ? { ownerId: c.latest.ownerId } : {}),
          },
        };
  return setPromiseCycle(customerId, overlay);
}

/** One-time backfill (migration 20261130-0003): every customer that has a promise gets its cycle; phones get it. */
export async function recomputeAllCycles(): Promise<number> {
  let n = 0;
  for (const id of (await PromiseModel.distinct('customerId')) as string[]) if (await recomputeCycle(String(id))) n++;
  return n;
}

/** FR-PRM-006: the promise a new one follows up, checked against the caller's read scope and the customer. */
async function followUpParent(user: AuthUser, parentId: string, customerId: string): Promise<Lean> {
  const parent = isOid(parentId) ? ((await PromiseModel.findOne({ _id: parentId, ...readScope(user) }).lean()) as Lean | null) : null;
  const problem = followUpProblem(parent ? { id: parent._id.toHexString(), customerId: parent.customerId, status: parent.status } : null, customerId);
  if (problem || !parent) throw businessRule('PROMISE_FOLLOW_UP_INVALID', { reason: problem ?? 'NOT_FOUND', followUpOf: parentId });
  return parent;
}

/** The parent shows its newest follow-up that is not cancelled; devices and lists are told when that changes. */
async function refreshFollowUpId(parentId: string): Promise<void> {
  const parent = (await PromiseModel.findById(parentId).lean()) as Lean | null;
  if (!parent) return;
  const children = (await PromiseModel.find({ followUpOf: parentId }).select('_id status createdAt').lean()) as Lean[];
  const next = newestFollowUp(children.map((c) => ({ id: c._id.toHexString(), status: c.status, createdAt: c.createdAt as Date })));
  if ((parent.followUpId ?? null) === next) return;
  await PromiseModel.updateOne({ _id: parent._id }, { $set: { followUpId: next } });
  await touch(parent);
  if (next) await resolveInboxItem(noFollowUpKey(parentId));
}

/**
 * What follows the insert of a new promise, done again for a retry of the same clientId. The insert comes first and
 * the rest is not in a transaction, so a request that died in between left the promise saved and the older open one
 * not superseded (later judged `broken` on its own: a false broken promise, with its inbox item and break count), no
 * feed entry and no cycle; the retry used to answer 200 and leave it so. Every step is safe to repeat.
 */
async function finishCreate(p: Lean): Promise<void> {
  if (p.status === 'open') {
    const older = (await PromiseModel.find({ customerId: p.customerId, status: 'open', _id: { $ne: p._id }, createdAt: { $lte: p.createdAt }, ...(p.erpPlanId ? { erpPlanId: { $in: [p.erpPlanId, null] } } : {}) }).lean()) as Lean[];
    for (const o of older) {
      const r = await PromiseModel.updateOne({ _id: o._id, status: 'open' }, { $set: { status: 'superseded', closedAt: ctx().clock.now(), closeReason: `superseded by ${p._id.toHexString()}` } });
      if (r.modifiedCount === 1) await touch(o);
    }
  }
  await syncOverlay(p.customerId);
  await touch(p);
  if (p.followUpOf) await refreshFollowUpId(p.followUpOf as string);
  await recomputeCycle(p.customerId as string);
}

/** FR-PRM-001: one open promise per plan; a new one supersedes the old (history kept). Idempotent by clientId. */
export async function create(user: AuthUser, input: z.infer<typeof createSchema>, meta?: RequestMeta): Promise<{ statusCode: 200 | 201; body: Awaited<ReturnType<typeof named>> }> {
  const prior = (await PromiseModel.findOne({ clientId: input.clientId }).lean()) as Lean | null;
  if (prior) {
    if (prior.createdBy !== user.id) throw new AppError('IDEMPOTENCY_MISMATCH', { clientId: input.clientId });
    await finishCreate(prior);
    return { statusCode: 200, body: await named((await PromiseModel.findById(prior._id).lean()) as Lean) };
  }
  const c = await getCustomerRef(user, input.customerId);
  if (!c?.branchId) throw notFound('customer');
  const parent = input.followUpOf ? await followUpParent(user, input.followUpOf, c.id) : null;
  if (!dateInRange(input.promisedDate, today())) throw businessRule('PROMISE_DATE_RANGE', { min: today(), maxDaysAhead: 60 });
  const active = c.plans.filter((p) => p.status === 'active');
  const erpPlanId = input.erpPlanId ?? (active.length === 1 ? active[0]!.erpPlanId : null);
  if (!erpPlanId && active.length > 1) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'erpPlanId', message: 'required when the customer has more than one active plan' }] });
  const now = ctx().clock.now();
  try {
    // 1.64.0 (FR-PRM-001, FR-PRM-009): a promise without an invoice covers every invoice (as in evaluation), so it
    // replaces, and is replaced by, any open promise of the customer. Before 1.64.0 only an exact invoice match was
    // superseded: a promise made while the invoice was active (with its id) and one made after it was defaulted
    // (without) both stayed open, and the older one went on naming who promised.
    const old = (await PromiseModel.find({ customerId: c.id, status: 'open', ...(erpPlanId ? { erpPlanId: { $in: [erpPlanId, null] } } : {}) }).lean()) as Lean[];
    const id = newId();
    const doc = await PromiseModel.create({
      _id: id,
      clientId: input.clientId,
      branchId: c.branchId,
      customerId: c.id,
      erpPlanId,
      ownerId: c.assigneeId ?? user.id,
      createdBy: user.id,
      promisedDate: input.promisedDate,
      promisedAmountPoisha: input.promisedAmountPoisha,
      note: input.note ?? null,
      createdAt: now,
      createdDate: today(),
      geo: input.geo ? { lat: input.geo.lat, lng: input.geo.lng, accuracyM: input.geo.accuracyM, mock: input.geo.mock } : null,
      geoUnavailableReason: !input.geo && user.client === 'app' ? (input.geoUnavailableReason ?? 'no_fix') : null,
      flags: locationFlags(user.client, input.geo),
      // A first promise is the root of its own chain.
      ...(parent ? { followUpOf: parent._id.toHexString(), ...nextInChain({ id: parent._id.toHexString(), customerId: parent.customerId, status: parent.status, attempt: parent.attempt, chainRootId: parent.chainRootId }) } : { attempt: 1, chainRootId: id }),
    });
    for (const o of old) {
      await PromiseModel.updateOne({ _id: o._id, status: 'open' }, { $set: { status: 'superseded', closedAt: now, closeReason: `superseded by ${doc._id.toHexString()}` } });
      await touch(o);
    }
    const lean = doc.toObject() as Lean;
    await syncOverlay(c.id);
    await touch(lean);
    if (parent) await refreshFollowUpId(parent._id.toHexString());
    await recomputeCycle(c.id);
    // FR-AUD-001: the office recording a promise from admin-web is audited (the app's promises are the staff's own work).
    if (user.client === 'web')
      await audit.record({ actor: user, action: 'promise.created', entity: 'promise', entityId: lean._id.toHexString(), branchId: c.branchId, after: { customerId: c.id, erpPlanId, promisedDate: input.promisedDate, promisedAmountPoisha: input.promisedAmountPoisha, followUpOf: lean.followUpOf ?? null }, ...(meta ? { meta } : {}) });
    await ctx().bus.emit('promise.created', { promiseId: lean._id.toHexString(), customerId: c.id, branchId: c.branchId, ownerId: lean.ownerId, createdBy: lean.createdBy ?? lean.ownerId, promisedDate: input.promisedDate, promisedAmountPoisha: input.promisedAmountPoisha });
    return { statusCode: 201, body: await named(lean) };
  } catch (e) {
    if (isDuplicateKey(e)) return create(user, input, meta);
    throw e;
  }
}

export async function cancel(user: AuthUser, id: string, reason: string) {
  if (!isOid(id)) throw notFound('promise');
  const p = (await PromiseModel.findOne({ _id: id, ...scopeFilter(user) }).lean()) as Lean | null;
  if (!p) throw notFound('promise');
  if (p.status !== 'open') throw new AppError('INVALID_STATE', { reason: 'PROMISE_NOT_OPEN', status: p.status });
  await PromiseModel.updateOne({ _id: id, status: 'open' }, { $set: { status: 'cancelled', closedAt: ctx().clock.now(), closeReason: reason } });
  await syncOverlay(p.customerId);
  await touch(p);
  if (p.followUpOf) await refreshFollowUpId(p.followUpOf as string);
  await recomputeCycle(p.customerId as string);
  return named((await PromiseModel.findById(id).lean()) as Lean);
}

/** 1.62.0 (FR-PRM-008): how many promises of each customer ended broken or partly kept (all time). */
export async function breakCounts(customerIds: string[]): Promise<Map<string, number>> {
  const ids = [...new Set(customerIds)];
  if (!ids.length) return new Map();
  const rows = await PromiseModel.aggregate<{ _id: string; n: number }>([{ $match: { customerId: { $in: ids }, status: { $in: [...BAD_ENDINGS] } } }, { $group: { _id: '$customerId', n: { $sum: 1 } } }]);
  return new Map(rows.map((r) => [r._id, r.n]));
}

/** List rows carry display refs so admin tables need no extra calls (contract 1.4.0). */
async function withRefs(rows: Lean[]) {
  const refs = await getCustomerRefs(rows.map((r) => r.customerId));
  const users = await getUsers(rows.flatMap((r) => [r.ownerId, r.createdBy ?? r.ownerId]));
  // 1.62.0 (FR-PRM-008): the customer's break count and the owner's branch code, so lists read "Karim · BRL01".
  const [breaks, codes] = await Promise.all([breakCounts(rows.map((r) => r.customerId)), branchCodesOf(rows.flatMap((r) => [r.ownerId, r.createdBy ?? r.ownerId]))]);
  return rows.map((p) => {
    const ref = refs.get(p.customerId);
    const u = users.get(p.ownerId);
    const by = users.get(p.createdBy ?? p.ownerId);
    return {
      ...view(p),
      ownerName: u ? u.name.en || u.name.bn : '',
      createdByName: by ? by.name.en || by.name.bn : '',
      customer: { id: p.customerId, name: ref?.name ?? { bn: '', en: '' }, code: ref?.code ?? '', breakCount: breaks.get(p.customerId) ?? 0 },
      owner: { id: p.ownerId, name: u ? u.name.en || u.name.bn : '', branchCode: codes.get(p.ownerId) ?? null },
      // 1.64.0 (FR-PRM-009): who made it, with branch code ("Karim · BRL01").
      maker: { id: (p.createdBy ?? p.ownerId) as string, name: by ? by.name.en || by.name.bn : '', branchCode: codes.get((p.createdBy ?? p.ownerId) as string) ?? null },
    };
  });
}

export async function list(user: AuthUser, q: { branchId?: string | undefined; ownerId?: string | undefined; createdBy?: string | undefined; brokenWithoutFollowUp?: 'true' | 'false' | undefined; followUpOf?: string | undefined; customerId?: string | undefined; date?: string | undefined; from?: string | undefined; to?: string | undefined; status?: string | undefined; limit: number; cursor?: string | undefined }) {
  const f: Record<string, unknown> = { ...readScope(user), ...(q.branchId ? branchQuery(user, q.branchId) : {}) };
  if (q.ownerId && user.role !== 'field_staff') f.ownerId = q.ownerId;
  // 1.45.0 (FR-PRM-006): who made it; the read scope above still applies.
  if (q.createdBy) f.createdBy = q.createdBy;
  if (q.followUpOf) f.followUpOf = q.followUpOf;
  if (q.brokenWithoutFollowUp === 'true') {
    f.status = { $in: [...FOLLOW_UP_STATUSES] };
    f.followUpId = null; // also matches promises older than 1.45.0 that have no such field
  }
  if (q.customerId) {
    // 1.54.0 (FR-PRM-007): a customer's history only for a customer in the caller's customer scope (CLAUDE.md §2.7).
    if (!(await inScope(user, q.customerId))) throw notFound('customer');
    f.customerId = q.customerId;
  }
  // `date` wins over the inclusive `from`/`to` range on the promised date.
  if (q.date) f.promisedDate = q.date;
  else if (q.from || q.to) f.promisedDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  if (q.status) f.status = q.status;
  const cur = decodeCursor<{ id: string }>(q.cursor);
  const rows = (await PromiseModel.find({ ...f, ...(cur ? { _id: { $lt: cur.id } } : {}) }).sort({ _id: -1 }).limit(q.limit + 1).lean()) as Lean[];
  const items = rows.slice(0, q.limit);
  return { items: await withRefs(items), nextCursor: rows.length > q.limit ? encodeCursor({ id: items[items.length - 1]!._id.toHexString() }) : null };
}

/** Bootstrap for a fresh device: the branch's open promises and those made in the last 60 Dhaka days, paged by id (ADR-046). */
export async function syncSnapshot(user: AuthUser, cursor: string | null, limit: number) {
  const c = decodeCursor<{ id: string }>(cursor ?? undefined);
  const since = addDays(today(), -60);
  const rows = (await PromiseModel.find({ ...readScope(user), $or: [{ status: 'open' }, { createdDate: { $gte: since } }], ...(c ? { _id: { $gt: c.id } } : {}) })
    .sort({ _id: 1 })
    .limit(limit + 1)
    .lean()) as Lean[];
  const page = rows.slice(0, limit);
  return { items: await namedAll(page), nextCursor: rows.length > limit ? encodeCursor({ id: page[page.length - 1]!._id.toHexString() }) : null };
}

/** GET /promises/{id} (1.92.0): the list row shape, display refs included, so a link or the inbox can open it alone. */
export async function getDetail(user: AuthUser, id: string) {
  if (!isOid(id)) throw notFound('promise');
  const row = (await PromiseModel.findOne({ _id: id, ...readScope(user) }).lean()) as Lean | null;
  if (!row) throw notFound('promise');
  return (await withRefs([row]))[0]!;
}

export async function get(user: AuthUser, id: string) {
  if (!isOid(id)) throw notFound('promise');
  const p = (await PromiseModel.findOne({ _id: id, ...readScope(user) }).lean()) as Lean | null;
  if (!p) throw notFound('promise');
  return named(p);
}

/** Customer detail (1.45.0, FR-PRM-006): the customer's last 20 promises, newest first, so the chain can be drawn. */
export async function recentPromises(customerId: string) {
  const rows = (await PromiseModel.find({ customerId }).sort({ createdAt: -1, _id: -1 }).limit(20).lean()) as Lean[];
  return namedAll(rows);
}

/**
 * FR-PRM-006 daily: broken / partially kept promises closed `promises.followUpAlertDays` Dhaka days ago or more that
 * nobody followed up raise one inbox item each (never again for the same promise); a follow-up resolves it.
 */
export async function followUpAlert(): Promise<number> {
  const date = today();
  const rows = (await PromiseModel.find({ status: { $in: [...FOLLOW_UP_STATUSES] }, followUpId: null, closedAt: { $ne: null }, noFollowUpAlertedAt: null }).sort({ closedAt: 1 }).limit(5000).lean()) as Lean[];
  const days = new Map<string, number>();
  let n = 0;
  for (const p of rows) {
    if (!days.has(p.branchId)) days.set(p.branchId, (await getSetting<number>('promises.followUpAlertDays', p.branchId)) ?? 2);
    const closedDate = businessDate(p.closedAt as Date);
    if (!followUpOverdue(closedDate, date, days.get(p.branchId)!)) continue;
    const r = await PromiseModel.updateOne({ _id: p._id, noFollowUpAlertedAt: null, followUpId: null }, { $set: { noFollowUpAlertedAt: ctx().clock.now() } });
    if (r.modifiedCount !== 1) continue;
    const id = p._id.toHexString();
    await raiseInboxItem({
      key: noFollowUpKey(id),
      type: 'promise.no_follow_up',
      branchId: p.branchId,
      entity: 'promise',
      entityId: id,
      summary: { bn: `ভাঙা প্রতিশ্রুতির পরে নতুন প্রতিশ্রুতি নেওয়া হয়নি (${p.promisedDate})`, en: `No follow-up after a broken promise (${p.promisedDate})` },
      link: `/customers/${p.customerId as string}`,
    });
    await ctx().bus.emit('promise.follow_up_overdue', { promiseId: id, customerId: p.customerId, branchId: p.branchId, ownerId: p.ownerId, createdBy: p.createdBy ?? p.ownerId, status: p.status, closedDate, days: days.get(p.branchId)! });
    n++;
  }
  return n;
}

async function paidFor(p: Lean, until: string) {
  return erpPaidBetween(p.customerId, p.erpPlanId, p.createdDate, until);
}

async function closeWith(p: Lean, status: 'kept' | 'partially_kept' | 'broken', paid: number) {
  // Audit 2026-12-13 (item 2): `effectsPending` is set in the same write as the status, and cleared only after the
  // overlay, cycle and event are done. A run cut off in between (Vercel's time limit) leaves the marker, and the next
  // run finishes the job (closeEffects), so a broken promise never loses its inbox item and push.
  const r = await PromiseModel.updateOne({ _id: p._id, status: 'open' }, { $set: { status, paidTowardsPoisha: paid, closedAt: ctx().clock.now(), effectsPending: true } });
  if (r.modifiedCount !== 1) return;
  await closeEffects(p, status, paid);
}

/** What follows a promise's close: overlay, change feed, cycle, then the kept / broken event. Safe to run again. */
async function closeEffects(p: Lean, status: 'kept' | 'partially_kept' | 'broken', paid: number) {
  await syncOverlay(p.customerId);
  await touch(p);
  await recomputeCycle(p.customerId as string);
  // 2026-12-16: `createdBy` = who recorded it (may differ from the owner who follows it up), shown to the office.
  const base = { promiseId: p._id.toHexString(), customerId: p.customerId, branchId: p.branchId, ownerId: p.ownerId, createdBy: p.createdBy ?? p.ownerId, status, paidTowardsPoisha: paid };
  if (status === 'kept') await ctx().bus.emit('promise.kept', base);
  else {
    // 1.62.0 (FR-INB-004): who, how much, when and how often, so the attention item reads on its own.
    const [refs, breaks] = await Promise.all([getCustomerRefs([p.customerId]), breakCounts([p.customerId])]);
    const ref = refs.get(p.customerId);
    await ctx().bus.emit('promise.broken', { ...base, customerName: ref?.name ?? null, customerCode: ref?.code ?? null, promisedAmountPoisha: p.promisedAmountPoisha, promisedDate: p.promisedDate, breakCount: breaks.get(p.customerId) ?? 1 });
  }
  await PromiseModel.updateOne({ _id: p._id }, { $unset: { effectsPending: 1 } });
}

/** Closes whose follow-up was cut off: finish them first (oldest first). */
async function finishPendingCloses(deadline: number): Promise<void> {
  const rows = (await PromiseModel.find({ effectsPending: true }).sort({ closedAt: 1, _id: 1 }).limit(500).lean()) as Lean[];
  for (const p of rows) {
    if (performance.now() >= deadline) return;
    await closeEffects(p, p.status as 'kept' | 'partially_kept' | 'broken', (p.paidTowardsPoisha as number) ?? 0);
  }
}

/**
 * FR-PRM-003 nightly: judge promises whose date + grace has passed. Paid = ERP payments on the plan from the day
 * the promise was made to promised date + grace (field collections count once ERP has them — money truth is ERP).
 */
export async function evaluateDue(opts: JobRunOptions = {}): Promise<number> {
  const date = today();
  // Audit 2026-12-13 (item 2): runs several times a night within a time budget; each run takes the oldest still-open
  // promises (closed ones drop out of the query), so a cut-off run simply continues in the next one.
  const deadline = opts.budgetMs !== undefined ? performance.now() + opts.budgetMs - 5_000 : Infinity;
  await finishPendingCloses(deadline);
  let n = 0;
  for (const p of (await PromiseModel.find({ status: 'open', promisedDate: { $lt: date } }).sort({ promisedDate: 1, _id: 1 }).limit(5000).lean()) as Lean[]) {
    if (performance.now() >= deadline) break;
    const grace = (await getSetting<number>('promises.graceDays', p.branchId)) ?? 0;
    if (!isDue(p.promisedDate, grace, date)) continue;
    const paid = await paidFor(p, date);
    await closeWith(p, verdict(paid, p.promisedAmountPoisha), paid);
    n++;
  }
  return n;
}

/** ERP sync for a customer: a promise is kept as soon as enough has been paid; progress is stored meanwhile. */
export async function onPaymentsSynced(customerId: string) {
  for (const p of (await PromiseModel.find({ customerId, status: 'open' }).lean()) as Lean[]) {
    const paid = await paidFor(p, today());
    if (paid >= p.promisedAmountPoisha) await closeWith(p, 'kept', paid);
    else if (paid !== (p.paidTowardsPoisha ?? 0)) {
      await PromiseModel.updateOne({ _id: p._id }, { $set: { paidTowardsPoisha: paid } });
      await touch(p);
    }
  }
  // FR-PRM-007: a payment after a broken promise takes the customer off the broken list straight away.
  await recomputeCycle(customerId);
}

/** FR-PRM-002: 09:00 Dhaka — one `promise.due` event per promise per day (FCM backup of the local reminder). */
export async function remindToday(): Promise<number> {
  const date = today();
  // Audit 2026-12-13 (item 2): `remindPending` goes with `remindedFor` in one write and is cleared after the event, so a
  // run cut off in between sends the reminder in the next run instead of never.
  const pending = (await PromiseModel.find({ status: 'open', promisedDate: date, remindedFor: date, remindPending: true }).lean()) as Lean[];
  const rows = (await PromiseModel.find({ status: 'open', promisedDate: date, remindedFor: { $ne: date } }).lean()) as Lean[];
  for (const p of rows) {
    const r = await PromiseModel.updateOne({ _id: p._id, remindedFor: { $ne: date } }, { $set: { remindedFor: date, remindPending: true } });
    if (r.modifiedCount === 1) pending.push(p);
  }
  for (const p of pending) {
    await ctx().bus.emit('promise.due', { promiseId: p._id.toHexString(), customerId: p.customerId, branchId: p.branchId, ownerId: p.ownerId, promisedAmountPoisha: p.promisedAmountPoisha });
    await PromiseModel.updateOne({ _id: p._id }, { $unset: { remindPending: 1 } });
  }
  return pending.length;
}

/** FR-HO-003: open promises follow the customer to the new assignee. */
/**
 * Open promises of these customers are followed up by `ownerId` from now on (who is reminded, who gets the kept /
 * broken result). `createdBy` (who promised, the history and its credit) and closed promises are never touched.
 * Both phones and the branch hear of it: the old owner can still read branch promises (ADR-046), so a tombstone
 * would have made the promise vanish from a phone that may show it.
 */
async function moveOpenPromises(customerIds: string[], ownerOf: (customerId: string) => string | null): Promise<number> {
  if (!customerIds.length) return 0;
  const rows = (await PromiseModel.find({ customerId: { $in: customerIds }, status: 'open' }).lean()) as Lean[];
  let n = 0;
  for (const r of rows) {
    const to = ownerOf(r.customerId as string);
    if (!to || to === r.ownerId) continue;
    const u = await PromiseModel.updateOne({ _id: r._id, status: 'open', ownerId: r.ownerId }, { $set: { ownerId: to } });
    if (u.modifiedCount !== 1) continue;
    await recordChange({ entity: 'promise', entityId: r._id.toHexString(), userIds: [r.ownerId as string, to], branchId: r.branchId, fanoutBranchId: r.branchId, reason: 'owner_changed' });
    n++;
  }
  return n;
}

export async function onHandoverAccepted(p: { toUserId: string; fromUserId: string; customerIds: string[] }) {
  await moveOpenPromises(p.customerIds, () => p.toUserId);
}

/**
 * A temporary cover ended (FR-HO-006, owner decision 2026-12-12, option A): the open promises of the customers that
 * went back are followed up again by whoever holds each customer now. Before, they stayed with the cover staff.
 */
export async function onHandoverReverted(p: { customerIds?: string[] }) {
  const ids = p.customerIds ?? [];
  const refs = await getCustomerRefs(ids);
  return moveOpenPromises(ids, (c) => refs.get(c)?.assigneeId ?? null);
}

export async function openCount(customerIds: string[]) {
  return PromiseModel.countDocuments({ customerId: { $in: customerIds }, status: 'open' });
}

/** The open promise of each customer (the earliest date), with who made it: the home list says "promised by" (1.44.0). */
export async function openByCustomer(customerIds: string[]) {
  const rows = (await PromiseModel.find({ customerId: { $in: customerIds }, status: 'open' }).sort({ promisedDate: 1 }).lean()) as Lean[];
  const first = new Map<string, Lean>();
  for (const r of rows) if (!first.has(r.customerId)) first.set(r.customerId, r);
  const named = await namedAll([...first.values()]);
  return new Map(named.map((p) => [p.customerId as string, p]));
}

/**
 * 1.24.0 (FR-CUS-017): promises of the current Dhaka month per customer. `made` = created this month (a cancelled
 * one is not counted); `kept` / `broken` = promises whose promised date is in this month and that ended that way.
 * 1.44.0 (FR-CUS-021): `by` = who made this month's promises (same rows as `made`), newest first.
 */
export async function monthByCustomer(
  customerIds: string[],
): Promise<Map<string, { made: number; kept: number; broken: number; by: ActivityPerson[]; keptFull: number; partial: number }>> {
  const month = businessDate(ctx().clock.now()).slice(0, 7);
  const inMonth = { $gte: `${month}-01`, $lte: `${month}-31` };
  const rows = (await PromiseModel.find({ customerId: { $in: customerIds }, $or: [{ createdDate: inMonth }, { promisedDate: inMonth }] })
    .select('customerId status createdDate promisedDate createdBy ownerId createdAt')
    .lean()) as Lean[];
  const made = rows.filter((r) => String(r.createdDate).startsWith(month) && r.status !== 'cancelled');
  const users = await getUsers([...new Set(made.map((r) => (r.createdBy ?? r.ownerId) as string))]);
  const out = new Map<string, { made: number; kept: number; broken: number; by: ActivityPerson[]; keptFull: number; partial: number }>();
  for (const r of rows) {
    const x = out.get(r.customerId) ?? { made: 0, kept: 0, broken: 0, by: [], keptFull: 0, partial: 0 };
    if (String(r.createdDate).startsWith(month) && r.status !== 'cancelled') {
      x.made++;
      const who = (r.createdBy ?? r.ownerId) as string;
      const at = (r.createdAt as Date).toISOString();
      const cur = x.by.find((b) => b.userId === who);
      if (cur) {
        cur.count++;
        if (at > cur.lastAt) cur.lastAt = at;
      } else {
        const u = users.get(who);
        x.by.push({ userId: who, name: u ? u.name.en || u.name.bn : '', count: 1, lastAt: at });
      }
    }
    if (String(r.promisedDate).startsWith(month)) {
      if (r.status === 'kept' || r.status === 'partially_kept') x.kept++;
      else if (r.status === 'broken') x.broken++;
    }
    out.set(r.customerId, x);
  }
  // 1.54.0 (FR-PRM-007): `promiseCycle.month` shows fully and partly kept apart (same rows, same month).
  const byCustomer = new Map<string, Lean[]>();
  for (const r of rows) byCustomer.set(r.customerId, [...(byCustomer.get(r.customerId) ?? []), r]);
  for (const [id, x] of out) {
    const m = monthCounters((byCustomer.get(id) ?? []).map((r) => ({ status: r.status as string, createdDate: String(r.createdDate), promisedDate: String(r.promisedDate) })), month);
    x.keptFull = m.kept;
    x.partial = m.partial;
  }
  for (const x of out.values()) x.by.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  return out;
}

export async function timelineItems(customerId: string, before: Date | null, limit: number): Promise<TimelineItem[]> {
  const rows = (await PromiseModel.find({ customerId, ...(before ? { createdAt: { $lt: before } } : {}) }).sort({ createdAt: -1 }).limit(limit).lean()) as Lean[];
  return rows.map((p) => ({
    kind: 'promise',
    at: (p.createdAt as Date).toISOString(),
    summary: { en: `Promised ${formatBdt(p.promisedAmountPoisha)} by ${p.promisedDate} — ${p.status.replace(/_/g, ' ')}`, bn: `${p.promisedDate} তারিখে ${formatBdt(p.promisedAmountPoisha, 'bn')} দেওয়ার প্রতিশ্রুতি — ${p.status}` },
    refId: p._id.toHexString(),
    data: { status: p.status, promisedDate: p.promisedDate },
  }));
}

/** Dashboard counters: due on `date`, kept on `date`, broken the day before. */
export async function dayCounts(user: AuthUser, branchId: string | undefined, date: string) {
  const f = { ...scopeFilter(user), ...(branchId ? branchQuery(user, branchId) : {}) };
  const day = (d: string) => ({ $gte: new Date(`${d}T00:00:00+06:00`), $lte: new Date(`${d}T23:59:59.999+06:00`) });
  const prev = new Date(new Date(`${date}T12:00:00+06:00`).getTime() - 86_400_000).toISOString().slice(0, 10);
  const [dueToday, keptToday, brokenYesterday] = await Promise.all([
    PromiseModel.countDocuments({ ...f, promisedDate: date, status: { $in: ['open', 'kept', 'partially_kept', 'broken'] } }),
    PromiseModel.countDocuments({ ...f, status: 'kept', closedAt: day(date) }),
    PromiseModel.countDocuments({ ...f, status: 'broken', promisedDate: prev }),
  ]);
  return { dueToday, keptToday, brokenYesterday };
}

/**
 * Promises that fell due in the period, per owner (FR-PRM-004). `kept` counts fully kept promises only;
 * still-open ones are in `due` but not yet in `decided`, so the rate is not dragged down by today.
 */
export async function statsByOwner(user: AuthUser, branchId: string | undefined, from: string, to: string) {
  const rows = await PromiseModel.aggregate<{ _id: { o: string; s: string }; n: number }>([
    { $match: { ...scopeFilter(user), ...(branchId ? branchQuery(user, branchId) : {}), promisedDate: { $gte: from, $lte: to }, status: { $in: ['open', 'kept', 'partially_kept', 'broken'] } } },
    { $group: { _id: { o: '$ownerId', s: '$status' }, n: { $sum: 1 } } },
  ]);
  const out = new Map<string, { due: number; kept: number; decided: number }>();
  for (const r of rows) {
    const d = out.get(r._id.o) ?? { due: 0, kept: 0, decided: 0 };
    d.due += r.n;
    if (r._id.s === 'kept') d.kept += r.n;
    if (r._id.s !== 'open') d.decided += r.n;
    out.set(r._id.o, d);
  }
  return out;
}

export interface PromiseMatch {
  id: string;
  promisedDate: string;
  promisedAmountPoisha: number;
  status: 'open' | 'kept' | 'partially_kept' | 'broken';
  /** The collection was recorded on or before the promised date */
  onTime: boolean;
}

/**
 * FR-CASH-008: for each collection, the promise it was made against (same customer and invoice, open on that day,
 * grace of the collection's branch) and how that promise ended. `null` where no promise covered the collection.
 * Keys are the collection ids.
 */
export async function promisesBehind(
  collections: { id: string; customerId: string; erpPlanId: string | null; businessDate: string; branchId: string }[],
): Promise<Map<string, PromiseMatch | null>> {
  const out = new Map<string, PromiseMatch | null>();
  if (!collections.length) return out;
  const rows = (await PromiseModel.find({ customerId: { $in: [...new Set(collections.map((c) => c.customerId))] }, status: { $nin: ['cancelled', 'superseded'] } }).lean()) as Lean[];
  const promises = rows.map((p) => ({ id: p._id.toHexString() as string, customerId: p.customerId as string, erpPlanId: (p.erpPlanId ?? null) as string | null, createdDate: p.createdDate as string, promisedDate: p.promisedDate as string, status: p.status as string, promisedAmountPoisha: p.promisedAmountPoisha as number }));
  const grace = new Map<string, number>();
  for (const c of collections) {
    if (!grace.has(c.branchId)) grace.set(c.branchId, (await getSetting<number>('promises.graceDays', c.branchId)) ?? 0);
    const p = promiseFor(promises, c, grace.get(c.branchId)!);
    out.set(c.id, p ? { id: p.id, promisedDate: p.promisedDate, promisedAmountPoisha: p.promisedAmountPoisha, status: p.status as PromiseMatch['status'], onTime: c.businessDate <= p.promisedDate } : null);
  }
  return out;
}

/**
 * FR-DSH-002 dashboard figures in the caller's scope (field staff: promises they own, like `dayCounts`):
 * open promises due today / today..today+7 / today..today+15 (amount and count), and how the promises due in
 * [from, to] ended. `brokenWithoutFollowUp` = broken or partially kept with no `followUpId` (FR-PRM-006; a missing
 * field matches null). Aggregations only, so the follow-up field is read as stored; both use {branchId|ownerId,
 * promisedDate, status}.
 */
export async function dashboardStats(user: AuthUser, branchId: string | undefined, today: string, from: string, to: string) {
  const f = { ...scopeFilter(user), ...(branchId ? branchQuery(user, branchId) : {}) };
  const until = addDays(today, 15);
  const [open, ended] = await Promise.all([
    PromiseModel.aggregate<{ _id: string; s: number; n: number }>([
      { $match: { ...f, status: 'open', promisedDate: { $gte: today, $lte: until } } },
      { $group: { _id: '$promisedDate', s: { $sum: '$promisedAmountPoisha' }, n: { $sum: 1 } } },
    ]),
    PromiseModel.aggregate<{ _id: { s: string; noFollowUp: boolean }; n: number }>([
      { $match: { ...f, status: { $in: ['kept', 'partially_kept', 'broken'] }, promisedDate: { $gte: from, $lte: to } } },
      { $group: { _id: { s: '$status', noFollowUp: { $eq: [{ $ifNull: ['$followUpId', null] }, null] } }, n: { $sum: 1 } } },
    ]),
  ]);
  const upTo = (last: string) => {
    const rows = open.filter((r) => r._id <= last);
    return { amountPoisha: rows.reduce((t, r) => t + r.s, 0), count: rows.reduce((t, r) => t + r.n, 0) };
  };
  const ofStatus = (s: string) => ended.filter((r) => r._id.s === s).reduce((t, r) => t + r.n, 0);
  return {
    dueToday: upTo(today),
    next7Days: upTo(addDays(today, 7)),
    next15Days: upTo(until),
    kept: ofStatus('kept'),
    partiallyKept: ofStatus('partially_kept'),
    broken: ofStatus('broken'),
    brokenWithoutFollowUp: ended.filter((r) => r._id.s !== 'kept' && r._id.noFollowUp).reduce((t, r) => t + r.n, 0),
  };
}

export interface PromiseActivity {
  made: number;
  kept: number;
  broken: number;
  partiallyKept: number;
  /** Customers this person promised more than once in the period, most promises first. */
  repeat: { customerId: string; count: number; broken: number }[];
}

/**
 * 1.62.0 (FR-REP-012): per person, promises they made in [from, to] (by the day made) and how the promises they own
 * that fell due in [from, to] ended. Repeat = the same customer promised twice or more in the period.
 */
export async function activityBy(userIds: string[], from: string, to: string): Promise<Map<string, PromiseActivity>> {
  const ids = [...new Set(userIds)];
  const out = new Map<string, PromiseActivity>();
  if (!ids.length) return out;
  const get = (u: string) => out.get(u) ?? (out.set(u, { made: 0, kept: 0, broken: 0, partiallyKept: 0, repeat: [] }), out.get(u)!);
  const made = await PromiseModel.aggregate<{ _id: { u: string; c: string }; n: number; bad: number }>([
    { $match: { createdBy: { $in: ids }, createdDate: { $gte: from, $lte: to }, status: { $ne: 'cancelled' } } },
    { $group: { _id: { u: '$createdBy', c: '$customerId' }, n: { $sum: 1 }, bad: { $sum: { $cond: [{ $in: ['$status', [...BAD_ENDINGS]] }, 1, 0] } } } },
  ]);
  for (const r of made) {
    const a = get(r._id.u);
    a.made += r.n;
    if (r.n > 1) a.repeat.push({ customerId: r._id.c, count: r.n, broken: r.bad });
  }
  for (const a of out.values()) a.repeat.sort((x, y) => y.count - x.count || y.broken - x.broken || x.customerId.localeCompare(y.customerId));
  const ended = await PromiseModel.aggregate<{ _id: { u: string; s: string }; n: number }>([
    { $match: { ownerId: { $in: ids }, promisedDate: { $gte: from, $lte: to }, status: { $in: ['kept', 'partially_kept', 'broken'] } } },
    { $group: { _id: { u: '$ownerId', s: '$status' }, n: { $sum: 1 } } },
  ]);
  for (const r of ended) {
    const a = get(r._id.u);
    if (r._id.s === 'kept') a.kept += r.n;
    else if (r._id.s === 'broken') a.broken += r.n;
    else a.partiallyKept += r.n;
  }
  return out;
}

/**
 * 1.64.0 (FR-PRM-009): GET /customers/{id}/promise-history. Every promise of the customer (all statuses, all months),
 * newest made first, paged, with who made it and who owns it ("name · branch code") and its outcome: the field
 * collections and the ERP payments of its window (the day it was made to the day it closed, today while open; same
 * invoice rule as evaluation) with who collected them and the ERP employee on the payment. `months` = counters of every
 * month of the whole history. ERP payments come from the cached recent payments (`erpFetchedAt`), so a promise older
 * than those shows only its field collections. Display only, never a balance (CLAUDE.md §2.1).
 */
export async function history(user: AuthUser, customerId: string, q: { createdBy?: string | undefined; from?: string | undefined; to?: string | undefined; limit: number; cursor?: string | undefined }) {
  if (!(await inScope(user, customerId))) throw notFound('customer');
  const f = { ...readScope(user), customerId };
  // Filters narrow the page only; `months` always counts the whole history.
  const narrow: Record<string, unknown> = { ...(q.createdBy ? { createdBy: q.createdBy } : {}), ...(q.from || q.to ? { promisedDate: { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) } } : {}) };
  const cur = decodeCursor<{ id: string }>(q.cursor);
  const rows = (await PromiseModel.find({ ...f, ...narrow, ...(cur ? { _id: { $lt: cur.id } } : {}) }).sort({ _id: -1 }).limit(q.limit + 1).lean()) as Lean[];
  const page = rows.slice(0, q.limit);
  const all = (await PromiseModel.find(f).select({ status: 1, createdDate: 1, promisedDate: 1 }).lean()) as Lean[];
  const [items, erp, collections] = await Promise.all([withRefs(page), countedErpPayments(customerId), collectionsOfCustomer(customerId)]);
  const date = today();

  // Who collected each field collection, and the FOS user behind each ERP employee on a payment.
  const employeeIds = [...new Set(erp.payments.map((p) => p.referrerEmployeeId).filter((x): x is string => !!x))];
  const byEmployee = new Map<string, { id: string; code: string }>();
  for (const e of employeeIds) {
    const u = (await findByErpEmployeeId(e))[0];
    if (u) byEmployee.set(e, { id: u.id, code: u.employeeCode });
  }
  const refOf = await personRefs([...collections.map((c) => c.collectorId), ...[...byEmployee.values()].map((u) => u.id)]);
  const collectionOfPayment = (p: (typeof erp.payments)[number]) =>
    collections.find((c) => (p.erpPaymentId && c.erpPaymentId === p.erpPaymentId) || (p.idempotencyKey && c.keys.includes(p.idempotencyKey))) ?? null;

  const collectionRows = collections.map((c) => ({ ...c, date: c.businessDate }));
  const out = items.map((item, i) => {
    const raw = page[i]!;
    const h = { erpPlanId: (raw.erpPlanId as string | null | undefined) ?? null, status: raw.status as string, createdDate: raw.createdDate as string, promisedDate: raw.promisedDate as string, closedDate: raw.closedAt ? businessDate(raw.closedAt as Date) : null };
    const own = belongsTo(h, collectionRows, date);
    const pays = belongsTo(h, erp.payments, date);
    return {
      ...item,
      outcome: {
        collections: own.map((c) => ({
          id: c.id,
          amountPoisha: c.amountPoisha,
          at: c.recordedAt,
          date: c.businessDate,
          status: c.status,
          inErp: c.inErp,
          collector: refOf(c.collectorId),
        })),
        erpPayments: pays.map((p) => {
          const col = collectionOfPayment(p);
          const fos = p.referrerEmployeeId ? byEmployee.get(p.referrerEmployeeId) : undefined;
          return {
            id: p.erpPaymentId,
            amountPoisha: p.amountPoisha,
            date: p.date,
            receiptNo: p.receiptNo,
            source: p.source,
            fieldCollectionId: col?.id ?? null,
            collector: col ? refOf(col.collectorId) : null,
            // ASSUMPTION E-42: the ERP field API names the payment's referrer employee, not the ERP user who entered it.
            registeredBy:
              p.referrerEmployeeId || p.referrerName
                ? { name: p.referrerName ?? (fos ? refOf(fos.id).name : ''), employeeCode: fos?.code ?? null, erpEmployeeId: p.referrerEmployeeId, userId: fos?.id ?? null, branchCode: fos ? refOf(fos.id).branchCode : null }
                : null,
          };
        }),
      },
    };
  });
  return {
    items: out,
    nextCursor: rows.length > q.limit ? encodeCursor({ id: page[page.length - 1]!._id.toHexString() }) : null,
    months: monthsOf(all.map((r) => ({ status: r.status as string, createdDate: r.createdDate as string, promisedDate: r.promisedDate as string }))),
    erpFetchedAt: erp.erpFetchedAt ? erp.erpFetchedAt.toISOString() : null,
  };
}
