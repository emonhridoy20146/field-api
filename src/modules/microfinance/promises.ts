import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { payloadHash } from '../../core/idempotency/index.js';
import { businessDate, diffDays } from '../../core/time/index.js';
import { recordAudit } from './audit.js';
import { raise, resolveByKey } from './inbox.js';
import type { MfActor } from './auth.js';
import type { MfDoc } from './db.js';
import { refreshCustomer } from './customer-cache.js';
import { recordMfChange, fanoutUpsert } from './feed.js';
import { MfBranch, MfCollection, MfCustomer, MfLoan, MfPromise, MfUser } from './models.js';
import { samityAllows, samityLimit } from './samity-scope.js';
import { hasAllBranches } from './rbac.js';
import { settingValue } from './settings.js';

/** FR-MF-120..124: promise to pay, one open per loan, follow-ups, nightly evaluation. */
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const nm = (n?: { bn?: string | null; en?: string | null } | null) => ({ bn: n?.bn ?? '', ...(n?.en ? { en: n.en } : {}) });
const inScope = (a: MfActor, branchId: string, samityId?: string | null) => (hasAllBranches(a.role) || a.branchIds.includes(branchId)) && samityAllows(a, samityId);
const addDays = (date: string, n: number) => new Date(new Date(`${date}T00:00:00Z`).getTime() + n * 86400_000).toISOString().slice(0, 10);

export interface PromiseIn {
  clientId: string;
  customerId: string;
  loanId?: string;
  promisedDate: string;
  promisedAmountPoisha: number;
  note?: string;
  followUpOf?: string;
  geo?: { lat: number; lng: number; accuracyM: number; mock: boolean; at: string; provider?: string };
}


export const PROMISE_STATUSES = ['open', 'kept', 'partially_kept', 'broken', 'resolved', 'cancelled', 'superseded'] as const;
/** A promise that ended badly can be followed up (FR-MF-124); the office may also resolve it (FR-MF-126). */
export const FOLLOW_UP_STATUSES = ['broken', 'partially_kept'] as const;
const JUDGED = ['kept', 'partially_kept', 'broken'] as const;
/** Why a promise was cancelled (FR-MF-127); `reason` stays free text. */
export const CANCEL_REASON_CODES = ['customer_asked', 'wrong_amount', 'wrong_date', 'member_unreachable', 'entered_by_mistake', 'other'] as const;
/** Why the office resolved a promise (FR-MF-126). */
export const RESOLVE_REASON_CODES = ['paid_outside_app', 'rescheduled', 'member_unreachable', 'waived', 'other'] as const;

const today = () => businessDate(ctx().clock.now());
const iso = (d?: Date | null) => (d ? new Date(d).toISOString() : undefined);
const personRef = (u?: MfDoc | null, id?: string) => ({ id: id ?? (u ? String(u._id) : ''), name: nm(u?.name), employeeCode: u?.employeeCode ?? '' });

/** Days the money is late: from the promised date to the day it was kept / resolved, or to today while it is still unpaid. */
export function daysLateOf(p: { status: string; promisedDate: string; closedAt?: Date | null }, todayDate: string): number {
  if (p.status === 'cancelled' || p.status === 'superseded') return 0;
  const end = ['open', 'broken', 'partially_kept'].includes(p.status) || !p.closedAt ? todayDate : businessDate(p.closedAt);
  return Math.max(0, diffDays(p.promisedDate, end));
}

