import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { payloadHash } from '../../core/idempotency/index.js';
import { businessDate } from '../../core/time/index.js';
import { recordAudit } from './audit.js';
import { raise } from './inbox.js';
import type { MfActor } from './auth.js';
import type { MfDoc } from './db.js';
import { refreshCustomer } from './customer-cache.js';
import { recordMfChange, fanoutUpsert } from './feed.js';
import { MfCollection, MfCustomer, MfLoan, MfPromise, MfUser } from './models.js';
import { hasAllBranches } from './rbac.js';
import { settingValue } from './settings.js';

/** FR-MF-120..124: promise to pay, one open per loan, follow-ups, nightly evaluation. */
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const nm = (n?: { bn?: string | null; en?: string | null } | null) => ({ bn: n?.bn ?? '', ...(n?.en ? { en: n.en } : {}) });
const inScope = (a: MfActor, branchId: string) => hasAllBranches(a.role) || a.branchIds.includes(branchId);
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

export async function promiseDto(p: MfDoc) {
  const u = await MfUser().findById(p.userId).lean();
  return {
    id: String(p._id), clientId: p.clientId, customerId: p.customerId, loanId: p.loanId, promisedDate: p.promisedDate, promisedAmountPoisha: p.promisedAmountPoisha,
    status: p.status, paidTowardPoisha: p.paidTowardPoisha ?? 0, attempt: p.attempt ?? 1, ...(p.note ? { note: p.note } : {}), ...(p.followUpOf ? { followUpOf: p.followUpOf } : {}),
    createdBy: { id: p.userId, name: nm(u?.name), employeeCode: u?.employeeCode ?? '' },
  };
}

async function changed(p: MfDoc) {
  await recordMfChange({ entity: 'promise', entityId: String(p._id), op: 'upsert', branchId: p.branchId, fanoutBranchId: undefined, userIds: [p.userId] });
  await fanoutUpsert('promise', String(p._id), p.branchId);
  await refreshCustomer(p.customerId);
}

export async function createPromise(actor: MfActor, b: PromiseIn): Promise<{ promise: MfDoc; replayed: boolean }> {
  const hash = payloadHash(b as unknown as Record<string, unknown>);
  const existing = await MfPromise().findOne({ clientId: b.clientId });
  if (existing) {
    if (existing.payloadHash !== hash || existing.userId !== actor.id) throw new AppError('IDEMPOTENCY_MISMATCH');
    return { promise: existing, replayed: true };
  }
  const cust = await MfCustomer().findById(b.customerId);
  if (!cust || !inScope(actor, cust.branchId)) throw new AppError('NOT_FOUND');
  const loan = b.loanId ? await MfLoan().findOne({ _id: b.loanId, customerId: b.customerId }) : null;
  if (!loan) throw bad('loanId', 'a loan of this customer is required');
  if (loan.status !== 'active') throw new AppError('LOAN_NOT_ACTIVE');
  if (!Number.isInteger(b.promisedAmountPoisha) || b.promisedAmountPoisha <= 0) throw bad('promisedAmountPoisha', 'must be a positive amount in poisha');
  const now = ctx().clock.now();
  const today = businessDate(now);
  const maxAhead = (await settingValue<number>('mf.promises.maxDaysAhead', cust.branchId)) ?? 60;
  if (b.promisedDate < today || b.promisedDate > addDays(today, maxAhead)) throw bad('promisedDate', `from today to ${maxAhead} days ahead`);
  let attempt = 1;
  let followUpId: string | undefined;
  if (b.followUpOf) {
    const prev = (await MfPromise().findOne({ clientId: b.followUpOf })) ?? (/^[0-9a-f]{24}$/i.test(b.followUpOf) ? await MfPromise().findById(b.followUpOf) : null);
    if (!prev || prev.customerId !== b.customerId) throw bad('followUpOf', 'not a promise of this customer');
    attempt = (prev.attempt ?? 1) + 1;
    followUpId = String(prev._id); // stored as the server id whichever id the phone knew
  }
  // one open promise per loan: a new one supersedes it, the history stays
  for (const old of await MfPromise().find({ loanId: String(loan._id), status: 'open' })) {
    old.status = 'superseded';
    await old.save();
    await recordMfChange({ entity: 'promise', entityId: String(old._id), op: 'upsert', branchId: old.branchId, fanoutBranchId: undefined, userIds: [old.userId] });
  }
  const doc = await MfPromise().create({
    clientId: b.clientId, payloadHash: hash, customerId: b.customerId, loanId: String(loan._id), branchId: cust.branchId, userId: actor.id, promisedDate: b.promisedDate,
    promisedAmountPoisha: b.promisedAmountPoisha, note: b.note, followUpOf: followUpId, attempt, createdAt: now, geo: b.geo ? { ...b.geo, at: new Date(b.geo.at) } : undefined,
  });
  await recordAudit({ actorId: actor.id, action: 'mf.promise.created', entity: 'promise', entityId: String(doc._id), after: { loanId: doc.loanId, promisedDate: b.promisedDate, promisedAmountPoisha: b.promisedAmountPoisha, attempt } });
  await changed(doc);
  return { promise: doc, replayed: false };
}

