/** Pure collection rules (FR-COL-001/002/013). */

export const METHODS = ['cash', 'bkash', 'nagad', 'rocket', 'bank_transfer', 'other_mobile'] as const;
export type Method = (typeof METHODS)[number];
export type Flag =
  | 'far_from_pin'
  | 'mock_location'
  | 'clock_skew'
  | 'late_sync'
  | 'duplicate_txn_ref'
  | 'not_in_scope_at_record_time'
  | 'no_location';

/** Default per-method transaction id patterns (setting `collections.txnRefPatterns` overrides). */
export const DEFAULT_TXN_PATTERNS: Record<Exclude<Method, 'cash'>, string> = {
  bkash: '^[A-Z0-9]{10}$',
  nagad: '^[A-Z0-9]{8,12}$',
  rocket: '^[A-Z0-9]{8,12}$',
  bank_transfer: '^[A-Z0-9/-]{4,40}$',
  other_mobile: '^[A-Z0-9/-]{4,40}$',
};

export const normalizeTxnRef = (s: string | undefined | null) =>
  s ? s.trim().toUpperCase().replace(/\s+/g, '') : null;

/** null = ok; otherwise a validation message. */
export function checkTxnRef(method: Method, ref: string | null, patterns: Record<string, string>): string | null {
  if (method === 'cash') return null;
  if (!ref) return 'transactionRef is required for non-cash methods';
  const p = patterns[method] ?? DEFAULT_TXN_PATTERNS[method];
  return new RegExp(p).test(ref) ? null : `transactionRef does not match the ${method} format`;
}

/**
 * `{BRANCHCODE}-{STAFFCODE}-{YYMMDD}-{SEQ4}`. ERP branch codes can be one letter (e.g. `H`).
 * A phone with no receipt block left uses its offline series `OFF{seq3}` (ADR-012), flagged for review, not refused.
 */
export const RECEIPT_RE = /^([A-Z0-9]{1,10})-([A-Z0-9]{2,10})-(\d{6})-(\d{4}|OFF\d{3})$/;
/** ERP location codes may be mixed case, contain spaces or be long (warehouses): keep A–Z/0–9, max 10. */
export const receiptBranchCode = (branchCode: string) =>
  branchCode
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 10) || 'BR';
export const receiptPrefix = (branchCode: string, staffCode: string) =>
  `${receiptBranchCode(branchCode)}-${staffCode}`.toUpperCase();
export const formatReceipt = (prefix: string, yymmdd: string, seq: number) =>
  `${prefix}-${yymmdd}-${String(seq).padStart(4, '0')}`;

/** The date and sequence part every receipt ends with: `-{YYMMDD}-{SEQ4}` or the offline `-{YYMMDD}-OFF{seq3}`. */
const RECEIPT_TAIL_RE = /^-(\d{6})-(\d{4}|OFF\d{3})$/;

/**
 * [allowed] are the prefixes this collector may use. Receipt blocks are issued under the collector's own (first)
 * branch, so a manager or super admin collecting from another branch's customer carries their own prefix; the
 * customer's branch prefix stays accepted for older phones (owner report 2026-12-03).
 *
 * The prefix is matched as a whole, not parsed: staff codes may contain `-` or be longer than 10 characters
 * (`EMP-00007`), which a fixed `{BRANCH}-{STAFF}` pattern cannot split (owner report 2026-12-03, "validation failed").
 * An offline-series receipt (`OFF{seq3}`) is accepted under any well-formed prefix: a phone that never got a block
 * for the day uses a device prefix (`DEV-XXXXXX`), and the collector is known from the token, so the label is only
 * a label (ADR-012). It is never a reason to drop a collection (ADR-018).
 */
export function checkReceipt(receiptNo: string, allowed: string | readonly string[]): string | null {
  const prefixes = typeof allowed === 'string' ? [allowed] : allowed;
  const own = prefixes.find((p) => receiptNo.startsWith(`${p}-`) && RECEIPT_TAIL_RE.test(receiptNo.slice(p.length)));
  if (own) return null;
  const shape = /^[A-Z0-9][A-Z0-9-]{0,39}-\d{6}-(\d{4}|OFF\d{3})$/.exec(receiptNo);
  if (!shape) return 'receiptNo must look like BRL01-FS014-261115-0007';
  if (shape[1]!.startsWith('OFF')) return null;
  return `receiptNo prefix must be ${prefixes.join(' or ')}`;
}

