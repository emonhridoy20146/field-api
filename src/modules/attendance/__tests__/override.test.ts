import { describe, expect, it } from 'vitest';
import { deriveDay, type DayInput } from '../domain/day.js';
import { monthLate, DEFAULT_LATE_RULES } from '../domain/late.js';
import { applyOverride, kindWithOverride, OVERRIDE_LABEL, OVERRIDE_STATUSES } from '../domain/override.js';
import { businessDate } from '../../../core/time/index.js';

// FR-ATT-017 (1.60.0, ADR-079): an admin override wins over the derived day for every count.
const at = (hhmm: string) => new Date(`2026-11-12T${hhmm}:00+06:00`);
const base: Omit<DayInput, 'events'> = {
  shiftStart: at('09:00'),
  shiftEnd: at('18:00'),
  lateGraceMin: 15,
  maxBreakMin: 60,
  kind: 'working',
  now: at('23:00'),
  closed: true,
};
const day = (inAt: string | null, outAt = '18:40', over: Partial<DayInput> = {}) =>
  deriveDay({
    ...base,
    ...over,
    events: inAt
      ? [
          { id: 'a', type: 'work_in', at: at(inAt) },
          { id: 'b', type: 'work_out', at: at(outAt) },
        ]
      : [],
  });

describe('applyOverride', () => {
  it('no override: the derived day, present when there is a work-in', () => {
    const d = day('09:40');
    expect(applyOverride(d, null)).toMatchObject({ status: 'late', lateMin: 40, lateKind: 'small', countedPresent: true });
    expect(applyOverride(day(null), null)).toMatchObject({ status: 'absent', countedPresent: false });
  });

  it('absent over a late check-in: absent, not present, no late, no half day, no overtime; flagged overridden', () => {
    const d = day('11:30', '19:30'); // big late + overtime
    expect(d).toMatchObject({ lateKind: 'big', halfDay: true });
    expect(d.overtimeMin).toBeGreaterThan(0);
    const o = applyOverride(d, 'absent');
    expect(o).toMatchObject({ status: 'absent', lateMin: 0, lateKind: 'none', halfDay: false, overtimeMin: 0, countedPresent: false });
    expect(o.flags).toContain('overridden');
    expect(o.flags).not.toContain('half_day');
    expect(o.flags).not.toContain('overtime');
  });

  it('present: present even without a work-in, the late is forgiven (OD-41)', () => {
    expect(applyOverride(day(null), 'present')).toMatchObject({ status: 'present', countedPresent: true, lateMin: 0 });
    expect(applyOverride(day('09:40'), 'present')).toMatchObject({ status: 'present', lateMin: 0, lateKind: 'none', halfDay: false });
  });

  it('half_day: present + halfDay, no late, flag half_day', () => {
    const o = applyOverride(day('11:30'), 'half_day');
    expect(o).toMatchObject({ status: 'present', halfDay: true, lateKind: 'none', lateMin: 0, countedPresent: true });
    expect(o.flags).toEqual(expect.arrayContaining(['half_day', 'overridden']));
  });

  it('leave / holiday / weekly off: derived with that kind (never late), status forced', () => {
    for (const s of ['leave', 'holiday', 'weekly_off'] as const) {
      const kind = kindWithOverride('working', s);
      expect(kind).toBe(s);
      const d = day('09:40', '18:40', { kind });
      expect(d.lateMin).toBe(0);
      expect(applyOverride(d, s)).toMatchObject({ status: s, lateMin: 0, lateKind: 'none', countedPresent: true });
      expect(applyOverride(day(null, '18:40', { kind }), s)).toMatchObject({ status: s, countedPresent: false });
    }
    // holiday / weekly off worked: every minute is overtime, as for a real off day (FR-ATT-011)
    expect(day('09:00', '13:00', { kind: kindWithOverride('working', 'holiday') }).overtimeMin).toBe(240);
    expect(kindWithOverride('holiday', 'absent')).toBe('holiday');
    expect(kindWithOverride('working', null)).toBe('working');
  });

  it('month counts follow: absent removes a small late, half day is counted apart from late deductions', () => {
    const late = applyOverride(day('09:40'), null);
    const days = [late, late, late].map((d) => ({ lateKind: d.lateKind, halfDay: d.halfDay }));
    expect(monthLate(days, DEFAULT_LATE_RULES)).toMatchObject({ smallLateCount: 3, lateDeductionDays: 1, manualHalfDays: 0 });
    const absent = applyOverride(day('09:40'), 'absent');
    const half = applyOverride(day('09:40'), 'half_day');
    const after = [late, late, absent, half].map((d) => ({ lateKind: d.lateKind, halfDay: d.halfDay }));
    expect(monthLate(after, DEFAULT_LATE_RULES)).toMatchObject({ smallLateCount: 2, smallLateAbsences: 0, bigLateHalfDays: 0, lateDeductionDays: 0, manualHalfDays: 1 });
  });

  it('every status has a Bengali and English label, auto too', () => {
    for (const s of [...OVERRIDE_STATUSES, 'auto' as const]) expect(OVERRIDE_LABEL[s].bn.length).toBeGreaterThan(0);
  });

  it('the date of an override is the Dhaka business date (18:00 UTC = Dhaka midnight)', () => {
    expect(businessDate(new Date('2026-11-12T17:59:00Z'))).toBe('2026-11-12');
    expect(businessDate(new Date('2026-11-12T18:00:00Z'))).toBe('2026-11-13');
  });
});
