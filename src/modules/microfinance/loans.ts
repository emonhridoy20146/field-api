import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import { deriveFirstDueDate, formatLoanNo, outstandingOf, weekdayName, type LoanPlan, type LoanPlanInput } from './domain/loan.js';
import type { MfDoc } from './db.js';
import { MfAdjustmentRow, MfBranch, MfCounter, MfCustomer, MfLoan } from './models.js';
import { iso, loanDto, loanView, today } from './loan-view.js';
import { hasAllBranches } from './rbac.js';
import { samityAllows, samityLimit } from './samity-scope.js';
import { settingValue } from './settings.js';
import { refreshCustomer } from './customer-cache.js';


export interface LoanCreate {
  customerId: string;
  openingReceivablePoisha: number;
  receivableAsOf?: string;
  takenOn: string;
  maturityDate: string;
  principalPoisha?: number;
  plan?: LoanPlanInput;
  bookLoanNo?: string;
  note?: string;
}

const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });

/** The plan with `firstDueDate` filled in (derived from the taken date when the client sent none). */
export function resolvePlan(plan: LoanPlanInput | undefined, takenOn: string, maturityDate: string): LoanPlan | undefined {
  return plan ? { ...plan, firstDueDate: plan.firstDueDate ?? deriveFirstDueDate(plan, takenOn, maturityDate) } : undefined;
}

export function validateLoanInput(b: Omit<LoanCreate, 'customerId'>, t: string) {
  if (!Number.isInteger(b.openingReceivablePoisha) || b.openingReceivablePoisha <= 0) throw bad('openingReceivablePoisha', 'must be a positive amount in poisha');
  if (b.takenOn > t) throw bad('takenOn', 'cannot be in the future');
  if (b.maturityDate <= b.takenOn) throw bad('maturityDate', 'must be after the loan taken date');
  if (b.plan) {
    if (!Number.isInteger(b.plan.instalmentAmountPoisha) || b.plan.instalmentAmountPoisha <= 0) throw bad('plan.instalmentAmountPoisha', 'must be positive');
    if (b.plan.firstDueDate && b.plan.frequency === 'weekly' && b.plan.weeklyDay && weekdayName(b.plan.firstDueDate) !== b.plan.weeklyDay) throw bad('plan.weeklyDay', 'does not match the first due date');
    if (b.plan.firstDueDate && b.plan.firstDueDate > b.maturityDate) throw bad('plan.firstDueDate', 'is after maturity');
  }
}

/** Per-branch, per-year number (FR-MF-066). The counter is atomic, so two admins never get the same number. */
export async function nextLoanNo(branchId: string, branchCode: string): Promise<string> {
  const t = today();
  const fmt = (await settingValue<string>('mf.loans.numberFormat', null)) ?? '{BRANCH}-{YY}-{SEQ5}';
  const c = await MfCounter().findOneAndUpdate({ _id: `loan:${branchId}:${t.slice(0, 4)}` }, { $inc: { value: 1 } }, { upsert: true, new: true });
  return formatLoanNo(fmt, branchCode, t, c!.value);
}

export async function insertLoan(actor: MfActor, customer: MfDoc, b: Omit<LoanCreate, 'customerId'>): Promise<MfDoc> {
  const t = today();
  validateLoanInput(b, t);
  if (b.plan && (await settingValue<boolean>('mf.loans.instalmentPlanEnabled', null)) === false) throw bad('plan', 'instalment plans are turned off');
  const max = (await settingValue<number>('mf.loans.maxActivePerCustomer', null)) ?? 1;
  const active = await MfLoan().countDocuments({ customerId: String(customer._id), status: 'active' });
  if (active >= max) throw new AppError('ACTIVE_LOAN_LIMIT', { max, active });
  const branch = await MfBranch().findById(customer.branchId).lean();
  const loanNo = await nextLoanNo(String(customer.branchId), branch!.code as string);
  const now = ctx().clock.now();
  const loan = await MfLoan().create({
    customerId: String(customer._id), branchId: customer.branchId, samityId: customer.samityId ?? null, loanNo, bookLoanNo: b.bookLoanNo, openingReceivablePoisha: b.openingReceivablePoisha,
    receivableAsOf: b.receivableAsOf ?? t, principalPoisha: b.principalPoisha, takenOn: b.takenOn, maturityDate: b.maturityDate, plan: resolvePlan(b.plan, b.takenOn, b.maturityDate), adjustmentsPoisha: 0, paidPoisha: 0,
    outstandingPoisha: b.openingReceivablePoisha, status: 'active', note: b.note, createdBy: actor.id, createdAt: now, updatedAt: now,
  });
  await recordAudit({ actorId: actor.id, action: 'mf.loan.created', entity: 'loan', entityId: String(loan._id), after: { loanNo, openingReceivablePoisha: b.openingReceivablePoisha, customerId: String(customer._id) } });
  return loan.toObject();
}