export interface FlagInput {
  distanceToPinM: number | null;
  geofenceM: number;
  mock: boolean;
  noLocation?: boolean;
  recordedAt: Date;
  deviceTime: Date | null;
  receivedAt: Date;
  duplicateTxnRef: boolean;
  collectorIsAssignee: boolean;
}

/** Flags never block (FR-COL-013); they feed the inbox. */
export function computeFlags(f: FlagInput): Flag[] {
  const out: Flag[] = [];
  if (f.distanceToPinM !== null && f.distanceToPinM > f.geofenceM) out.push('far_from_pin');
  if (f.mock) out.push('mock_location');
  const skewMs = f.deviceTime ? Math.abs(f.deviceTime.getTime() - f.recordedAt.getTime()) : 0;
  if (skewMs > 5 * 60_000 || f.recordedAt.getTime() - f.receivedAt.getTime() > 5 * 60_000) out.push('clock_skew');
  if (f.receivedAt.getTime() - f.recordedAt.getTime() > 12 * 3_600_000) out.push('late_sync');
  if (f.duplicateTxnRef) out.push('duplicate_txn_ref');
  if (!f.collectorIsAssignee) out.push('not_in_scope_at_record_time');
  if (f.noLocation) out.push('no_location');
  return out;
}

/** Plan choice: explicit, or the only active plan (FR-COL-001). */
export function choosePlan(
  plans: { erpPlanId: string; status: string }[],
  requested: string | undefined,
): { ok: true; erpPlanId: string } | { ok: false; message: string } {
  if (requested) return { ok: true, erpPlanId: requested };
  const active = plans.filter((p) => p.status === 'active');
  if (active.length === 1) return { ok: true, erpPlanId: active[0]!.erpPlanId };
  return {
    ok: false,
    message: active.length
      ? 'erpPlanId is required when the customer has more than one active plan'
      : 'customer has no active plan; erpPlanId is required',
  };
}

export type Status =
  | 'received'
  | 'posting'
  | 'posted'
  | 'conflict'
  | 'posting_failed'
  | 'resolved_posted'
  | 'resolved_refund'
  | 'resolved_voided'
  | 'voided';
export const PENDING_STATUSES: Status[] = ['received', 'posting', 'posting_failed', 'conflict'];
/** The ERP has the payment: money that counts as verified (FR-REP-007). */
export const POSTED_STATUSES: Status[] = ['posted', 'resolved_posted'];
/** Cash that is still in the collector's hand (FR-CASH-001). */
export const CASH_COUNTED_STATUSES: Status[] = [
  'received',
  'posting',
  'posted',
  'conflict',
  'posting_failed',
  'resolved_posted',
];
/**
 * ONE rule for "this collection counts as money" (cash in hand, day and month totals, boards, targets, reports):
 * its status is a counted one AND the ERP has not removed the payment since. A payment the office deletes in the ERP
 * comes back from the ERP sync as reversed (`erp.reversed`); the collection keeps its status and its history (it is
 * never dropped, ADR-018) but stops counting everywhere. Use this filter for every sum; never a status list alone.
 */
/**
 * 1.98.0: the ERP stage of a counted collection, the same three as the money-of-the-day report (D3): in the ERP,
 * on its way there, or stopped (conflict / failed post). Uncounted rows (withdrawn, voided, refunded, removed in the
 * ERP) have no stage.
 */
export type Stage = 'posted' | 'waiting' | 'problem';
export const STAGES = ['posted', 'waiting', 'problem'] as const;
/** The statuses of each stage (1.103.0: the `stage` filter of GET /collections uses exactly these). */
export const STAGE_STATUSES: Record<Stage, Status[]> = { posted: ['posted', 'resolved_posted'], waiting: ['received', 'posting'], problem: ['conflict', 'posting_failed'] };
export function stageOf(status: string): Stage | null {
  for (const s of STAGES) if ((STAGE_STATUSES[s] as string[]).includes(status)) return s;
  return null;
}

export const COUNTED_FILTER = { status: { $in: CASH_COUNTED_STATUSES }, 'erp.reversed': { $ne: true } } as const;
/** Counted and in the ERP. */
export const POSTED_COUNTED_FILTER = { status: { $in: POSTED_STATUSES }, 'erp.reversed': { $ne: true } } as const;

export type NotCountedReason = 'withdrawn' | 'voided' | 'refunded' | 'reversed_in_erp';

