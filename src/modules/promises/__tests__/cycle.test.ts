import { describe, expect, it } from 'vitest';
import { businessDate } from '../../../core/time/index.js';
import { dhakaClock } from '../../../../test/helpers/clock.js';
import { cycleOf, latestPromise, monthCounters, type CyclePromise } from '../domain/cycle.js';

// FR-PRM-007 (ADR-072): the customer's promise cycle from the latest promise that is not cancelled or superseded.
let seq = 0;
const p = (over: Partial<CyclePromise> = {}): CyclePromise => {
  seq++;
  return {
    id: `p${String(seq).padStart(3, '0')}`,
    status: 'open',
    createdDate: '2026-11-10',
    promisedDate: '2026-11-12',
    promisedAmountPoisha: 100_000,
    paidTowardsPoisha: 0,
    createdBy: 'u1',
    createdAt: new Date(`${over.createdDate ?? '2026-11-10'}T06:00:00Z`),
    ...over,
  };
};
const pay = (date: string, amountPoisha = 50_000) => ({ date, amountPoisha });

describe('cycleOf', () => {
  it('none without a promise, or when every promise was cancelled / superseded', () => {
    expect(cycleOf([], [])).toMatchObject({ state: 'none', latest: null, breakCount: 0, paidAfterLatestPromise: false });
    expect(cycleOf([p({ status: 'cancelled' }), p({ status: 'superseded' })], [pay('2026-11-12')]).state).toBe('none');
  });

  it('open while the latest promise is not judged; paidAfterLatestPromise tells a payment after it apart', () => {
    const open = p({ createdDate: '2026-11-20', promisedDate: '2026-11-25' });
    expect(cycleOf([open], [pay('2026-11-05')])).toMatchObject({ state: 'open', paidAfterLatestPromise: false, brokenDate: null, resolvedBy: null });
    expect(cycleOf([open], [pay('2026-11-20')])).toMatchObject({ state: 'open', paidAfterLatestPromise: true });
  });

  it('broken with nothing paid since the promised date; any payment on or after it resolves', () => {
    const b = p({ status: 'broken', promisedDate: '2026-11-12' });
    expect(cycleOf([b], [pay('2026-11-01')])).toMatchObject({ state: 'broken', brokenDate: '2026-11-12', breakCount: 1 });
    expect(cycleOf([b], [pay('2026-11-14', 1)])).toMatchObject({ state: 'resolved', resolvedBy: 'paid', brokenDate: null });
    // a zero amount is no payment
    expect(cycleOf([b], [pay('2026-11-14', 0)]).state).toBe('broken');
  });

  it('partial stays on the list until the payments since the promise reach the promised amount', () => {
    const part = p({ status: 'partially_kept', createdDate: '2026-11-10', promisedDate: '2026-11-12', paidTowardsPoisha: 40_000 });
    const before = [pay('2026-11-11', 40_000)];
    expect(cycleOf([part], before)).toMatchObject({ state: 'partial', brokenDate: '2026-11-12', breakCount: 1 });
    expect(cycleOf([part], [...before, pay('2026-11-15', 30_000)]).state).toBe('partial');
    expect(cycleOf([part], [...before, pay('2026-11-15', 60_000)])).toMatchObject({ state: 'resolved', resolvedBy: 'paid' });
    // money paid before the promise was made does not count towards it
    expect(cycleOf([part], [pay('2026-11-01', 500_000), ...before]).state).toBe('partial');
  });

  it('kept resolves', () => {
    expect(cycleOf([p({ status: 'kept' })], [])).toMatchObject({ state: 'resolved', resolvedBy: 'kept' });
  });

  it('several cycles in one month: a new promise reopens, breaking it again puts the customer back', () => {
    const first = p({ status: 'broken', createdDate: '2026-11-02', promisedDate: '2026-11-05' });
    const second = p({ status: 'open', createdDate: '2026-11-08', promisedDate: '2026-11-12' });
    expect(cycleOf([first, second], []).state).toBe('open');
    const secondBroken = { ...second, status: 'broken' };
    expect(cycleOf([first, secondBroken], [])).toMatchObject({ state: 'broken', brokenDate: '2026-11-12', breakCount: 2 });
    // the payment after the first break came before the second promise's date: the second break still stands
    expect(cycleOf([first, secondBroken], [pay('2026-11-06')]).state).toBe('broken');
    const third = p({ status: 'kept', createdDate: '2026-11-14', promisedDate: '2026-11-16' });
    expect(cycleOf([first, secondBroken, third], [])).toMatchObject({ state: 'resolved', resolvedBy: 'kept', breakCount: 2 });
  });

  it('a cancelled newest promise falls back to the one before it', () => {
    const b = p({ status: 'broken', createdDate: '2026-11-02', promisedDate: '2026-11-05' });
    const c = p({ status: 'cancelled', createdDate: '2026-11-08', promisedDate: '2026-11-12' });
    expect(cycleOf([b, c], []).state).toBe('broken');
  });

  it('carries over across months: broken in November stays broken in December until paid or promised again', () => {
    const nov = p({ status: 'broken', createdDate: '2026-11-25', promisedDate: '2026-11-28' });
    expect(cycleOf([nov], [])).toMatchObject({ state: 'broken', brokenDate: '2026-11-28' });
    expect(cycleOf([nov], [pay('2026-12-03')]).state).toBe('resolved');
    expect(cycleOf([nov, p({ createdDate: '2026-12-02', promisedDate: '2026-12-06' })], []).state).toBe('open');
  });

  it('latestPromise breaks a same-millisecond tie by id', () => {
    const at = new Date('2026-11-10T06:00:00Z');
    const a = p({ id: 'a', createdAt: at });
    const b = p({ id: 'b', createdAt: at });
    expect(latestPromise([b, a])!.id).toBe('b');
  });
});