export async function cancelPromise(actor: MfActor, id: string, reason?: string) {
  const p = await MfPromise().findById(id);
  if (!p || !inScope(actor, p.branchId)) throw new AppError('NOT_FOUND');
  if (p.status !== 'open') throw new AppError('BUSINESS_RULE', { reason: 'NOT_OPEN' });
  p.status = 'cancelled';
  p.cancelReason = reason;
  await p.save();
  await recordAudit({ actorId: actor.id, action: 'mf.promise.cancelled', entity: 'promise', entityId: id, meta: { reason } });
  await changed(p);
  return promiseDto(p);
}

export async function listPromises(actor: MfActor, q: Record<string, string | undefined>, limit: number) {
  const f: Record<string, unknown> = {};
  if (actor.role === 'mf_field_staff') f.userId = actor.id;
  else if (!hasAllBranches(actor.role)) f.branchId = { $in: actor.branchIds };
  if (q.branchId) f.branchId = q.branchId;
  if (q.userId && actor.role !== 'mf_field_staff') f.userId = q.userId;
  for (const k of ['status', 'customerId'] as const) if (q[k]) f[k] = q[k];
  if (q.from || q.to) f.promisedDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  let rows = await MfPromise().find({ ...f, ...(q.cursor ? { _id: { $lt: q.cursor } } : {}) }).sort({ _id: -1 }).limit(limit + 1).lean();
  if (q.withoutFollowUp === 'true') {
    // broken promises nobody followed up on (FR-MF-123)
    const followed = new Set((await MfPromise().find({ followUpOf: { $in: rows.map((r) => String(r._id)) } }, { followUpOf: 1 }).lean()).map((r) => r.followUpOf as string));
    rows = rows.filter((r) => r.status === 'broken' && !followed.has(String(r._id)));
  }
  const page = rows.slice(0, limit);
  return { items: await Promise.all(page.map((p) => promiseDto(p))), nextCursor: rows.length > limit ? String(page[page.length - 1]!._id) : null };
}

/** FR-MF-122, nightly 00:30 Dhaka: open promises whose date (+ grace) has passed are kept, partially kept or broken by the counted collections on the loan since the promise was made. */
export async function evaluatePromises(): Promise<{ kept: number; partial: number; broken: number }> {
  const now = ctx().clock.now();
  const today = businessDate(now);
  const out = { kept: 0, partial: 0, broken: 0 };
  for (const p of await MfPromise().find({ status: 'open' })) {
    const grace = (await settingValue<number>('mf.promises.graceDays', p.branchId)) ?? 0;
    const deadline = addDays(p.promisedDate, grace);
    if (deadline >= today) continue;
    const sum = await MfCollection().aggregate([
      { $match: { loanId: p.loanId, counted: true, recordedAt: { $gte: p.createdAt }, businessDate: { $lte: deadline } } },
      { $group: { _id: null, total: { $sum: '$amountPoisha' } } },
    ]);
    const paid = (sum[0]?.total as number | undefined) ?? 0;
    p.paidTowardPoisha = paid;
    p.status = paid >= p.promisedAmountPoisha ? 'kept' : paid > 0 ? 'partially_kept' : 'broken';
    p.evaluatedAt = now;
    await p.save();
    out[p.status === 'kept' ? 'kept' : p.status === 'broken' ? 'broken' : 'partial'] += 1;
    await recordAudit({ actorId: 'system', action: p.status === 'broken' ? 'mf.promise.broken' : 'mf.promise.kept', entity: 'promise', entityId: String(p._id), after: { status: p.status, paidTowardPoisha: paid } });
    if (p.status === 'broken') await raise({ type: 'mf.promise.broken', severity: 'warning', title: 'Broken promise', link: '/mf/promises?status=broken', branchId: p.branchId, dedupeKey: `promise:${String(p._id)}` });
    await changed(p);
  }
  return out;
}