/** Why a collection does not count as money, or null when it counts. Same rule as COUNTED_FILTER. */
export function notCountedReason(row: Record<string, unknown>): NotCountedReason | null {
  const c = row as { status?: string; collectorId?: string; voided?: { by?: string; kind?: string } | null; erp?: { reversed?: boolean | null } | null };
  if (c.status === 'voided') return (c.voided?.kind ?? (c.voided?.by && c.voided.by === c.collectorId ? 'withdrawn' : 'admin')) === 'withdrawn' ? 'withdrawn' : 'voided';
  if (c.status === 'resolved_voided') return 'voided';
  if (c.status === 'resolved_refund') return 'refunded';
  if (c.erp?.reversed) return 'reversed_in_erp';
  return null;
}

export const VOIDABLE: Status[] = ['received', 'posting_failed'];
export const RESOLVABLE: Status[] = ['conflict', 'posting_failed'];

/** 1.79.0 (ADR-082): recorded while the collector's account was deactivated or the phone removed; held for a manager. */
export const DISABLED_CONFLICT = 'RECORDED_WHILE_DISABLED';

/**
 * 1.100.0 (FR-SYNC-007, staff-app request): what the collector should expect, as a stable code the app translates.
 * `manager_review` = the manager decides (refund, re-post or void) after checking with the customer; `office_fix` =
 * an ERP setup or ERP-side problem the office fixes. Either way the collector keeps the receipt and does not collect
 * again. Unknown codes fall back to manager_review.
 */
export type ResolutionHint = 'manager_review' | 'office_fix' | 'sent_for_approval';
const OFFICE_FIX = new Set(['PERIOD_LOCKED', 'ERP_VALIDATION', 'GAVE_UP', 'METHOD_NOT_AVAILABLE', 'COLLECTOR_NOT_LINKED']);
export function resolutionHintOf(code: string): ResolutionHint {
  return OFFICE_FIX.has(code) ? 'office_fix' : 'manager_review';
}

export const CONFLICT_TEXT: Record<string, { en: string; bn: string }> = {
  RECORDED_WHILE_DISABLED: {
    en: 'Recorded while the account or phone was disabled; a manager must check it',
    bn: 'অ্যাকাউন্ট বা ফোন নিষ্ক্রিয় থাকার সময় নেওয়া; ম্যানেজার যাচাই করবেন',
  },
  PLAN_SETTLED: { en: 'Plan already settled in ERP', bn: 'কিস্তি আগেই পরিশোধিত' },
  AMOUNT_EXCEEDS_OUTSTANDING: { en: 'Amount is more than the outstanding balance', bn: 'টাকার পরিমাণ বাকির চেয়ে বেশি' },
  PLAN_NOT_FOUND: { en: 'Plan not found in ERP', bn: 'ইআরপিতে কিস্তি পাওয়া যায়নি' },
  CUSTOMER_INACTIVE: { en: 'Customer is inactive in ERP', bn: 'গ্রাহক ইআরপিতে নিষ্ক্রিয়' },
  PERIOD_LOCKED: { en: 'Accounting period is locked', bn: 'হিসাবের সময়কাল বন্ধ' },
  ERP_VALIDATION: { en: 'ERP rejected the payment', bn: 'ইআরপি পেমেন্ট গ্রহণ করেনি' },
  GAVE_UP: { en: 'Could not post to ERP for 24 hours', bn: '২৪ ঘণ্টায় ইআরপিতে পোস্ট করা যায়নি' },
  // 1.13.0: rules of the real ERP (ADR-033)
  PLAN_CLOSED: {
    en: 'This invoice is closed in ERP (returned or cancelled)',
    bn: 'এই ইনভয়েস ইআরপিতে বন্ধ (ফেরত বা বাতিল)',
  },
  DUPLICATE_SAME_DAY: {
    en: 'ERP already has a payment for this invoice on that day',
    bn: 'ইআরপিতে এই ইনভয়েসে ওই দিনে আগেই একটি পেমেন্ট আছে',
  },
  METHOD_NOT_AVAILABLE: {
    en: 'This payment method is not set up for the branch in ERP',
    bn: 'এই পেমেন্ট মাধ্যম ইআরপিতে শাখার জন্য চালু নেই',
  },
  COLLECTOR_NOT_LINKED: {
    en: 'Collector is not linked to an ERP employee',
    bn: 'আদায়কারী ইআরপির কোনো কর্মীর সাথে যুক্ত নন',
  },
};
