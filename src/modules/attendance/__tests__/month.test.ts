import { describe, expect, it } from 'vitest';
import { datesOf, upcomingRange } from '../domain/month.js';
import { businessDate } from '../../../core/time/index.js';

describe('dates still to come in a month (FR-ATT-019)', () => {
  it('a past month has none, the current month starts the day after today, a future month is whole', () => {
    expect(upcomingRange('2026-11-01', '2026-11-30', '2026-12-09')).toBeNull();
    expect(upcomingRange('2026-12-01', '2026-12-31', '2026-12-09')).toEqual({ from: '2026-12-10', to: '2026-12-31' });
    expect(upcomingRange('2027-01-01', '2027-01-31', '2026-12-09')).toEqual({ from: '2027-01-01', to: '2027-01-31' });
  });
  it('the last day of the month has nothing to come; month and year ends roll over', () => {
    expect(upcomingRange('2026-12-01', '2026-12-31', '2026-12-31')).toBeNull();
    expect(upcomingRange('2026-12-01', '2026-12-31', '2026-12-30')).toEqual({ from: '2026-12-31', to: '2026-12-31' });
    expect(datesOf(upcomingRange('2027-02-01', '2027-02-28', '2027-02-26'))).toEqual(['2027-02-27', '2027-02-28']);
  });
  it('Dhaka midnight (18:00 UTC) moves today out of the upcoming dates', () => {
    const before = businessDate(new Date('2026-12-09T17:59:59Z')); // 23:59:59 Dhaka on the 9th
    const after = businessDate(new Date('2026-12-09T18:00:00Z')); // 00:00 Dhaka on the 10th
    expect(datesOf(upcomingRange('2026-12-01', '2026-12-31', before))[0]).toBe('2026-12-10');
    expect(datesOf(upcomingRange('2026-12-01', '2026-12-31', after))[0]).toBe('2026-12-11');
    expect(datesOf(upcomingRange('2026-12-01', '2026-12-31', after))).toHaveLength(21);
  });
  it('datesOf lists an inclusive range and nothing for null', () => {
    expect(datesOf({ from: '2026-12-30', to: '2027-01-02' })).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
    expect(datesOf(null)).toEqual([]);
  });
});
