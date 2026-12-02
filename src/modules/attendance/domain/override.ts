/**
 * FR-ATT-017 (1.60.0, ADR-079): an admin overrides the status of one staff member's day. Pure rules, no I/O.
 *
 * The events (punches, photos, places) stay untouched as evidence; only the derived day changes, and the override wins
 * over the computed status for every count (present / absent, late counters, month summary, dashboard, performance).
 */
import type { DayKind, DayResult, DayStatus } from './day.js';

export const OVERRIDE_STATUSES = ['absent', 'present', 'half_day', 'leave', 'holiday', 'weekly_off'] as const;
export type OverrideStatus = (typeof OVERRIDE_STATUSES)[number];
/** What an admin may send: a status, or `auto` to remove the override (the day is derived from its events again). */
export type OverrideInput = OverrideStatus | 'auto';

/**
 * The day kind the events are derived with. Leave, holiday and weekly off change the kind, so the existing rules of
 * such days apply unchanged (never late; work on a holiday or weekly off day is overtime, FR-ATT-011).
 */
export function kindWithOverride(kind: DayKind, o: OverrideStatus | null): DayKind {
  return o === 'leave' || o === 'holiday' || o === 'weekly_off' ? o : kind;
}

type Derived = Pick<DayResult, 'status' | 'firstIn' | 'lateMin' | 'lateKind' | 'halfDay' | 'overtimeMin' | 'flags'>;

export interface OverriddenDay {
  status: DayStatus;
  lateMin: number;
  lateKind: DayResult['lateKind'];
  halfDay: boolean;
  overtimeMin: number;
  flags: string[];
  /** Counts as a present day (month summary, dashboard, performance). */
  countedPresent: boolean;
}

const without = (flags: string[], ...drop: string[]) => flags.filter((f) => !drop.includes(f));

/**
 * The day after the override. Without one: the derived day, present when there is a work-in. With one:
 * - absent: absent, not present, no late, no half day, no overtime (the punches stay visible as evidence);
 * - present: present (even without a work-in), no late, no half day (the admin's word is final; OD-41);
 * - half_day: present, a half duty day (0.5 day deducted, `manualHalfDays`), no late;
 * - leave / holiday / weekly_off: that status; derived with that day kind, so never late (see kindWithOverride).
 */
export function applyOverride(d: Derived, o: OverrideStatus | null): OverriddenDay {
  const flags = [...d.flags];
  if (!o) return { status: d.status, lateMin: d.lateMin, lateKind: d.lateKind, halfDay: d.halfDay, overtimeMin: d.overtimeMin, flags, countedPresent: d.firstIn !== null };
  const noLate = { lateMin: 0, lateKind: 'none' as const };
  const marked = [...without(flags, 'half_day'), 'overridden'];
  if (o === 'absent') return { status: 'absent', ...noLate, halfDay: false, overtimeMin: 0, flags: without(marked, 'overtime'), countedPresent: false };
  if (o === 'present') return { status: 'present', ...noLate, halfDay: false, overtimeMin: d.overtimeMin, flags: marked, countedPresent: true };
  if (o === 'half_day') return { status: 'present', ...noLate, halfDay: true, overtimeMin: d.overtimeMin, flags: [...marked, 'half_day'], countedPresent: true };
  // leave / holiday / weekly_off: already derived with that kind (no late); worked anyway → present, as for such days.
  return { status: o, ...noLate, halfDay: false, overtimeMin: d.overtimeMin, flags: marked, countedPresent: d.firstIn !== null };
}

/** Bengali label of a status for the staff notification. */
export const OVERRIDE_LABEL: Record<OverrideInput, { bn: string; en: string }> = {
  absent: { bn: 'অনুপস্থিত', en: 'absent' },
  present: { bn: 'উপস্থিত', en: 'present' },
  half_day: { bn: 'হাফ ডে', en: 'half day' },
  leave: { bn: 'ছুটি', en: 'leave' },
  holiday: { bn: 'সরকারি ছুটি', en: 'holiday' },
  weekly_off: { bn: 'সাপ্তাহিক ছুটি', en: 'weekly off' },
  auto: { bn: 'স্বাভাবিক (অ্যাপের হিসাব)', en: 'normal (as recorded by the app)' },
};