async function scopedLoan(actor: MfActor, id: string): Promise<MfDoc> {
  const l = await MfLoan().findById(id);
  if (!l || (!hasAllBranches(actor.role) && !actor.branchIds.includes(l.branchId)) || !samityAllows(actor, l.samityId)) throw new AppError('NOT_FOUND');
  return l;
}

export async function listLoans(actor: MfActor, q: Record<string, string | undefined>, limit: number) {
  const f: Record<string, unknown> = hasAllBranches(actor.role) ? {} : { branchId: { $in: actor.branchIds }, ...samityLimit(actor) };
  if (q.branchId) {
    if (!hasAllBranches(actor.role) && !actor.branchIds.includes(q.branchId)) return { items: [], nextCursor: null };
    f.branchId = q.branchId;
  }
  if (q.status) f.status = q.status;
  if (q.maturityFrom || q.maturityTo) f.maturityDate = { ...(q.maturityFrom ? { $gte: q.maturityFrom } : {}), ...(q.maturityTo ? { $lte: q.maturityTo } : {}) };
  if (q.q) f.$or = [{ loanNo: { $regex: q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }, { bookLoanNo: q.q }];
  if (q.cursor) f._id = { $gt: q.cursor };
  const rows = await MfLoan().find(f).sort({ _id: 1 }).limit(limit + 1).lean();
  const page = rows.slice(0, limit);
  const custs = new Map((await MfCustomer().find({ _id: { $in: page.map((r) => r.customerId) } }).lean()).map((c) => [String(c._id), c]));
  let items = await Promise.all(page.map(async (l) => {
    const c = custs.get(l.customerId as string);
    return { ...(await loanDto(l, false)), customer: { id: l.customerId, name: { bn: c?.name?.bn ?? '', ...(c?.name?.en ? { en: c.name.en } : {}) }, fatherName: c?.fatherName ?? '', code: c?.code ?? '' } };
  }));
  if (q.maturedUnpaid === 'true' || q.maturedUnpaid === '1') items = items.filter((i) => i.maturedUnpaid);
  if (q.overdue === 'true' || q.overdue === '1') items = items.filter((i) => i.daysOverdue > 0);
  if (q.dueToday === 'true' || q.dueToday === '1') items = items.filter((i) => i.dueToday);
  return { items, nextCursor: rows.length > limit ? String(page[page.length - 1]!._id) : null };
}

export async function getLoan(actor: MfActor, id: string) {
  const l = await scopedLoan(actor, id);
  const adj = await MfAdjustmentRow().find({ loanId: id }).sort({ at: 1 }).lean();
  return { ...(await loanDto(l.toObject())), adjustments: adj.map((a) => ({ id: String(a._id), amountPoisha: a.amountPoisha, kind: a.kind, reason: a.reason, by: { id: a.by, name: { bn: '' }, employeeCode: '' }, at: iso(a.at) })), collections: [] as unknown[] };
}

export async function createLoan(actor: MfActor, b: LoanCreate) {
  const c = await MfCustomer().findById(b.customerId);
  if (!c || (!hasAllBranches(actor.role) && !actor.branchIds.includes(c.branchId)) || !samityAllows(actor, c.samityId)) throw new AppError('NOT_FOUND');
  if (c.status === 'closed') throw new AppError('INVALID_STATE', { reason: 'CUSTOMER_CLOSED' });
  const loan = await insertLoan(actor, c.toObject(), b);
  await refreshCustomer(String(c._id));
  return loanDto(loan);
}

export async function patchLoan(actor: MfActor, id: string, b: { maturityDate?: string; plan?: LoanPlanInput; bookLoanNo?: string; note?: string; reason: string }, ifMatch: number | null) {
  const l = await scopedLoan(actor, id);
  if (ifMatch !== null && ifMatch !== l.version) throw new AppError('PRECONDITION_FAILED');
  if (l.status !== 'active') throw new AppError('LOAN_NOT_ACTIVE');
  const before = { maturityDate: l.maturityDate, plan: l.plan, bookLoanNo: l.bookLoanNo };
  const maturityDate = b.maturityDate ?? l.maturityDate;
  validateLoanInput({ openingReceivablePoisha: l.openingReceivablePoisha, takenOn: l.takenOn, maturityDate, plan: b.plan ?? l.plan }, '9999-12-31');
  const next = { maturityDate, plan: b.plan ? resolvePlan(b.plan, l.takenOn, maturityDate) : l.plan };
  Object.assign(l, { maturityDate: next.maturityDate, plan: next.plan }, b.bookLoanNo !== undefined ? { bookLoanNo: b.bookLoanNo } : {}, b.note !== undefined ? { note: b.note } : {});
  l.version = (l.version ?? 1) + 1;
  l.updatedAt = ctx().clock.now();
  await l.save();
  await recordAudit({ actorId: actor.id, action: 'mf.loan.updated', entity: 'loan', entityId: id, before, after: { maturityDate: l.maturityDate, plan: l.plan, bookLoanNo: l.bookLoanNo }, meta: { reason: b.reason } });
  await refreshCustomer(l.customerId);
  return loanDto(l.toObject());
}

/** Append-only adjustment; the stored outstanding is recomputed in the same step (FR-MF-061, 064). */
export async function adjustLoan(actor: MfActor, id: string, b: { amountPoisha: number; kind: string; reason: string }) {
  const l = await scopedLoan(actor, id);
  if (l.status !== 'active' && l.status !== 'paid_off') throw new AppError('LOAN_NOT_ACTIVE');
  if (!Number.isInteger(b.amountPoisha) || b.amountPoisha === 0) throw bad('amountPoisha', 'must be a non-zero amount in poisha');
  if (!['correction', 'charge', 'waiver', 'other'].includes(b.kind)) throw bad('kind', 'unknown kind');
  if (b.reason.trim().length < 10) throw bad('reason', 'at least 10 characters');
  const now = ctx().clock.now();
  await MfAdjustmentRow().create({ loanId: id, customerId: l.customerId, branchId: l.branchId, amountPoisha: b.amountPoisha, kind: b.kind, reason: b.reason.trim(), by: actor.id, at: now });
  l.adjustmentsPoisha = (l.adjustmentsPoisha ?? 0) + b.amountPoisha;
  l.outstandingPoisha = outstandingOf({ openingReceivablePoisha: l.openingReceivablePoisha, adjustmentsPoisha: l.adjustmentsPoisha ?? 0, paidPoisha: l.paidPoisha ?? 0 });
  if (l.status === 'paid_off' && l.outstandingPoisha > 0) l.status = 'active';
  if (l.status === 'active' && l.outstandingPoisha <= 0) l.status = 'paid_off';
  l.version = (l.version ?? 1) + 1;
  l.updatedAt = now;
  await l.save();
  await recordAudit({ actorId: actor.id, action: 'mf.loan.adjusted', entity: 'loan', entityId: id, after: { amountPoisha: b.amountPoisha, kind: b.kind, outstandingPoisha: l.outstandingPoisha }, meta: { reason: b.reason } });
  await refreshCustomer(l.customerId);
  return loanDto(l.toObject());
}

const LEGAL: Record<string, { from: string[]; to: string }> = {
  close: { from: ['active', 'paid_off'], to: 'closed' },
  'write-off': { from: ['active'], to: 'written_off' },
  cancel: { from: ['active', 'paid_off'], to: 'cancelled' },
  reopen: { from: ['closed', 'written_off', 'cancelled'], to: 'active' },
};
export async function changeLoanStatus(actor: MfActor, id: string, action: keyof typeof LEGAL, reason: string) {
  const l = await scopedLoan(actor, id);
  const rule = LEGAL[action]!;
  if (!rule.from.includes(l.status)) throw new AppError('LOAN_NOT_ACTIVE', { status: l.status });
  if (action === 'cancel' && (l.paidPoisha ?? 0) > 0) throw new AppError('BUSINESS_RULE', { reason: 'HAS_COLLECTIONS' });
  if (action === 'reopen') {
    const max = (await settingValue<number>('mf.loans.maxActivePerCustomer', null)) ?? 1;
    if ((await MfLoan().countDocuments({ customerId: l.customerId, status: 'active' })) >= max) throw new AppError('ACTIVE_LOAN_LIMIT', { max });
  }
  const before = l.status;
  l.status = rule.to;
  l.statusReason = reason;
  l.statusBy = actor.id;
  l.statusAt = ctx().clock.now();
  if (action === 'write-off') l.writtenOffPoisha = Math.max(0, l.outstandingPoisha ?? 0);
  if (action === 'reopen') l.writtenOffPoisha = 0;
  l.version = (l.version ?? 1) + 1;
  await l.save();
  await recordAudit({ actorId: actor.id, action: `mf.loan.${action.replace('-', '_')}`, entity: 'loan', entityId: id, before: { status: before }, after: { status: l.status }, meta: { reason } });
  await refreshCustomer(l.customerId);
  return loanDto(l.toObject());
}

export async function loanSchedule(actor: MfActor, id: string) {
  const l = await scopedLoan(actor, id);
  const v = await loanView(l.toObject());
  return { lines: v.derived.lines.map((x) => ({ seq: x.seq, dueDate: x.dueDate, amountPoisha: x.amountPoisha, paidPoisha: x.paidPoisha, status: x.status })), expectedByTodayPoisha: v.derived.expectedByTodayPoisha, arrearsPoisha: v.derived.arrearsPoisha, missedCount: v.derived.missedCount };
}
export { loanDto, loanView, today } from './loan-view.js';
