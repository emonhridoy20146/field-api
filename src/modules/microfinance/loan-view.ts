import { ctx } from '../../core/context/index.js';
import { businessDate } from '../../core/time/index.js';
import { buildSchedule, deriveLoan, type LoanPlan } from './domain/loan.js';
import type { MfDoc } from './db.js';
import { MfHoliday } from './models.js';
import { settingValue } from './settings.js';

export const today = () => businessDate(ctx().clock.now());
export const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d);

async function holidaySet(): Promise<Set<string>> {
  return new Set((await MfHoliday().find({}).lean()).map((h) => h.date as string));
}

export async function loanView(l: MfDoc, holidays?: Set<string>) {
  const skip = (await settingValue<boolean>('mf.loans.skipHolidays', null)) === true;
  const grace = (await settingValue<number>('mf.loans.maturedGraceDays', null)) ?? 0;
  const plan = (l.plan ?? undefined) as LoanPlan | undefined;
  const lines = plan ? buildSchedule(plan, l.openingReceivablePoisha, l.maturityDate, { skipHolidays: skip, ...(skip ? { holidays: holidays ?? (await holidaySet()) } : {}) }) : [];
  const derived = deriveLoan({ openingReceivablePoisha: l.openingReceivablePoisha, adjustmentsPoisha: l.adjustmentsPoisha ?? 0, paidPoisha: l.paidPoisha ?? 0, maturityDate: l.maturityDate, status: l.status, lines }, today(), grace);
  return { derived, hasPlan: !!plan, status: l.status as 'active', plan, lines };
}

export async function loanDto(l: MfDoc, withLines = true) {
  const v = await loanView(l);
  return {
    id: String(l._id), loanNo: l.loanNo, ...(l.bookLoanNo ? { bookLoanNo: l.bookLoanNo } : {}), customerId: l.customerId, branchId: l.branchId,
    openingReceivablePoisha: l.openingReceivablePoisha, receivableAsOf: l.receivableAsOf, ...(l.principalPoisha != null ? { principalPoisha: l.principalPoisha } : {}), takenOn: l.takenOn, maturityDate: l.maturityDate,
    ...(v.plan ? { plan: v.plan } : {}), ...(withLines && v.plan ? { lines: v.derived.lines.map((x) => ({ seq: x.seq, dueDate: x.dueDate, amountPoisha: x.amountPoisha, paidPoisha: x.paidPoisha, status: x.status })) } : {}),
    adjustmentsPoisha: l.adjustmentsPoisha ?? 0, paidPoisha: l.paidPoisha ?? 0, outstandingPoisha: v.derived.outstandingPoisha, arrearsPoisha: v.derived.arrearsPoisha, missedCount: v.derived.missedCount,
    daysOverdue: v.derived.daysOverdue, dueToday: v.derived.dueToday, matured: v.derived.matured, maturedUnpaid: v.derived.maturedUnpaid, status: l.status,
    ...(l.statusReason ? { statusReason: l.statusReason } : {}), ...(l.writtenOffPoisha ? { writtenOffPoisha: l.writtenOffPoisha } : {}), ...(l.lastCollectionAt ? { lastCollectionAt: iso(l.lastCollectionAt) } : {}), version: l.version ?? 1,
  };
}

