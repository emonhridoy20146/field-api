/**
 * Pure promise-cycle rules (FR-PRM-007, ADR-072). Where a customer stands with promises, from the latest promise
 * that is not cancelled or superseded, in any month. Dates are Dhaka business dates (YYYY-MM-DD).
 */

export type CycleState = 'none' | 'open' | 'broken' | 'partial' | 'resolved';
export type ResolvedBy = 'kept' | 'paid';

export interface CyclePromise {
  id: string;
  status: string;
  createdDate: string;
  promisedDate: string;
  promisedAmountPoisha: number;
  paidTowardsPoisha: number;
  createdBy: string;
  /** 1.64.0: the customer's assignee when the promise was made (Promise.ownerId); absent on hand-made test rows. */
  ownerId?: string;
  createdAt: Date;
}

/**
 * A payment that counts for the cycle: an ERP payment (not removed, not to a returned invoice) or a field collection
 * the ERP does not have yet. The caller leaves out everything else, so the two sources never hold the same money.
 */
export interface CyclePayment {
  date: string;
  amountPoisha: number;
}

export interface Cycle {
  state: CycleState;
  resolvedBy: ResolvedBy | null;
  brokenDate: string | null;
  breakCount: number;
  paidAfterLatestPromise: boolean;
  latest: CyclePromise | null;
}

export const BAD_ENDINGS = ['broken', 'partially_kept'];
const IGNORED = ['cancelled', 'superseded'];

/** Newest by creation time (then id, for promises made in the same millisecond). */
export function latestPromise<P extends CyclePromise>(promises: P[]): P | null {
  let best: P | null = null;
  for (const p of promises) {
    if (IGNORED.includes(p.status)) continue;
    if (!best || p.createdAt > best.createdAt || (p.createdAt.getTime() === best.createdAt.getTime() && p.id > best.id)) best = p;
  }
  return best;
}

/**
 * The cycle state. `broken` is resolved by any payment dated on or after the promised date (the nightly judgement
 * already counted everything up to then, so a payment seen now arrived after it). `partial` is resolved once the
 * payments since the promise was made reach the promised amount. Only the state is derived here: no sum is stored
 * or shown as a balance (CLAUDE.md §2.1).
 */
export function cycleOf(promises: CyclePromise[], payments: CyclePayment[]): Cycle {
  const breakCount = promises.filter((p) => BAD_ENDINGS.includes(p.status)).length;
  const latest = latestPromise(promises);
  const base = { breakCount, latest, resolvedBy: null, brokenDate: null };
  if (!latest) return { ...base, state: 'none', paidAfterLatestPromise: false };
  const counted = payments.filter((p) => p.amountPoisha > 0);
  const paidAfterLatestPromise = counted.some((p) => p.date >= latest.createdDate);
  const withPaid = { ...base, paidAfterLatestPromise };
  switch (latest.status) {
    case 'kept':
      return { ...withPaid, state: 'resolved', resolvedBy: 'kept' };
    case 'broken':
      return counted.some((p) => p.date >= latest.promisedDate)
        ? { ...withPaid, state: 'resolved', resolvedBy: 'paid' }
        : { ...withPaid, state: 'broken', brokenDate: latest.promisedDate };
    case 'partially_kept': {
      const since = counted.filter((p) => p.date >= latest.createdDate).reduce((t, p) => t + p.amountPoisha, 0);
      return since >= latest.promisedAmountPoisha
        ? { ...withPaid, state: 'resolved', resolvedBy: 'paid' }
        : { ...withPaid, state: 'partial', brokenDate: latest.promisedDate };
    }
    default:
      return { ...withPaid, state: 'open' };
  }
}

export interface MonthCounters {
  month: string;
  made: number;
  kept: number;
  partial: number;
  broken: number;
}

/**
 * Promises of one Dhaka month (`YYYY-MM`): `made` = created in it (cancelled ones not counted, as activity.promisesMade);
 * `kept` / `partial` / `broken` = promises due in it that ended that way (kept in full and partly kept apart).
 */
export function monthCounters(promises: Pick<CyclePromise, 'status' | 'createdDate' | 'promisedDate'>[], month: string): MonthCounters {
  const out: MonthCounters = { month, made: 0, kept: 0, partial: 0, broken: 0 };
  for (const p of promises) {
    if (p.createdDate.startsWith(month) && p.status !== 'cancelled') out.made++;
    if (!p.promisedDate.startsWith(month)) continue;
    if (p.status === 'kept') out.kept++;
    else if (p.status === 'partially_kept') out.partial++;
    else if (p.status === 'broken') out.broken++;
  }
  return out;
}
