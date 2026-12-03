import { describe, expect, it } from 'vitest';
import { belongsTo, monthsOf, outcomeWindow, samePlan } from '../domain/history.js';

const p = (over: Partial<Parameters<typeof outcomeWindow>[0]> = {}) => ({ erpPlanId: 'P1', status: 'open', createdDate: '2026-11-10', promisedDate: '2026-11-15', closedDate: null, ...over });

describe('promise history (FR-PRM-009)', () => {
  it('window runs from the day made to the day closed, or today while open', () => {
    expect(outcomeWindow(p(), '2026-11-20')).toEqual({ from: '2026-11-10', to: '2026-11-20' });
    expect(outcomeWindow(p({ status: 'broken', closedDate: '2026-11-16' }), '2026-11-20')).toEqual({ from: '2026-11-10', to: '2026-11-16' });
    // a closed date before the day made (clock skew) never makes an empty window
    expect(outcomeWindow(p({ closedDate: '2026-11-09' }), '2026-11-20')).toEqual({ from: '2026-11-10', to: '2026-11-10' });
  });

  it('plan rule: no plan on either side matches', () => {
    expect(samePlan('P1', 'P1')).toBe(true);
    expect(samePlan('P1', 'P2')).toBe(false);
    expect(samePlan(null, 'P2')).toBe(true);
    expect(samePlan('P1', null)).toBe(true);
  });

  it('picks payments in the window on the same plan', () => {
    const rows = [
      { id: 'a', date: '2026-11-09', erpPlanId: 'P1' }, // before it was made
      { id: 'b', date: '2026-11-10', erpPlanId: 'P1' },
      { id: 'c', date: '2026-11-12', erpPlanId: 'P2' }, // other invoice
      { id: 'd', date: '2026-11-16', erpPlanId: null },
      { id: 'e', date: '2026-11-17', erpPlanId: 'P1' }, // after it closed
    ];
    expect(belongsTo(p({ status: 'kept', closedDate: '2026-11-16' }), rows, '2026-11-20').map((r) => r.id)).toEqual(['b', 'd']);
    expect(belongsTo(p({ erpPlanId: null }), rows, '2026-11-20').map((r) => r.id)).toEqual(['b', 'c', 'd', 'e']);
  });

  it('month counters for every month touched, newest first', () => {
    const m = monthsOf([
      { status: 'broken', createdDate: '2026-10-28', promisedDate: '2026-11-02' },
      { status: 'kept', createdDate: '2026-11-05', promisedDate: '2026-11-08' },
      { status: 'partially_kept', createdDate: '2026-11-20', promisedDate: '2026-11-25' },
      { status: 'cancelled', createdDate: '2026-11-21', promisedDate: '2026-12-01' },
    ]);
    expect(m).toEqual([
      { month: '2026-12', made: 0, kept: 0, partial: 0, broken: 0 },
      { month: '2026-11', made: 2, kept: 1, partial: 1, broken: 1 },
      { month: '2026-10', made: 1, kept: 0, partial: 0, broken: 0 },
    ]);
  });
});
