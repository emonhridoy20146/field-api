import { describe, expect, it } from 'vitest';
import { cleanWeekdays, expectedToDatePct, isFresh, isMonth, monthOf, monthRange, offDayPlanWindow, pushVerdict } from '../domain/rules.js';

const dhaka = (local: string) => new Date(`${local}+06:00`);

describe('off-day plan window (FR-HR-003)', () => {
  const date = '2026-11-20';
  it('opens 00:00 Dhaka two days before, closes 12:00 Dhaka on the day', () => {
    const w = offDayPlanWindow(date, dhaka('2026-11-19T09:00:00'));
    expect(w.opensAt.toISOString()).toBe('2026-11-17T18:00:00.000Z');
    expect(w.closesAt.toISOString()).toBe('2026-11-20T06:00:00.000Z');
    expect(w.open).toBe(true);
  });
  it('across 18:00 UTC = Dhaka midnight: 17:59:59 UTC is still closed, 18:00 UTC open', () => {
    expect(offDayPlanWindow(date, new Date('2026-11-17T17:59:59Z')).open).toBe(false);
    expect(offDayPlanWindow(date, new Date('2026-11-17T18:00:00Z')).open).toBe(true);
  });
  it('11:59 Dhaka on the day open, 12:00 closed, the next day closed', () => {
    expect(offDayPlanWindow(date, dhaka('2026-11-20T11:59:00')).open).toBe(true);
    expect(offDayPlanWindow(date, dhaka('2026-11-20T12:00:00')).open).toBe(false);
    expect(offDayPlanWindow(date, dhaka('2026-11-21T08:00:00')).open).toBe(false);
  });
  it('a bad date throws', () => {
    expect(() => offDayPlanWindow('2026-13-01', new Date())).toThrow();
  });
});

describe('months', () => {
  it('validates and spans months, leap February too', () => {
    expect(isMonth('2026-11')).toBe(true);
    expect(isMonth('2026-13')).toBe(false);
    expect(isMonth('26-11')).toBe(false);
    expect(monthRange('2026-11')).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(monthRange('2028-02')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(monthOf('2026-12-31')).toBe('2026-12');
  });
});

describe('small rules', () => {
  it('cache freshness', () => {
    const t = new Date('2026-11-15T04:00:00Z');
    expect(isFresh(new Date('2026-11-15T03:51:00Z'), t, 10)).toBe(true);
    expect(isFresh(new Date('2026-11-15T03:50:00Z'), t, 10)).toBe(false);
  });
  it('weekly offs cleaned and sorted', () => {
    expect(cleanWeekdays([6, 5, 5, 7, -1, 1.5, 0])).toEqual([0, 5, 6]);
  });
  it('push verdicts: ok and refused end, transient retries, auth and not-enabled wait an hour', () => {
    expect(pushVerdict({ kind: 'ok' })).toEqual({ done: true, status: 'sent' });
    expect(pushVerdict({ kind: 'rejected' })).toEqual({ done: true, status: 'rejected' });
    expect(pushVerdict({ kind: 'transient', error: 'ERP 503' })).toEqual({ done: false, error: 'ERP 503' });
    expect(pushVerdict({ kind: 'transient', error: 'rate', retryAfterSec: 30 })).toEqual({ done: false, error: 'rate', delaySec: 30 });
    expect(pushVerdict({ kind: 'fatal', code: 'AUTH', error: 'x' })).toEqual({ done: false, delaySec: 3600, error: 'AUTH: x' });
  });
});

describe('expectedToDatePct (1.62.0, FR-HR-012)', () => {
  it('share of the month gone by today; a past month is 100, a future one 0', () => {
    expect(expectedToDatePct('2026-11', '2026-11-15')).toBe(50);
    expect(expectedToDatePct('2026-11', '2026-11-01')).toBe(3.3);
    expect(expectedToDatePct('2026-11', '2026-11-30')).toBe(100);
    expect(expectedToDatePct('2026-02', '2026-02-14')).toBe(50);
    expect(expectedToDatePct('2026-10', '2026-11-15')).toBe(100);
    expect(expectedToDatePct('2026-12', '2026-11-15')).toBe(0);
  });
});
