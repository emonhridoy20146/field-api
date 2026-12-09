import { addDays } from '../../../core/time/index.js';

/**
 * FR-ATT-019 (1.79.0): which dates of a month are still to come for someone whose Dhaka business date is `today`.
 * Past days and today are attendance days (derived from events); the dates after today are listed with what kind of
 * day they will be (working, weekly off, holiday, approved leave), so the staff app can show the whole month.
 * Returns the inclusive range, or null when nothing of the month is still to come.
 */
export function upcomingRange(from: string, to: string, today: string): { from: string; to: string } | null {
  const start = from > today ? from : addDays(today, 1);
  return start <= to ? { from: start, to } : null;
}

/** The dates of an inclusive YYYY-MM-DD range, oldest first. */
export function datesOf(range: { from: string; to: string } | null): string[] {
  const out: string[] = [];
  if (!range) return out;
  for (let d = range.from; d <= range.to; d = addDays(d, 1)) out.push(d);
  return out;
}