/** The promises with the names an office list needs (member, staff, branch), looked up in three queries for the whole page. */
export async function promiseDtos(rows: MfDoc[]) {
  const userIds = [...new Set(rows.flatMap((p) => [p.userId, p.resolvedBy, p.cancelledBy]).filter((x): x is string => !!x && x !== 'system'))];
  const custIds = [...new Set(rows.map((p) => p.customerId as string))];
  const branchIds = [...new Set(rows.map((p) => p.branchId as string))];
  const [users, custs, branches] = await Promise.all([
    MfUser().find({ _id: { $in: userIds } }, { name: 1, employeeCode: 1 }).lean(),
    MfCustomer().find({ _id: { $in: custIds } }, { name: 1, code: 1 }).lean(),
    MfBranch().find({ _id: { $in: branchIds } }, { name: 1, code: 1 }).lean(),
  ]);
  const U = new Map(users.map((u) => [String(u._id), u]));
  const C = new Map(custs.map((c) => [String(c._id), c]));
  const B = new Map(branches.map((b) => [String(b._id), b]));
  const t = today();
  return rows.map((p) => {
    const closedAt: Date | undefined = p.closedAt ?? p.evaluatedAt ?? undefined;
    const paid: number = p.paidTowardPoisha ?? 0;
    const c = C.get(p.customerId as string);
    const b = B.get(p.branchId as string);
    return {
      id: String(p._id), clientId: p.clientId, customerId: p.customerId, loanId: p.loanId, branchId: p.branchId, promisedDate: p.promisedDate, promisedAmountPoisha: p.promisedAmountPoisha,
      status: p.status, paidTowardPoisha: paid, attempt: p.attempt ?? 1, ...(p.note ? { note: p.note } : {}), ...(p.followUpOf ? { followUpOf: p.followUpOf } : {}),
      createdBy: personRef(U.get(p.userId), p.userId),
      customer: { id: p.customerId as string, name: nm(c?.name), code: (c?.code as string | undefined) ?? '' },
      branch: { id: p.branchId as string, code: (b?.code as string | undefined) ?? '', name: nm(b?.name) },
      createdAt: iso(p.createdAt),
      chainRootId: p.chainRootId ?? String(p._id),
      followUpId: p.followUpId ?? null,
      closedAt: iso(closedAt) ?? null,
      daysLate: daysLateOf({ status: p.status, promisedDate: p.promisedDate, closedAt }, t),
      shortfallPoisha: ['open', 'partially_kept', 'broken'].includes(p.status) ? Math.max(0, (p.promisedAmountPoisha ?? 0) - paid) : 0,
      ...(p.cancelReason ? { cancelReason: p.cancelReason } : {}),
      ...(p.reasonCode ? { reasonCode: p.reasonCode } : {}),
      ...(p.cancelledBy ? { cancelledBy: personRef(U.get(p.cancelledBy), p.cancelledBy) } : {}),
      ...(p.resolveNote ? { resolveNote: p.resolveNote } : {}),
      ...(p.resolvedBy ? { resolvedBy: personRef(U.get(p.resolvedBy), p.resolvedBy), resolvedAt: iso(p.resolvedAt) ?? null, resolvedFrom: p.resolvedFrom ?? null } : {}),
    };
  });
}
export async function promiseDto(p: MfDoc) {
  return (await promiseDtos([p]))[0]!;
}

async function changed(p: MfDoc) {
  await recordMfChange({ entity: 'promise', entityId: String(p._id), op: 'upsert', branchId: p.branchId, fanoutBranchId: undefined, userIds: [p.userId] });
  await fanoutUpsert('promise', String(p._id), p.branchId);
  await refreshCustomer(p.customerId);
}

/** The parent shows its newest follow-up that is not cancelled (`followUpId`); the "no follow-up" filter reads it. */
async function refreshFollowUpId(parentId?: string | null) {
  if (!parentId) return;
  const parent = await MfPromise().findById(parentId);
  if (!parent) return;
  const kids = await MfPromise().find({ followUpOf: parentId, status: { $ne: 'cancelled' } }, { _id: 1, createdAt: 1 }).sort({ createdAt: -1, _id: -1 }).limit(1).lean();
  const next = kids[0] ? String(kids[0]._id) : null;
  if ((parent.followUpId ?? null) === next) return;
  parent.followUpId = next;
  await parent.save();
  await changed(parent);
}

