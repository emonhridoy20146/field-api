import { Schema, model } from 'mongoose';

/**
 * 1.59.0 (FR-HR-001, ADR-077): what happened to each FOS attendance event (and each correction) on its way to the
 * ERP. `_id` = the event clientId, or `correction:<eventId>` for an admin correction. Kept 400 days (TTL), so the
 * data-quality page can list people not linked to an ERP employee and what the ERP refused.
 */
const pushSchema = new Schema(
  {
    _id: String,
    // 1.60.0: `override` = an admin's day override (FR-ATT-017), `_id` = `override:<changeId>`.
    kind: { type: String, enum: ['event', 'correction', 'override'], required: true },
    userId: { type: String, required: true },
    branchId: { type: String, default: null },
    businessDate: { type: String, required: true },
    // sent = accepted by the ERP; unlinked = the user has no ERP employee (sent again once linked);
    // rejected = the ERP refused it (code/message kept); failed = gave up after 24 h of retries.
    status: { type: String, enum: ['sent', 'unlinked', 'rejected', 'failed'], required: true },
    erpId: { type: String, default: null },
    code: { type: String, default: null },
    message: { type: String, default: null },
    /** Correction only: why, and who (the ERP needs both). */
    reason: { type: String, default: null },
    by: { type: String, default: null },
    /** Override only: the status sent (absent, present, … or auto). */
    overrideStatus: { type: String, default: null },
    at: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'hr_erp_pushes', versionKey: false },
);
export const HrPushModel = model('HrPush', pushSchema);

/**
 * 1.59.0 (FR-HR-002..005): the last answer of the ERP for one HR read (`_id` = what was asked, e.g.
 * `att:<userId>:2026-11`). `erpFetchedAt` says how old it is (CLAUDE.md §2.1); it is only a cache, the ERP is the
 * truth. Removed by the ERP webhook (attendance.changed, hr_settings.changed, payroll.changed) and after 40 days.
 */
const cacheSchema = new Schema(
  {
    _id: String,
    userId: { type: String, default: null },
    value: { type: Schema.Types.Mixed, default: null },
    erpFetchedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'hr_erp_cache', versionKey: false },
);
export const HrCacheModel = model('HrCache', cacheSchema);
