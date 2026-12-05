import { addDays, diffDays } from '../../../core/time/index.js';

/**
 * Loan arithmetic for Ashar Alo (FR-MF-047, 061–066). Pure functions, dates are Asia/Dhaka `YYYY-MM-DD` strings; the
 * caller passes "today" so tests can freeze the Dhaka midnight (18:00 UTC). The official outstanding is stored on the
 * loan and recomputed in the same transaction as every collection or adjustment; these functions derive the rest.
 */
export interface LoanPlan {
  instalmentAmountPoisha: number;
  frequency: 'daily' | 'weekly' | 'monthly';
  firstDueDate: string;
  weeklyDay?: 'sat' | 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri';
}
/** A plan as the client sends it: `firstDueDate` is optional and derived from the loan taken date when missing. */
export type LoanPlanInput = Omit<LoanPlan, 'firstDueDate'> & { firstDueDate?: string };
export interface ScheduleLine {
  seq: number;
  dueDate: string;
  amountPoisha: number;
}
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const MAX_LINES = 1500;

/** Day of week of a `YYYY-MM-DD` date without time zones (0 = Sunday). */
export const dayOfWeek = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();
export const weekdayName = (date: string) => DAYS[dayOfWeek(date)]!;

function addMonths(date: string, n: number, anchorDay: number): string {
  const [y, m] = date.split('-').map(Number) as [number, number];
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(anchorDay, last)).padStart(2, '0')}`;
}

/**
 * First instalment date when the client gave none: daily = taken + 1 day; weekly = taken + 7 days, or the first
 * `weeklyDay` after the taken date; monthly = taken + 1 month (same day, clamped to the month end). Never later than
 * the maturity date.
 */
export function deriveFirstDueDate(plan: LoanPlanInput, takenOn: string, maturityDate: string): string {
  let d: string;
  if (plan.frequency === 'daily') d = addDays(takenOn, 1);
  else if (plan.frequency === 'weekly') {
    d = addDays(takenOn, 7);
    if (plan.weeklyDay) for (let i = 1; i <= 7; i++) if (weekdayName(addDays(takenOn, i)) === plan.weeklyDay) { d = addDays(takenOn, i); break; }
  } else d = addMonths(takenOn, 1, Number(takenOn.slice(8, 10)));
  return d > maturityDate ? maturityDate : d;
}

/**
 * Lines from `firstDueDate` by frequency until the receivable is covered or the maturity date passes (plan length is
 * never hardcoded). The last line is trimmed to the remainder. Holidays move a line to the next non-holiday day when
 * `skipHolidays` is on.
 */
export function buildSchedule(plan: LoanPlan, openingReceivablePoisha: number, maturityDate: string, opts: { skipHolidays?: boolean; holidays?: ReadonlySet<string> } = {}): ScheduleLine[] {
  const lines: ScheduleLine[] = [];
  if (plan.instalmentAmountPoisha <= 0 || openingReceivablePoisha <= 0) return lines;
  const anchor = Number(plan.firstDueDate.slice(8, 10));
  let remaining = openingReceivablePoisha;
  for (let i = 0; remaining > 0 && i < MAX_LINES; i++) {
    const nominal = plan.frequency === 'daily' ? addDays(plan.firstDueDate, i) : plan.frequency === 'weekly' ? addDays(plan.firstDueDate, 7 * i) : addMonths(plan.firstDueDate, i, anchor);
    let due = nominal;
    if (opts.skipHolidays && opts.holidays) for (let g = 0; opts.holidays.has(due) && g < 31; g++) due = addDays(due, 1);
    if (due > maturityDate) break;
    const amount = Math.min(plan.instalmentAmountPoisha, remaining);
    lines.push({ seq: i + 1, dueDate: due, amountPoisha: amount });
    remaining -= amount;
  }
  return lines;
}

export type LineStatus = 'paid' | 'partial' | 'due' | 'overdue' | 'upcoming';
export interface DerivedLoan {
  outstandingPoisha: number;
  lines: (ScheduleLine & { paidPoisha: number; status: LineStatus })[];
  expectedByTodayPoisha: number;
  arrearsPoisha: number;
  missedCount: number;
  daysOverdue: number;
  dueToday: boolean;
  matured: boolean;
  maturedUnpaid: boolean;
}
export interface LoanFacts {
  openingReceivablePoisha: number;
  adjustmentsPoisha: number;
  /** Counted collections after `receivableAsOf` (received, verified, resolved_applied). */
  paidPoisha: number;
  maturityDate: string;
  status: 'active' | 'paid_off' | 'closed' | 'written_off' | 'cancelled';
  lines: ScheduleLine[];
}

export const outstandingOf = (f: Pick<LoanFacts, 'openingReceivablePoisha' | 'adjustmentsPoisha' | 'paidPoisha'>) => f.openingReceivablePoisha + f.adjustmentsPoisha - f.paidPoisha;

export function deriveLoan(f: LoanFacts, today: string, graceDays = 0): DerivedLoan {
  const outstanding = outstandingOf(f);
  const live = f.status === 'active';
  let pool = f.paidPoisha;
  let expected = 0;
  let missed = 0;
  let oldestUnpaid: string | null = null;
  let dueToday = false;
  const lines = f.lines.map((l) => {
    const paid = Math.min(l.amountPoisha, Math.max(0, pool));
    pool -= paid;
    const covered = paid >= l.amountPoisha;
    let status: LineStatus;
    if (covered) status = 'paid';
    else if (l.dueDate > today) status = 'upcoming';
    else if (l.dueDate === today) status = paid > 0 ? 'partial' : 'due';
    else status = 'overdue';
    if (l.dueDate <= today) expected += l.amountPoisha;
    if (!covered && live) {
      if (l.dueDate < today) {
        missed++;
        oldestUnpaid ??= l.dueDate;
      } else if (l.dueDate === today) dueToday = true;
    }
    return { ...l, paidPoisha: paid, status };
  });
  const matured = today > addDays(f.maturityDate, graceDays);
  const maturedUnpaid = live && matured && outstanding > 0;
  const arrears = live ? Math.max(0, Math.min(expected, f.openingReceivablePoisha) - f.paidPoisha) : 0;
  const daysOverdue = live && oldestUnpaid ? diffDays(oldestUnpaid, today) : maturedUnpaid ? diffDays(addDays(f.maturityDate, graceDays), today) : 0;
  return { outstandingPoisha: outstanding, lines, expectedByTodayPoisha: expected, arrearsPoisha: arrears, missedCount: missed, daysOverdue, dueToday, matured, maturedUnpaid };
}

export type PayState = 'bad' | 'missedMany' | 'missedOne' | 'dueToday' | 'onTrack' | 'paidOff';
const ORDER: PayState[] = ['bad', 'missedMany', 'missedOne', 'dueToday', 'onTrack', 'paidOff'];

/** Worst state over a customer's active loans (FR-MF-047). Without an instalment plan only bad / onTrack / paidOff apply. */
export function payStateOf(loans: { derived: DerivedLoan; hasPlan: boolean; status: LoanFacts['status'] }[]): PayState {
  const active = loans.filter((l) => l.status === 'active');
  if (!active.length) return 'paidOff';
  let worst: PayState = 'paidOff';
  for (const l of active) {
    const s: PayState = l.derived.maturedUnpaid ? 'bad' : l.hasPlan && l.derived.missedCount >= 2 ? 'missedMany' : l.hasPlan && l.derived.missedCount === 1 ? 'missedOne' : l.hasPlan && l.derived.dueToday ? 'dueToday' : l.derived.outstandingPoisha > 0 ? 'onTrack' : 'paidOff';
    if (ORDER.indexOf(s) < ORDER.indexOf(worst)) worst = s;
  }
  return worst;
}

/** `{BRANCH}-{YY}-{SEQ5}` → `GLC-26-00042` (FR-MF-066). */
export function formatLoanNo(format: string, branchCode: string, businessDate: string, seq: number): string {
  return format
    .replace('{BRANCH}', branchCode)
    .replace('{YY}', businessDate.slice(2, 4))
    .replace(/\{SEQ(\d)\}/, (_m, n: string) => String(seq).padStart(Number(n), '0'))
    .replace('{SEQ}', String(seq));
}
