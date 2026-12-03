/**
 * Pure promise-history rules (FR-PRM-009, contract 1.64.0): which payments belong to a promise's outcome, and the
 * per-month counters of a customer's whole history. Dates are Dhaka business dates (YYYY-MM-DD). Display only: the
 * sums here are never shown as a balance (CLAUDE.md §2.1).
 */
import { monthCounters, type MonthCounters } from './cycle.js';

export interface HistoryPromise {
  erpPlanId: string | null;
  status: string;
  createdDate: string;
  promisedDate: string;
  /** Dhaka date the promise was closed (kept, broken, superseded, cancelled); null while open. */
  closedDate: string | null;
}

export interface DatedOnPlan {
  date: string;
  erpPlanId: string | null;
}

/**
 * The days whose payments belong to a promise: from the day it was made to the day it was closed (today while open).
 * The same window the nightly judgement and `paidTowardsPoisha` use (ERP payments from the day it was made).
 */
export function outcomeWindow(p: HistoryPromise, today: string): { from: string; to: string } {
  const to = p.closedDate ?? today;
  return { from: p.createdDate, to: to < p.createdDate ? p.createdDate : to };
}

/**
 * Same plan rule as promise evaluation (erpPaidBetween): a promise without a plan counts every payment of the
 * customer, a payment without a plan counts for every promise.
 */
export const samePlan = (promisePlan: string | null, paymentPlan: string | null) => !promisePlan || !paymentPlan || promisePlan === paymentPlan;

export function belongsTo<T extends DatedOnPlan>(p: HistoryPromise, rows: T[], today: string): T[] {
  const w = outcomeWindow(p, today);
  return rows.filter((r) => r.date >= w.from && r.date <= w.to && samePlan(p.erpPlanId, r.erpPlanId));
}

/** Counters for every Dhaka month a promise was made or fell due in, newest month first. */
export function monthsOf(promises: Pick<HistoryPromise, 'status' | 'createdDate' | 'promisedDate'>[]): MonthCounters[] {
  const months = new Set<string>();
  for (const p of promises) {
    months.add(p.createdDate.slice(0, 7));
    months.add(p.promisedDate.slice(0, 7));
  }
  return [...months]
    .sort()
    .reverse()
    .map((m) => monthCounters(promises, m));
}
