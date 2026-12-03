/**
 * 1.59.0 (FR-HR-001..006, ADR-077): pure rules of the hr module. No I/O, no clock: the caller passes `now`.
 */
import { addDays, dhakaInstant, isIsoDate, startOfBusinessDay } from '../../../core/time/index.js';

/** A Dhaka calendar month "YYYY-MM". */
export function isMonth(v: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
}

/** First and last date of a month (the caller validated it). */
export function monthRange(month: string): { from: string; to: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return { from: `${month}-01`, to: `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}` };
}

/** The month of a date "YYYY-MM-DD". */
export const monthOf = (date: string): string => date.slice(0, 7);

/** Days before the off day on which the plan can first be set (FR-HR-003). */
export const OFF_DAY_PLAN_OPENS_DAYS_BEFORE = 2;
/** Dhaka time of day on the off day itself after which the plan is final. */
export const OFF_DAY_PLAN_CLOSES_AT = '12:00';

/**
 * FR-HR-003: a staff member sets their plan for an off day from 00:00 Dhaka two days before it until 12:00 Dhaka on
 * the day. Returns the window and whether `now` is inside it.
 */
export function offDayPlanWindow(date: string, now: Date): { opensAt: Date; closesAt: Date; open: boolean } {
  if (!isIsoDate(date)) throw new Error(`bad date ${date}`);
  const opensAt = startOfBusinessDay(addDays(date, -OFF_DAY_PLAN_OPENS_DAYS_BEFORE));
  const closesAt = dhakaInstant(date, OFF_DAY_PLAN_CLOSES_AT);
  return { opensAt, closesAt, open: now.getTime() >= opensAt.getTime() && now.getTime() < closesAt.getTime() };
}

/** A cache entry is fresh while younger than `ttlMin`. */
export function isFresh(erpFetchedAt: Date, now: Date, ttlMin: number): boolean {
  return now.getTime() - erpFetchedAt.getTime() < ttlMin * 60_000;
}

/** Weekly off days: 0 = Sunday … 6 = Saturday, no repeats, sorted. */
export function cleanWeekdays(days: number[]): number[] {
  return [...new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
}

/** What the outbox does after an ERP HR write answer (FR-HR-001). */
export type PushVerdict = { done: true; status: 'sent' | 'rejected' } | { done: false; delaySec?: number; error: string };

export function pushVerdict(
  r: { kind: 'ok' } | { kind: 'rejected' } | { kind: 'transient'; error: string; retryAfterSec?: number } | { kind: 'fatal'; error: string; code: string },
): PushVerdict {
  if (r.kind === 'ok') return { done: true, status: 'sent' };
  if (r.kind === 'rejected') return { done: true, status: 'rejected' };
  if (r.kind === 'transient') return { done: false, error: r.error, ...(r.retryAfterSec ? { delaySec: r.retryAfterSec } : {}) };
  // AUTH (no field-api.hr-write) or NOT_ENABLED (ERP flag off): the owner has to act; try again in an hour, the
  // outbox gives up after 24 h and the event is listed as failed.
  return { done: false, delaySec: 3600, error: `${r.code}: ${r.error}` };
}

/** How far through the month today is, in percent: a past month 100, a future one 0 (the "expected by today" marker). */
export function expectedToDatePct(month: string, today: string): number {
  const { from, to } = monthRange(month);
  if (today < from) return 0;
  if (today >= to) return 100;
  const days = Number(to.slice(8, 10));
  return Math.round((Number(today.slice(8, 10)) / days) * 1000) / 10;
}

