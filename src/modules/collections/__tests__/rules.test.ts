import { describe, expect, it } from 'vitest';
import { checkReceipt, checkTxnRef, choosePlan, computeFlags, DEFAULT_TXN_PATTERNS, formatReceipt, normalizeTxnRef, resolutionHintOf, stageOf } from '../domain/rules.js';

const t = (s: string) => new Date(s);
const base = { distanceToPinM: 40, geofenceM: 300, mock: false, recordedAt: t('2026-11-15T05:00:00Z'), deviceTime: t('2026-11-15T05:00:10Z'), receivedAt: t('2026-11-15T05:10:00Z'), duplicateTxnRef: false, collectorIsAssignee: true };

describe('collection rules', () => {
  it('txn refs: required for mobile, pattern checked after normalizing', () => {
    expect(checkTxnRef('cash', null, DEFAULT_TXN_PATTERNS)).toBeNull();
    expect(checkTxnRef('bkash', null, DEFAULT_TXN_PATTERNS)).toMatch(/required/);
    expect(checkTxnRef('bkash', normalizeTxnRef(' ab12cd34ef '), DEFAULT_TXN_PATTERNS)).toBeNull();
    expect(checkTxnRef('bkash', 'AB12', DEFAULT_TXN_PATTERNS)).toMatch(/format/);
  });
  it('receipt format and prefix', () => {
    expect(formatReceipt('BRL01-FS014', '261115', 7)).toBe('BRL01-FS014-261115-0007');
    expect(checkReceipt('BRL01-FS014-261115-0007', 'BRL01-FS014')).toBeNull();
    expect(checkReceipt('BRL01-FS015-261115-0007', 'BRL01-FS014')).toMatch(/prefix/);
    expect(checkReceipt('junk', 'BRL01-FS014')).toMatch(/look like/);
  });
  it('receipt: any of the collector prefixes, and the offline series', () => {
    // A super admin whose blocks come from their own branch collects from another branch's customer.
    expect(checkReceipt('HQ-SA01-261203-0001', ['BRL01-SA01', 'HQ-SA01'])).toBeNull();
    expect(checkReceipt('PTK02-SA01-261203-0001', ['BRL01-SA01', 'HQ-SA01'])).toMatch(/BRL01-SA01 or HQ-SA01/);
    expect(checkReceipt('BRL01-FS014-261203-OFF001', 'BRL01-FS014')).toBeNull();
    expect(checkReceipt('BRL01-FS014-261203-OFF1', 'BRL01-FS014')).toMatch(/look like/);
    // Owner report 2026-12-03 ("validation failed"): ERP staff codes with a hyphen or longer than 10.
    expect(checkReceipt('H-EMP-00007-261203-0001', 'H-EMP-00007')).toBeNull();
    expect(checkReceipt('BRL01-FIELDSTAFF0123-261203-0002', 'BRL01-FIELDSTAFF0123')).toBeNull();
    expect(checkReceipt('H-EMP-00008-261203-0001', 'H-EMP-00007')).toMatch(/prefix/);
    // An offline series under a device prefix (no block for the day) is kept, not refused.
    expect(checkReceipt('DEV-3FA9C1-261203-OFF001', 'BRL01-FS014')).toBeNull();
    expect(checkReceipt('H-EMP-00007-261203-OFF002', 'BRL01-FS014')).toBeNull();
    expect(checkReceipt('DEV-3FA9C1-261203-0001', 'BRL01-FS014')).toMatch(/prefix|look like/);
  });
  it('flags', () => {
    expect(computeFlags(base)).toEqual([]);
    expect(computeFlags({ ...base, distanceToPinM: 450, mock: true })).toEqual(['far_from_pin', 'mock_location']);
    expect(computeFlags({ ...base, deviceTime: t('2026-11-15T04:50:00Z') })).toEqual(['clock_skew']);
    expect(computeFlags({ ...base, receivedAt: t('2026-11-15T18:00:00Z') })).toEqual(['late_sync']);
    expect(computeFlags({ ...base, duplicateTxnRef: true, collectorIsAssignee: false })).toEqual(['duplicate_txn_ref', 'not_in_scope_at_record_time']);
    expect(computeFlags({ ...base, distanceToPinM: null })).toEqual([]);
  });
  it('plan choice', () => {
    expect(choosePlan([{ erpPlanId: 'a', status: 'active' }, { erpPlanId: 'b', status: 'completed' }], undefined)).toEqual({ ok: true, erpPlanId: 'a' });
    expect(choosePlan([{ erpPlanId: 'a', status: 'active' }, { erpPlanId: 'b', status: 'active' }], undefined).ok).toBe(false);
    expect(choosePlan([], 'x')).toEqual({ ok: true, erpPlanId: 'x' });
  });
});

describe('resolutionHintOf (1.100.0)', () => {
  it('ERP-side problems are for the office; customer and disabled-account cases for the manager; unknown → manager', () => {
    for (const c of ['PERIOD_LOCKED', 'ERP_VALIDATION', 'GAVE_UP', 'METHOD_NOT_AVAILABLE', 'COLLECTOR_NOT_LINKED']) expect(resolutionHintOf(c)).toBe('office_fix');
    for (const c of ['RECORDED_WHILE_DISABLED', 'PLAN_SETTLED', 'AMOUNT_EXCEEDS_OUTSTANDING', 'PLAN_NOT_FOUND', 'CUSTOMER_INACTIVE', 'PLAN_CLOSED', 'DUPLICATE_SAME_DAY', 'SOMETHING_NEW']) expect(resolutionHintOf(c)).toBe('manager_review');
  });
});

describe('stageOf (1.98.0)', () => {
  it('maps every status to its ERP stage; closed ones have none', () => {
    expect(['posted', 'resolved_posted'].map(stageOf)).toEqual(['posted', 'posted']);
    expect(['received', 'posting'].map(stageOf)).toEqual(['waiting', 'waiting']);
    expect(['conflict', 'posting_failed'].map(stageOf)).toEqual(['problem', 'problem']);
    expect(['voided', 'resolved_refund', 'resolved_voided', 'withdrawn'].map(stageOf)).toEqual([null, null, null, null]);
  });
});