export async function createPromise(actor: MfActor, b: PromiseIn): Promise<{ promise: MfDoc; replayed: boolean }> {
  const hash = payloadHash(b as unknown as Record<string, unknown>);
  const existing = await MfPromise().findOne({ clientId: b.clientId });
  if (existing) {
    if (existing.payloadHash !== hash || existing.userId !== actor.id) throw new AppError('IDEMPOTENCY_MISMATCH');
    return { promise: existing, replayed: true };
  }
  const cust = await MfCustomer().findById(b.customerId);
  if (!cust || !inScope(actor, cust.branchId, cust.samityId)) throw new AppError('NOT_FOUND');
  const loan = b.loanId ? await MfLoan().findOne({ _id: b.loanId, customerId: b.customerId }) : null;
  if (!loan) throw bad('loanId', 'a loan of this customer is required');
  if (loan.status !== 'active') throw new AppError('LOAN_NOT_ACTIVE');
  if (!Number.isInteger(b.promisedAmountPoisha) || b.promisedAmountPoisha <= 0) throw bad('promisedAmountPoisha', 'must be a positive amount in poisha');
  const now = ctx().clock.now();
  const todayDate = businessDate(now);
  const maxAhead = (await settingValue<number>('mf.promises.maxDaysAhead', cust.branchId)) ?? 60;
  if (b.promisedDate < todayDate || b.promisedDate > addDays(todayDate, maxAhead)) throw bad('promisedDate', `from today to ${maxAhead} days ahead`);
  let attempt = 1;
  let followUpId: string | undefined;
  let chainRootId: string | undefined;
  if (b.followUpOf) {
    const prev = (await MfPromise().findOne({ clientId: b.followUpOf })) ?? (/^[0-9a-f]{24}$/i.test(b.followUpOf) ? await MfPromise().findById(b.followUpOf) : null);
    if (!prev || prev.customerId !== b.customerId) throw bad('followUpOf', 'not a promise of this customer');
    // only a promise that ended badly can be followed up (FR-MF-124)
    if (!(FOLLOW_UP_STATUSES as readonly string[]).includes(prev.status)) throw new AppError('BUSINESS_RULE', { reason: 'PROMISE_FOLLOW_UP_INVALID', status: prev.status });
    attempt = (prev.attempt ?? 1) + 1;
    followUpId = String(prev._id); // stored as the server id whichever id the phone knew
    chainRootId = prev.chainRootId ?? String(prev._id);
  }
  // one open promise per loan: a new one supersedes it, the history stays
  for (const old of await MfPromise().find({ loanId: String(loan._id), status: 'open' })) {
    old.status = 'superseded';
    old.closedAt = now;
    old.closeReason = 'superseded by a newer promise';
    await old.save();
    await recordMfChange({ entity: 'promise', entityId: String(old._id), op: 'upsert', branchId: old.branchId, fanoutBranchId: undefined, userIds: [old.userId] });
  }
  const doc = await MfPromise().create({
    clientId: b.clientId, payloadHash: hash, customerId: b.customerId, loanId: String(loan._id), branchId: cust.branchId, samityId: cust.samityId ?? null, userId: actor.id, promisedDate: b.promisedDate,
    promisedAmountPoisha: b.promisedAmountPoisha, note: b.note, followUpOf: followUpId, chainRootId, attempt, createdAt: now, geo: b.geo ? { ...b.geo, at: new Date(b.geo.at) } : undefined,
  });
  if (!doc.chainRootId) { doc.chainRootId = String(doc._id); await doc.save(); }
  await recordAudit({ actorId: actor.id, action: 'mf.promise.created', entity: 'promise', entityId: String(doc._id), after: { loanId: doc.loanId, promisedDate: b.promisedDate, promisedAmountPoisha: b.promisedAmountPoisha, attempt } });
  await changed(doc);
  await refreshFollowUpId(followUpId);
  // money may already be on the loan since this morning's visit: count it now
  await onCollectionChanged(String(loan._id));
  return { promise: (await MfPromise().findById(doc._id)) ?? doc, replayed: false };
}

/** A staff member sees and changes only their own promises; managers those of their branches. */
async function scoped(actor: MfActor, id: string, own: boolean): Promise<MfDoc> {
  const p = /^[0-9a-f]{24}$/i.test(id) ? await MfPromise().findById(id) : id ? await MfPromise().findOne({ clientId: id }) : null; // a phone may know it by its clientId
  if (!p || !inScope(actor, p.branchId, p.samityId)) throw new AppError('NOT_FOUND');
  if (own && actor.role === 'mf_field_staff' && p.userId !== actor.id) throw new AppError('NOT_FOUND');
  return p;
}

