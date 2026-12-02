/**
 * FR-ATT-015 (owner rule 2026-11-30, ADR-073; amends FR-ATT-012): small and big late. Pure, no I/O.
 *
 * Late minutes are counted from the shift start once the work-in is past the grace (ADR-043, see deriveDay).
 * small = late and under `bigLateAfterMin`; big = `bigLateAfterMin` or more and the day is a half duty day.
 * Per staff and Dhaka calendar month: every `smallLatesPerAbsent` small lates = 1 absent day (leftovers do not carry
 * over), every big late = half a day.
 */

export type LateKind = 'none' | 'small' | 'big';

export interface LateRules {
  /** Minutes from the shift start from which a late is big (default 120). */
  bigLateAfterMin: number;
  /** Small lates per absent day in a month; 0 turns the small-late deduction off (default 3). */
  smallLatesPerAbsent: number;
  /** A big late is a half duty day (default true). Off: there is no big tier, every late is small. */
  bigLateIsHalfDay: boolean;
}

export const DEFAULT_LATE_RULES: LateRules = { bigLateAfterMin: 120, smallLatesPerAbsent: 3, bigLateIsHalfDay: true };

/** `lateMin` as derived by deriveDay: 0 = not late (within the grace, no work-in, not a working day). */
export function lateKindOf(lateMin: number, rules: LateRules): LateKind {
  if (lateMin <= 0) return 'none';
  return rules.bigLateIsHalfDay && lateMin >= rules.bigLateAfterMin ? 'big' : 'small';
}

export interface MonthLate {
  smallLateCount: number;
  bigLateCount: number;
  bigLateHalfDays: number;
  smallLateAbsences: number;
  bigLateAbsentDays: number;
  lateDeductionDays: number;
  /**
   * FR-ATT-017 (1.60.0): days an admin set to half day (override); each is 0.5 day deducted like a big late, but it is
   * not a late, so it is outside `lateDeductionDays`.
   */
  manualHalfDays: number;
  /** Kept for clients before 1.55.0, which show whole days: floor(lateDeductionDays) (ADR-073). */
  lateAbsences: number;
}

/** The late deduction of one person's month from the late kinds of its days. */
export function monthLate(days: { lateKind: LateKind; halfDay: boolean }[], rules: LateRules): MonthLate {
  const smallLateCount = days.filter((d) => d.lateKind === 'small').length;
  const bigLateCount = days.filter((d) => d.lateKind === 'big').length;
  // A half day without a big late is an admin override (FR-ATT-017), counted apart.
  const bigLateHalfDays = days.filter((d) => d.halfDay && d.lateKind === 'big').length;
  const manualHalfDays = days.filter((d) => d.halfDay && d.lateKind !== 'big').length;
  const smallLateAbsences = rules.smallLatesPerAbsent > 0 ? Math.floor(smallLateCount / rules.smallLatesPerAbsent) : 0;
  // Halves are exact in binary floating point, so the sums below never drift.
  const bigLateAbsentDays = bigLateHalfDays * 0.5;
  const lateDeductionDays = smallLateAbsences + bigLateAbsentDays;
  return { smallLateCount, bigLateCount, bigLateHalfDays, smallLateAbsences, bigLateAbsentDays, lateDeductionDays, manualHalfDays, lateAbsences: Math.floor(lateDeductionDays) };
}