describe('monthCounters', () => {
  const rows = [
    { status: 'kept', createdDate: '2026-11-01', promisedDate: '2026-11-03' },
    { status: 'partially_kept', createdDate: '2026-11-04', promisedDate: '2026-11-06' },
    { status: 'broken', createdDate: '2026-11-07', promisedDate: '2026-11-09' },
    { status: 'cancelled', createdDate: '2026-11-10', promisedDate: '2026-11-12' },
    { status: 'open', createdDate: '2026-11-29', promisedDate: '2026-12-01' },
    { status: 'broken', createdDate: '2026-10-29', promisedDate: '2026-11-01' },
  ];
  it('counts made by creation and kept / partial / broken by promised date', () => {
    expect(monthCounters(rows, '2026-11')).toEqual({ month: '2026-11', made: 4, kept: 1, partial: 1, broken: 2 });
    expect(monthCounters(rows, '2026-12')).toEqual({ month: '2026-12', made: 0, kept: 0, partial: 0, broken: 0 });
  });

  it('Dhaka midnight (18:00 UTC) decides the month and the payment day', () => {
    const before = businessDate(dhakaClock('2026-11-30T23:59').now()); // 17:59 UTC
    const after = businessDate(dhakaClock('2026-12-01T00:00').now()); // 18:00 UTC on Nov 30
    expect([before, after]).toEqual(['2026-11-30', '2026-12-01']);
    expect(monthCounters(rows, before.slice(0, 7)).made).toBe(4);
    expect(monthCounters(rows, after.slice(0, 7)).made).toBe(0);
    // a promise for Nov 30 broken: a payment just before Dhaka midnight is on its date (resolves), so is one just after
    const b = p({ status: 'broken', createdDate: '2026-11-28', promisedDate: '2026-11-30' });
    expect(cycleOf([b], [pay(before)]).state).toBe('resolved');
    expect(cycleOf([b], [pay(after)]).state).toBe('resolved');
    // a payment the day before the promised date was already judged (not after it)
    expect(cycleOf([b], [pay('2026-11-29')]).state).toBe('broken');
  });
});
