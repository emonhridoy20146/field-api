import { describe, expect, it } from 'vitest';
import { buildSchedule, deriveLoan, formatLoanNo, outstandingOf, payStateOf, weekdayName, type LoanFacts } from '../domain/loan.js';
import { normalizeMobile, normalizeNid, nidHash, nidLast4, normalizeDigits } from '../domain/nid.js';

const weekly = { instalmentAmountPoisha: 50_000, frequency: 'weekly' as const, firstDueDate: '2026-12-17' };
const facts = (over: Partial<LoanFacts> = {}): LoanFacts => ({ openingReceivablePoisha: 200_000, adjustmentsPoisha: 0, paidPoisha: 0, maturityDate: '2027-07-31', status: 'active', lines: buildSchedule(weekly, 200_000, '2027-07-31'), ...over });

describe('schedule (FR-MF-062)', () => {
  it('weekly lines until the receivable is covered; the last line is the remainder', () => {
    const l = buildSchedule({ ...weekly, instalmentAmountPoisha: 70_000 }, 200_000, '2027-07-31');
    expect(l.map((x) => x.amountPoisha)).toEqual([70_000, 70_000, 60_000]);
    expect(l.map((x) => x.dueDate)).toEqual(['2026-12-17', '2026-12-24', '2026-12-31']);
  });
  it('stops at maturity; length is never hardcoded', () => {
    expect(buildSchedule(weekly, 10_000_000, '2027-01-07').map((x) => x.dueDate)).toEqual(['2026-12-17', '2026-12-24', '2026-12-31', '2027-01-07']);
  });
  it('daily and monthly (month ends are clamped)', () => {
    expect(buildSchedule({ ...weekly, frequency: 'daily', firstDueDate: '2026-12-30' }, 150_000, '2027-12-31').map((x) => x.dueDate)).toEqual(['2026-12-30', '2026-12-31', '2027-01-01']);
    expect(buildSchedule({ ...weekly, frequency: 'monthly', firstDueDate: '2027-01-31' }, 150_000, '2027-12-31').map((x) => x.dueDate)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
  });
  it('holidays move a line to the next working day only when asked', () => {
    const h = new Set(['2026-12-24']);
    expect(buildSchedule(weekly, 100_000, '2027-07-31', { skipHolidays: true, holidays: h }).map((x) => x.dueDate)).toEqual(['2026-12-17', '2026-12-25']);
    expect(buildSchedule(weekly, 100_000, '2027-07-31', { holidays: h }).map((x) => x.dueDate)).toEqual(['2026-12-17', '2026-12-24']);
  });
  it('degenerate plans give no lines; weekday names', () => {
    expect(buildSchedule({ ...weekly, instalmentAmountPoisha: 0 }, 1000, '2027-01-01')).toEqual([]);
    expect(weekdayName('2026-12-17')).toBe('thu');
  });
});

describe('derived loan (FR-MF-047, 061) across the Dhaka midnight', () => {
  it('due today, then missed one the next Dhaka day, with nothing paid', () => {
    const f = facts();
    const d1 = deriveLoan(f, '2026-12-17');
    expect(d1.dueToday).toBe(true);
    expect(d1.missedCount).toBe(0);
    expect(d1.expectedByTodayPoisha).toBe(50_000);
    const d2 = deriveLoan(f, '2026-12-18'); // 2026-12-17T18:00Z is Dhaka midnight
    expect(d2).toMatchObject({ dueToday: false, missedCount: 1, arrearsPoisha: 50_000, daysOverdue: 1 });
    expect(d2.lines[0]!.status).toBe('overdue');
  });
  it('a payment covers lines in order; partial shows as partial', () => {
    const d = deriveLoan(facts({ paidPoisha: 75_000 }), '2026-12-24');
    expect(d.lines.map((l) => l.status)).toEqual(['paid', 'partial', 'upcoming', 'upcoming']);
    expect(d.arrearsPoisha).toBe(25_000);
    expect(d.dueToday).toBe(true);
    expect(d.outstandingPoisha).toBe(125_000);
  });
  it('an adjustment changes the outstanding at once (−৳500 = −50000 poisha)', () => {
    expect(outstandingOf({ openingReceivablePoisha: 1_500_000, adjustmentsPoisha: -50_000, paidPoisha: 250_000 })).toBe(1_200_000);
  });
  it('overpaid is a negative outstanding (advance)', () => {
    expect(deriveLoan(facts({ paidPoisha: 250_000 }), '2027-01-01').outstandingPoisha).toBe(-50_000);
  });
  it('matured with a balance is "bad" (matured unpaid), grace days delay it', () => {
    const f = facts({ maturityDate: '2026-12-31' });
    expect(deriveLoan(f, '2026-12-31').maturedUnpaid).toBe(false);
    expect(deriveLoan(f, '2027-01-01').maturedUnpaid).toBe(true);
    expect(deriveLoan(f, '2027-01-02', 3).maturedUnpaid).toBe(false);
    expect(deriveLoan(f, '2027-01-04', 3).maturedUnpaid).toBe(true);
  });
  it('a closed loan has no arrears and is never matured unpaid', () => {
    const d = deriveLoan(facts({ status: 'closed' }), '2030-01-01');
    expect(d).toMatchObject({ arrearsPoisha: 0, maturedUnpaid: false, missedCount: 0 });
  });
  it('a loan without a plan still gets maturity logic', () => {
    const d = deriveLoan(facts({ lines: [], maturityDate: '2026-12-01' }), '2026-12-10');
    expect(d.maturedUnpaid).toBe(true);
    expect(d.daysOverdue).toBe(9);
  });
});

describe('pay state: the worst of the active loans', () => {
  const mk = (over: Partial<LoanFacts>, today: string, hasPlan = true) => ({ derived: deriveLoan(facts(over), today), hasPlan, status: (over.status ?? 'active') as LoanFacts['status'] });
  it('orders bad > missedMany > missedOne > dueToday > onTrack > paidOff', () => {
    expect(payStateOf([mk({}, '2026-12-10')])).toBe('onTrack');
    expect(payStateOf([mk({}, '2026-12-17')])).toBe('dueToday');
    expect(payStateOf([mk({}, '2026-12-18')])).toBe('missedOne');
    expect(payStateOf([mk({}, '2026-12-26')])).toBe('missedMany');
    expect(payStateOf([mk({ maturityDate: '2026-12-01' }, '2026-12-26')])).toBe('bad');
    expect(payStateOf([mk({ paidPoisha: 200_000 }, '2026-12-26')])).toBe('paidOff');
    expect(payStateOf([mk({}, '2026-12-10'), mk({}, '2026-12-26')])).toBe('missedMany');
  });
  it('without a plan only bad / onTrack / paidOff', () => {
    expect(payStateOf([mk({ lines: [] }, '2026-12-26', false)])).toBe('onTrack');
    expect(payStateOf([mk({ lines: [], maturityDate: '2026-12-01' }, '2026-12-26', false)])).toBe('bad');
  });
  it('no active loan means paidOff', () => {
    expect(payStateOf([])).toBe('paidOff');
    expect(payStateOf([mk({ status: 'closed' }, '2026-12-26')])).toBe('paidOff');
  });
});

describe('loan number and identity helpers', () => {
  it('formats {BRANCH}-{YY}-{SEQ5}', () => {
    expect(formatLoanNo('{BRANCH}-{YY}-{SEQ5}', 'GLC', '2026-12-10', 1)).toBe('GLC-26-00001');
    expect(formatLoanNo('{BRANCH}/{SEQ}', 'DMK', '2027-01-01', 42)).toBe('DMK/42');
  });
  it('NID: Bangla digits, spaces, 10/13/17 digits only; hashed and masked', () => {
    expect(normalizeNid('১৯৯০ 123456 789')).toBe('1990123456789');
    expect(normalizeNid('12345')).toBeNull();
    expect(nidLast4('1990123456789')).toBe('6789');
    expect(nidHash('1990123456789', 'p1')).not.toBe(nidHash('1990123456789', 'p2'));
    expect(nidHash('1990123456789', 'p1')).not.toContain('1990123456789');
    expect(normalizeDigits('০১৭০-০০০ ০০০০')).toBe('01700000000');
  });
  it('mobile: +8801… from 01…, 8801…, Bangla digits', () => {
    expect(normalizeMobile('01700000000')).toBe('+8801700000000');
    expect(normalizeMobile('০১৭০০০০০০০০')).toBe('+8801700000000');
    expect(normalizeMobile('+8801700000000')).toBe('+8801700000000');
    expect(normalizeMobile('0120000')).toBeNull();
  });
});
