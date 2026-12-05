import { ctx } from '../../core/context/index.js';
import { payStateOf } from './domain/loan.js';
import type { MfDoc } from './db.js';
import { MfCustomer, MfLoan, MfPromise, MfSamity } from './models.js';
import { loanView, today } from './loan-view.js';
import { fanoutUpsert } from './feed.js';

// ---------- derived caches (FR-MF-047): totals, pay state, status, search text
export async function refreshCustomer(customerId: string): Promise<void> {
  const c = await MfCustomer().findById(customerId);
  if (!c) return;
  const loans = await MfLoan().find({ customerId }).lean();
  const t = today();
  const views = await Promise.all(loans.map(async (l) => ({ l, v: await loanView(l) })));
  const active = views.filter((x) => x.l.status === 'active');
  const nextDue = active.flatMap((x) => x.v.derived.lines.filter((ln) => ln.status !== 'paid' && ln.dueDate >= t).map((ln) => ln.dueDate)).sort()[0] ?? null;
  const dueTodayPoisha = active.flatMap((x) => x.v.derived.lines.filter((ln) => ln.dueDate === t && ln.status !== 'paid').map((ln) => ln.amountPoisha - ln.paidPoisha)).reduce((a, b) => a + b, 0);
  c.payState = payStateOf(views.map((x) => ({ derived: x.v.derived, hasPlan: x.v.hasPlan, status: x.l.status })));
  c.totals = {
    activeLoans: active.length,
    outstandingPoisha: active.reduce((s, x) => s + x.v.derived.outstandingPoisha, 0),
    arrearsPoisha: active.reduce((s, x) => s + x.v.derived.arrearsPoisha, 0),
    maturedUnpaid: active.some((x) => x.v.derived.maturedUnpaid),
    daysOverdue: Math.max(0, ...active.map((x) => x.v.derived.daysOverdue)),
    nextDueDate: nextDue,
    dueTodayPoisha,
  };
  // FR-MF-123: the cycle comes from the latest promise that was not superseded or cancelled
  const last = (await MfPromise().find({ customerId, status: { $nin: ['superseded', 'cancelled'] } }).sort({ createdAt: -1 }).limit(1).lean())[0];
  const cycleState: Record<string, string> = { open: 'open', broken: 'broken', partially_kept: 'partial', kept: 'resolved', resolved: 'resolved' };
  c.promiseCycle = last
    ? { state: cycleState[last.status as string] ?? 'none', promiseId: String(last._id), promisedDate: last.promisedDate, promisedAmountPoisha: last.promisedAmountPoisha }
    : { state: 'none' };
  if (c.status !== 'closed') c.status = active.length ? 'active' : 'inactive';
  const samityCode = c.samityId ? ((await MfSamity().findById(c.samityId, { code: 1 }).lean())?.code as string | undefined) : undefined;
  c.searchText = searchText(c.toObject(), loans.flatMap((l) => [l.loanNo as string, ...(l.bookLoanNo ? [l.bookLoanNo as string] : [])]), samityCode);
  c.updatedAt = ctx().clock.now();
  await c.save();
  await fanoutUpsert('customer', customerId, c.branchId);
  for (const l of loans) await fanoutUpsert('loan', String(l._id), l.branchId as string);
}

export function searchText(c: MfDoc, loanNos: string[], samityCode?: string): string {
  const phones = [c.phone, ...(c.phones ?? []).map((p: MfDoc) => p.number)].filter(Boolean).map((p: string) => p.replace('+88', ''));
  return [c.name?.bn, c.name?.en, c.fatherName, c.motherName, ...phones, c.memberNo, c.nidLast4, c.code, samityCode, ...loanNos].filter(Boolean).join(' ').toLowerCase();
}