export async function cancelPromise(actor: MfActor, id: string, reason?: string, reasonCode?: string) {
  const p = await scoped(actor, id, true);
  if (p.status !== 'open') throw new AppError('BUSINESS_RULE', { reason: 'NOT_OPEN' });
  p.status = 'cancelled';
  p.cancelReason = reason;
  if (reasonCode) p.reasonCode = reasonCode;
  p.cancelledBy = actor.id;
  p.closedAt = ctx().clock.now();
  await p.save();
  await recordAudit({ actorId: actor.id, action: 'mf.promise.cancelled', entity: 'promise', entityId: id, meta: { reason, reasonCode } });
  await changed(p);
  await refreshFollowUpId(p.followUpOf);
  return promiseDto(p);
}

/** FR-MF-126: the office closes a promise by hand (e.g. the member paid outside the app); a note is required. */
export async function resolvePromise(actor: MfActor, id: string, b: { note: string; reasonCode?: string }) {
  if ((b.note ?? '').trim().length < 5) throw bad('note', 'at least 5 characters');
  const p = await scoped(actor, id, false);
  if (!['open', 'broken', 'partially_kept'].includes(p.status)) throw new AppError('BUSINESS_RULE', { reason: 'NOT_RESOLVABLE', status: p.status });
  const from = p.status as string;
  p.resolvedFrom = from;
  p.status = 'resolved';
  p.resolveNote = b.note.trim();
  if (b.reasonCode) p.reasonCode = b.reasonCode;
  p.resolvedBy = actor.id;
  const now = ctx().clock.now();
  p.resolvedAt = now;
  p.closedAt = now;
  await p.save();
  await recordAudit({ actorId: actor.id, action: 'mf.promise.resolved', entity: 'promise', entityId: id, before: { status: from }, meta: { note: b.note.trim(), reasonCode: b.reasonCode } });
  await resolveByKey(`promise:${id}`);
  await resolveByKey(`promise-nfu:${id}`);
  await changed(p);
  return promiseDto(p);
}

type Q = Record<string, string | undefined>;
const rx = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

/** The visible promises (scope, branch, staff, member, dates, search) without the status, so counts and lists share one definition. */
async function baseFilter(actor: MfActor, q: Q): Promise<Record<string, unknown>> {
  const f: Record<string, unknown> = {};
  if (actor.role === 'mf_field_staff') f.userId = actor.id;
  else if (!hasAllBranches(actor.role)) Object.assign(f, { branchId: { $in: actor.branchIds } }, samityLimit(actor));
  if (q.branchId) f.branchId = hasAllBranches(actor.role) || actor.branchIds.includes(q.branchId) ? q.branchId : { $in: [] };
  if (q.userId && actor.role !== 'mf_field_staff') f.userId = q.userId;
  if (q.customerId) f.customerId = q.customerId;
  if (q.from || q.to) f.promisedDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  if (q.q && q.q.trim()) {
    const hits = await MfCustomer().find({ searchText: rx(q.q.trim().toLowerCase()) }, { _id: 1 }).limit(300).lean();
    f.customerId = { $in: hits.map((h) => String(h._id)).filter((x) => !q.customerId || x === q.customerId) };
  }
  return f;
}

export async function listPromises(actor: MfActor, q: Q, limit: number) {
  await evaluatePromises(await baseFilter(actor, {}));
  const f = await baseFilter(actor, q);
  if (q.status) f.status = q.status.includes(',') ? { $in: q.status.split(',') } : q.status;
  if (q.withoutFollowUp === 'true' || q.noFollowUp === 'true') {
    // badly ended promises nobody followed up on (FR-MF-123)
    const asked = q.status ? q.status.split(',') : [];
    f.status = { $in: asked.length ? FOLLOW_UP_STATUSES.filter((x) => asked.includes(x)) : [...FOLLOW_UP_STATUSES] };
    f.followUpId = null;
  }
  const rows = await MfPromise().find({ ...f, ...(q.cursor ? { _id: { $lt: q.cursor } } : {}) }).sort({ _id: -1 }).limit(limit + 1).lean();
  const page = rows.slice(0, limit);
  return { items: await promiseDtos(page), nextCursor: rows.length > limit ? String(page[page.length - 1]!._id) : null };
}

