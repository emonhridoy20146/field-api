import { describe, expect, it } from 'vitest';
import { DEFAULT_LATE_RULES, lateKindOf, monthLate, type LateKind } from '../domain/late.js';
import { deriveDay, type DayEvent, type DayInput } from '../domain/day.js';
import { businessDate } from '../../../core/time/index.js';

// Shift 09:00–18:00 Dhaka on 2026-12-02 = 03:00–12:00 UTC; grace 15 (FR-ATT-003), big from 120 (FR-ATT-015).
const t = (hhmm: string) => new Date(`2026-12-02T${hhmm}:00Z`);
const day = (inAt: string, over: Partial<DayInput> = {}) => {
  const events: DayEvent[] = [
    { id: '1', type: 'work_in', at: t(inAt) },
    { id: '2', type: 'work_out', at: t('12:00') },
  ];
  return deriveDay({ events, shiftStart: t('03:00'), shiftEnd: t('12:00'), lateGraceMin: 15, maxBreakMin: 60, kind: 'working', now: t('13:00'), closed: true, ...over });
};
const days = (...kinds: LateKind[]) => kinds.map((lateKind) => ({ lateKind, halfDay: lateKind === 'big' }));

describe('late kind of a day (FR-ATT-015)', () => {
  it('grace edge: 15 minutes is on time, 16 is a small late counted from the shift start', () => {
    expect(day('03:15')).toMatchObject({ status: 'present', lateMin: 0, lateKind: 'none', halfDay: false });
    expect(day('03:16')).toMatchObject({ status: 'late', lateMin: 16, lateKind: 'small', halfDay: false });
  });
  it('1:59 is small, 2:00 is big and a half duty day', () => {
    expect(day('04:59')).toMatchObject({ lateMin: 119, lateKind: 'small', halfDay: false });
    const big = day('05:00');
    expect(big).toMatchObject({ status: 'late', lateMin: 120, lateKind: 'big', halfDay: true });
    expect(big.flags).toContain('half_day');
    expect(day('04:59').flags).not.toContain('half_day');
  });
  it('an open day shows the late kind live', () => {
    expect(day('05:30', { events: [{ id: '1', type: 'work_in', at: t('05:30') }], closed: false, now: t('06:00') })).toMatchObject({ status: 'on_duty', lateKind: 'big', halfDay: true });
  });
  it('holiday, weekly off and leave days are never late', () => {
    for (const kind of ['holiday', 'weekly_off', 'leave'] as const) expect(day('06:00', { kind })).toMatchObject({ lateMin: 0, lateKind: 'none', halfDay: false });
  });
  it('no work-in is not late (absent)', () => {
    expect(deriveDay({ events: [], shiftStart: t('03:00'), shiftEnd: t('12:00'), lateGraceMin: 15, maxBreakMin: 60, kind: 'working', now: t('13:00'), closed: true })).toMatchObject({ status: 'absent', lateKind: 'none', halfDay: false });
  });
  it('settings: the big threshold moves; with half days off every late is small', () => {
    expect(day('04:00', { lateRules: { ...DEFAULT_LATE_RULES, bigLateAfterMin: 60 } })).toMatchObject({ lateKind: 'big', halfDay: true });
    expect(day('08:00', { lateRules: { ...DEFAULT_LATE_RULES, bigLateIsHalfDay: false } })).toMatchObject({ lateKind: 'small', halfDay: false });
    expect(lateKindOf(0, DEFAULT_LATE_RULES)).toBe('none');
  });
  it('Dhaka midnight: a work-in at 23:59 Dhaka (17:59 UTC) belongs to that day, 00:00 (18:00 UTC) to the next', () => {
    expect(businessDate(new Date('2026-12-31T17:59:00Z'))).toBe('2026-12-31');
    expect(businessDate(new Date('2026-12-31T18:00:00Z'))).toBe('2027-01-01');
  });
});

describe('month late deduction (FR-ATT-015)', () => {
  const r = DEFAULT_LATE_RULES;
  it('3 small lates are one absent day, 2 are none; leftovers are not rounded up', () => {
    expect(monthLate(days('small', 'small', 'small'), r)).toMatchObject({ smallLateCount: 3, smallLateAbsences: 1, lateDeductionDays: 1, lateAbsences: 1 });
    expect(monthLate(days('small', 'small'), r)).toMatchObject({ smallLateCount: 2, smallLateAbsences: 0, lateDeductionDays: 0, lateAbsences: 0 });
    expect(monthLate(days('small', 'small', 'small', 'small', 'small'), r).smallLateAbsences).toBe(1);
    expect(monthLate(days(...Array<LateKind>(6).fill('small')), r).smallLateAbsences).toBe(2);
  });
  it('1 big late is half a day, 2 are one, 3 are one and a half', () => {
    expect(monthLate(days('big'), r)).toMatchObject({ bigLateCount: 1, bigLateHalfDays: 1, bigLateAbsentDays: 0.5, lateDeductionDays: 0.5, lateAbsences: 0 });
    expect(monthLate(days('big', 'big'), r)).toMatchObject({ bigLateAbsentDays: 1, lateDeductionDays: 1, lateAbsences: 1 });
    expect(monthLate(days('big', 'big', 'big'), r)).toMatchObject({ bigLateAbsentDays: 1.5, lateDeductionDays: 1.5, lateAbsences: 1 });
  });
  it('mixed: small and big add up; on-time days count nothing', () => {
    expect(monthLate(days('none', 'small', 'big', 'small', 'small', 'big', 'big', 'none', 'small'), r)).toEqual({
      smallLateCount: 4,
      bigLateCount: 3,
      bigLateHalfDays: 3,
      smallLateAbsences: 1,
      bigLateAbsentDays: 1.5,
      lateDeductionDays: 2.5,
      manualHalfDays: 0,
      lateAbsences: 2,
    });
    expect(monthLate([], r)).toMatchObject({ smallLateCount: 0, lateDeductionDays: 0, lateAbsences: 0 });
  });
  it('0 small lates per absent turns the small deduction off', () => {
    expect(monthLate(days('small', 'small', 'small', 'big'), { ...r, smallLatesPerAbsent: 0 })).toMatchObject({ smallLateAbsences: 0, lateDeductionDays: 0.5 });
  });
  it('month reset: each month is counted on its own days only (2 + 2 small across two months is no absent day)', () => {
    expect(monthLate(days('small', 'small'), r).smallLateAbsences + monthLate(days('small', 'small'), r).smallLateAbsences).toBe(0);
  });
});
