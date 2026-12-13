import { describe, expect, it } from 'vitest';
import { addRow, emptyBuckets, moneyDay, sumBuckets, type MoneyRow } from '../domain/money-day.js';

const row = (o: Partial<MoneyRow>): MoneyRow => ({ collectorId: 'u1', branchId: 'b1', amountPoisha: 100, method: 'cash', status: 'received', depositId: null, notCounted: null, ...o });

describe('money-day buckets (D3)', () => {
  it('puts each counted row in one hand-in bucket and one ERP state; not-counted rows only in notCounted', () => {
    const b = emptyBuckets();
    addRow(b, row({}));
    addRow(b, row({ method: 'bkash', status: 'posted', depositId: 'd1', amountPoisha: 50 }));
    addRow(b, row({ status: 'conflict', depositId: 'd1', amountPoisha: 30 }));
    addRow(b, row({ status: 'posting_failed', amountPoisha: 20 }));
    addRow(b, row({ status: 'resolved_posted', depositId: 'd2', amountPoisha: 10 }));
    addRow(b, row({ status: 'posting', amountPoisha: 5 }));
    addRow(b, row({ status: 'posted', notCounted: 'reversed_in_erp', amountPoisha: 999 }));
    expect(b.collected).toEqual({ cashPoisha: 165, nonCashPoisha: 50, count: 6 });
    expect(b.notCounted).toEqual({ poisha: 999, count: 1 });
    expect(b.handedIn).toEqual({ poisha: 90, count: 3 });
    expect(b.notHandedIn).toEqual({ poisha: 125, count: 3 });
    expect(b.erp).toEqual({ posted: { poisha: 60, count: 2 }, waiting: { poisha: 105, count: 2 }, problem: { poisha: 50, count: 2 } });
  });

  it('groups by branch and collector and sums totals', () => {
    const g = moneyDay([row({}), row({ collectorId: 'u2' }), row({ branchId: 'b2' })]);
    expect(g.get('b1')!.buckets.collected.count).toBe(2);
    expect(g.get('b1')!.collectors.size).toBe(2);
    expect(g.get('b2')!.collectors.get('u1')!.collected.cashPoisha).toBe(100);
    const t = sumBuckets([...g.values()].map((x) => x.buckets));
    expect(t.collected).toEqual({ cashPoisha: 300, nonCashPoisha: 0, count: 3 });
    expect(t.erp.waiting).toEqual({ poisha: 300, count: 3 });
  });
});