/** One promise with its chain (root first), so the admin drawer shows original → follow-ups. */
export async function getPromise(actor: MfActor, id: string) {
  await evaluatePromises(await baseFilter(actor, {}));
  const p = await scoped(actor, id, false);
  const chain = await MfPromise().find({ customerId: p.customerId, chainRootId: p.chainRootId ?? String(p._id) }).sort({ attempt: 1, createdAt: 1, _id: 1 }).lean();
  const dtos = await promiseDtos(chain.some((c) => String(c._id) === String(p._id)) ? chain : [...chain, p]);
  return { ...dtos.find((d) => d.id === String(p._id))!, chain: dtos };
}

/** Counts per status for the filter chips and the KPI strip (FR-MF-125). Open-today and due-this-week ignore the date range. */
export async function promisesSummary(actor: MfActor, q: Q) {
  await evaluatePromises(await baseFilter(actor, {}));
  const f = await baseFilter(actor, q);
  const g = await MfPromise().aggregate([{ $match: f }, { $group: { _id: '$status', n: { $sum: 1 }, promised: { $sum: '$promisedAmountPoisha' }, paid: { $sum: '$paidTowardPoisha' } } }]);
  const counts: Record<string, number> = Object.fromEntries(PROMISE_STATUSES.map((s) => [s, 0]));
  let promised = 0;
  let collected = 0;
  for (const r of g) {
    counts[r._id as string] = r.n as number;
    if ((JUDGED as readonly string[]).includes(r._id as string)) { promised += r.promised as number; collected += r.paid as number; }
  }
  const t = today();
  const wide = await baseFilter(actor, { ...q, from: undefined, to: undefined });
  const [openToday, dueThisWeek, noFollowUp] = await Promise.all([
    MfPromise().countDocuments({ ...wide, status: 'open', promisedDate: t }),
    MfPromise().countDocuments({ ...wide, status: 'open', promisedDate: { $gte: t, $lte: addDays(t, 6) } }),
    MfPromise().countDocuments({ ...f, status: { $in: [...FOLLOW_UP_STATUSES] }, followUpId: null }),
  ]);
  const judged = counts.kept! + counts.partially_kept! + counts.broken!;
  return {
    counts, total: Object.values(counts).reduce((a, b) => a + b, 0), openToday, dueThisWeek, noFollowUp,
    keptRatePct: judged ? Math.round((counts.kept! / judged) * 1000) / 10 : null,
    judgedPromisedPoisha: promised, judgedCollectedPoisha: collected,
  };
}

const deadlineOf = async (p: MfDoc) => addDays(p.promisedDate, (await settingValue<number>('mf.promises.graceDays', p.branchId)) ?? 0);

async function paidFor(p: MfDoc, deadline: string): Promise<number> {
  const sum = await MfCollection().aggregate([
    { $match: { loanId: p.loanId, counted: true, recordedAt: { $gte: p.createdAt }, businessDate: { $lte: deadline } } },
    { $group: { _id: null, total: { $sum: '$amountPoisha' } } },
  ]);
  return (sum[0]?.total as number | undefined) ?? 0;
}

/**
 * Re-judge one promise from the counted collections: enough money → kept (at once, not at the deadline); the date
 * (+ grace) passed → partially kept or broken; otherwise still open with its progress. A manual resolve / cancel is final.
 * Returns the new status when it changed.
 */
async function rejudge(p: MfDoc, system: boolean): Promise<string | null> {
  if (!['open', 'kept', 'partially_kept', 'broken'].includes(p.status)) return null;
  const deadline = await deadlineOf(p);
  const t = today();
  const paid = await paidFor(p, deadline);
  const next = paid >= p.promisedAmountPoisha ? 'kept' : deadline < t ? (paid > 0 ? 'partially_kept' : 'broken') : 'open';
  if (next === p.status && paid === (p.paidTowardPoisha ?? 0)) return null;
  const was = p.status as string;
  p.paidTowardPoisha = paid;
  if (next !== was) {
    p.status = next;
    p.evaluatedAt = ctx().clock.now();
    p.closedAt = next === 'open' ? null : (was === 'open' || !p.closedAt ? ctx().clock.now() : p.closedAt);
  }
  await p.save();
  if (next !== was) {
    await recordAudit({ actorId: system ? 'system' : null, action: next === 'broken' ? 'mf.promise.broken' : 'mf.promise.kept', entity: 'promise', entityId: String(p._id), after: { status: next, paidTowardPoisha: paid } });
    if (next === 'broken') await raise({ type: 'mf.promise.broken', severity: 'warning', title: 'Broken promise', link: '/mf/promises?status=broken', branchId: p.branchId, samityId: p.samityId ?? null, dedupeKey: `promise:${String(p._id)}` });
    else if (was === 'broken') { await resolveByKey(`promise:${String(p._id)}`); await resolveByKey(`promise-nfu:${String(p._id)}`); }
  }
  await changed(p);
  return next !== was ? next : null;
}

/** A counted collection arrived, was voided or resolved: promises on that loan are judged again. */
export async function onCollectionChanged(loanId?: string | null): Promise<void> {
  if (!loanId) return;
  for (const p of await MfPromise().find({ loanId, status: { $in: ['open', 'kept', 'partially_kept', 'broken'] } })) await rejudge(p, false);
}

/** FR-MF-122, nightly 00:30 Dhaka (and on every office read): open promises whose date (+ grace) has passed are kept, partially kept or broken. */
export async function evaluatePromises(scope: Record<string, unknown> = {}): Promise<{ kept: number; partial: number; broken: number }> {
  const out = { kept: 0, partial: 0, broken: 0 };
  for (const p of await MfPromise().find({ ...scope, status: 'open', promisedDate: { $lt: today() } }).limit(5000)) {
    const r = await rejudge(p, true);
    if (r === 'kept') out.kept += 1;
    else if (r === 'broken') out.broken += 1;
    else if (r === 'partially_kept') out.partial += 1;
  }
  return out;
}

/** FR-MF-128: a badly ended promise nobody followed up within `mf.promises.followUpAlertDays` days is an office attention item. */
export async function followUpAlerts(): Promise<number> {
  const t = today();
  let n = 0;
  for (const p of await MfPromise().find({ status: { $in: [...FOLLOW_UP_STATUSES] }, followUpId: null, noFollowUpAlertedAt: null }).limit(5000)) {
    const days = (await settingValue<number>('mf.promises.followUpAlertDays', p.branchId)) ?? 2;
    const closed = businessDate(p.closedAt ?? p.evaluatedAt ?? p.createdAt);
    if (diffDays(closed, t) < Math.max(0, days)) continue;
    await raise({ type: 'mf.promise.no_follow_up', severity: 'warning', title: 'Broken promise without a follow-up', link: '/mf/promises?noFollowUp=true', branchId: p.branchId, samityId: p.samityId ?? null, dedupeKey: `promise-nfu:${String(p._id)}` });
    p.noFollowUpAlertedAt = ctx().clock.now();
    await p.save();
    n += 1;
  }
  return n;
}

/** Migration 20261205: chain root and newest follow-up of promises made before the lifecycle fields existed. */
export async function backfillChains(): Promise<number> {
  let n = 0;
  for (const p of await MfPromise().find({ $or: [{ chainRootId: { $exists: false } }, { chainRootId: null }] })) {
    let root = p;
    for (let i = 0; i < 50 && root.followUpOf; i++) {
      const up = await MfPromise().findById(root.followUpOf);
      if (!up) break;
      root = up;
    }
    p.chainRootId = String(root._id);
    await p.save();
    n += 1;
  }
  for (const p of await MfPromise().find({ followUpOf: { $exists: true, $ne: null } }, { followUpOf: 1 }).lean()) await refreshFollowUpId(p.followUpOf as string);
  return n;
}
