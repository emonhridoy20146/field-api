import type { ModuleManifest } from '../../core/module/types.js';
import type { Migration } from '../../core/db/migrations.js';
import { mfConn } from './db.js';
import { microfinanceRoutes } from './routes.js';
import { integrityCheck } from './collections.js';
import { backfillChains, evaluatePromises, followUpAlerts } from './promises.js';
import { autoClose } from './attendance.js';
import { watchdog } from './location.js';
import { snapshotPortfolio } from './reports.js';
import { recordAudit } from './audit.js';
import { ctx } from '../../core/context/index.js';

/**
 * Ashar Alo (microfinance), ADR-MF-001..016. Owner approval 2026-12-03 (ADR-MF-015) lifted the reservation.
 * Own database (`MF_DB_NAME`), own identity, tokens `aud: mf`, own RBAC catalog (`catalog.ts`: MF keys are NOT declared
 * here, so they never enter the Howlader catalog). The master flag stays locked until `microfinance.legalApproved`.
 */
const mfIndexes: Migration = {
  id: '20261204-0001-mf-indexes',
  async up() {
    const d = mfConn().db!;
    await d.collection('mf_users').createIndex({ phone: 1 }, { unique: true });
    await d.collection('mf_users').createIndex({ username: 1 }, { unique: true, partialFilterExpression: { username: { $type: 'string' } } });
    await d.collection('mf_users').createIndex({ linkedFosUserId: 1 }, { unique: true, partialFilterExpression: { linkedFosUserId: { $type: 'string' } } });
    await d.collection('mf_users').createIndex({ branchIds: 1 });
    await d.collection('mf_sessions').createIndex({ refreshHash: 1 });
    await d.collection('mf_sessions').createIndex({ userId: 1 });
    await d.collection('mf_branches').createIndex({ code: 1 }, { unique: true });
    await d.collection('mf_devices').createIndex({ userId: 1, deviceId: 1 }, { unique: true });
    await d.collection('mf_settings').createIndex({ key: 1, branchId: 1 }, { unique: true });
    await d.collection('mf_feature_flags').createIndex({ key: 1, branchId: 1 }, { unique: true });
    await d.collection('mf_rbac_overrides').createIndex({ scope: 1, scopeId: 1, role: 1, key: 1 }, { unique: true });
    await d.collection('mf_audit_logs').createIndex({ seq: 1 }, { unique: true });
    await d.collection('mf_sync_changes').createIndex({ seq: 1 }, { unique: true });
  },
};

const mfCollectionIndexes: Migration = {
  id: '20261204-0002-mf-collection-indexes',
  async up() {
    const d = mfConn().db!;
    await d.collection('mf_collections').createIndex({ clientId: 1 }, { unique: true });
    await d.collection('mf_collections').createIndex({ receiptNo: 1 }, { unique: true, sparse: true });
    await d.collection('mf_collections').createIndex({ loanId: 1, businessDate: 1 });
    await d.collection('mf_collections').createIndex({ branchId: 1, businessDate: -1 });
    await d.collection('mf_collections').createIndex({ collectorId: 1, businessDate: -1 });
    await d.collection('mf_collections').createIndex({ status: 1, branchId: 1 });
    await d.collection('mf_collections').createIndex({ transactionRef: 1 }, { sparse: true });
  },
};

const mfPromiseIndexes: Migration = {
  id: '20261204-0003-mf-visit-note-promise-indexes',
  async up() {
    const d = mfConn().db!;
    await d.collection('mf_visits').createIndex({ clientId: 1 }, { unique: true });
    await d.collection('mf_visits').createIndex({ branchId: 1, businessDate: -1 });
    await d.collection('mf_visits').createIndex({ userId: 1, customerId: 1, businessDate: 1 });
    await d.collection('mf_notes').createIndex({ clientId: 1 }, { unique: true });
    await d.collection('mf_notes').createIndex({ customerId: 1, createdAt: -1 });
    await d.collection('mf_promises').createIndex({ clientId: 1 }, { unique: true });
    await d.collection('mf_promises').createIndex({ loanId: 1, status: 1 });
    await d.collection('mf_promises').createIndex({ status: 1, promisedDate: 1 });
  },
};

/** FR-MF-124: chain root and newest follow-up on promises made before the lifecycle fields; indexes for the office list. */
const mfPromiseLifecycle: Migration = {
  id: '20261205-0001-mf-promise-lifecycle',
  async up() {
    const d = mfConn().db!;
    await d.collection('mf_promises').createIndex({ branchId: 1, promisedDate: -1, status: 1 });
    await d.collection('mf_promises').createIndex({ customerId: 1, chainRootId: 1 });
    await d.collection('mf_promises').createIndex({ followUpOf: 1 });
    await backfillChains();
  },
};

const mfPinIndexes: Migration = {
  id: '20261204-0004-mf-pin-contact-indexes',
  async up() {
    const d = mfConn().db!;
    await d.collection('mf_pin_proposals').createIndex({ clientId: 1 }, { unique: true });
    await d.collection('mf_pin_proposals').createIndex({ customerId: 1, status: 1 });
    await d.collection('mf_pin_proposals').createIndex({ branchId: 1, status: 1 });
    await d.collection('mf_contact_attempts').createIndex({ clientId: 1 }, { unique: true });
    await d.collection('mf_contact_attempts').createIndex({ customerId: 1, at: -1 });
  },
};

const mfAttIndexes: Migration = {
  id: '20261204-0005-mf-attendance-indexes',
  async up() {
    const d = mfConn().db!;
    const col = d.collection('mf_attendance_events');
    // Deduplicate auto-close rows that were inserted while this unique index didn't exist.
    // Keep the earliest document per clientId, delete the rest.
    const dups = await col.aggregate([
      { $group: { _id: '$clientId', ids: { $push: '$_id' }, cnt: { $sum: 1 } } },
      { $match: { cnt: { $gt: 1 } } },
    ]).toArray();
    for (const g of dups) {
      const [, ...rest] = g.ids as unknown[];
      if (rest.length) await col.deleteMany({ _id: { $in: rest } });
    }
    await col.createIndex({ clientId: 1 }, { unique: true });
    await col.createIndex({ userId: 1, businessDate: 1, at: 1 });
    await d.collection('mf_attendance_overrides').createIndex({ userId: 1, date: 1 }, { unique: true });
    await d.collection('mf_leave_requests').createIndex({ userId: 1, status: 1, from: 1 });
  },
};

const mfLocIndexes: Migration = {
  id: '20261204-0006-mf-location-indexes',
  async up() {
    const d = mfConn().db!;
    // FR-MF-174: points expire after `mf.location.retentionDays` (default 90); the TTL index is created for the default and an admin can change it
    await d.collection('mf_location_points').createIndex({ createdAt: 1 }, { expireAfterSeconds: 90 * 86400 });
    await d.collection('mf_location_points').createIndex({ userId: 1, t: -1 });
    await d.collection('mf_tracking_states').createIndex({ userId: 1, at: -1 });
    await d.collection('mf_tracking_tokens').createIndex({ hash: 1 });
    await d.collection('mf_tracking_incidents').createIndex({ userId: 1, kind: 1, date: 1 });
  },
};

const mfPortfolioIndexes: Migration = {
  id: '20261205-0002-mf-portfolio-snapshots',
  async up() {
    await mfConn().db!.collection('mf_portfolio_snapshots').createIndex({ branchId: 1, date: 1 }, { unique: true });
  },
};

/** FR-MF-230: samities (unique code per branch) and the samity copies on members and their data. */
const mfSamityIndexes: Migration = {
  id: '20261205-0003-mf-samities',
  async up() {
    const d = mfConn().db!;
    await d.collection('mf_samities').createIndex({ branchId: 1, code: 1 }, { unique: true });
    await d.collection('mf_users').createIndex({ samityIds: 1 });
    await d.collection('mf_customers').createIndex({ branchId: 1, samityId: 1 });
    for (const c of ['mf_loans', 'mf_collections', 'mf_promises', 'mf_visits', 'mf_pin_proposals', 'mf_notes']) await d.collection(c).createIndex({ samityId: 1, branchId: 1 });
  },
};

export const manifest: ModuleManifest = {
  name: 'microfinance',
  version: '0.1.0',
  description: 'Ashar Alo microfinance: separate database, identity (aud mf), RBAC, branches, users, settings, flags (MF-1 skeleton)',
  featureFlag: {
    key: 'module.microfinance',
    default: false,
    description: 'Microfinance (Ashar Alo); blocked until legal approval',
    owner: 'field-api',
    lockedReason: 'Requires legal (MRA) approval: set microfinance.legalApproved first (FR-MF-001)',
  },
  dependsOn: [],
  // Howlader reserved keys stay as they were (no behaviour change); MF keys live in catalog.ts.
  permissions: [
    { key: 'microfinance.view', description: { en: 'RESERVED — not grantable', bn: 'সংরক্ষিত' }, defaults: {}, reserved: true },
    { key: 'microfinance.manage', description: { en: 'RESERVED — not grantable', bn: 'সংরক্ষিত' }, defaults: {}, reserved: true },
  ],
  settings: [
    { key: 'microfinance.legalApproved', type: 'bool', default: false },
    { key: 'microfinance.legalReference', type: 'string', default: '' },
  ],
  routes: microfinanceRoutes,
  // The migration itself creates indexes in the MF database through the MF connection; only its id is recorded in the shared changelog.
  migrations: [mfIndexes, mfCollectionIndexes, mfPromiseIndexes, mfPromiseLifecycle, mfPinIndexes, mfAttIndexes, mfLocIndexes, mfPortfolioIndexes, mfSamityIndexes],
  // FR-MF-078: every night 02:30 Dhaka, recompute each active loan's outstanding and compare; a difference is audited
  // (the inbox item `mf.loan.balance_mismatch` comes with the inbox, MF-7) and is fixed only by an admin action.
  jobs: [
    {
      // FR-MF-173: GPS-off / silent incidents for staff on duty
      name: 'mf.tracking.watchdog',
      schedule: '*/5 * * * *',
      handler: async () => {
        if (!(await ctx().ports.flagEnabled?.('module.microfinance', null))) return;
        await watchdog();
      },
    },
    {
      // FR-MF-163: users still on duty after shift end + autoCloseAfterMin get a flagged work_out
      name: 'mf.attendance.autoClose',
      schedule: '*/15 * * * *',
      handler: async () => {
        if (!(await ctx().ports.flagEnabled?.('module.microfinance', null))) return;
        await autoClose();
      },
    },
    {
      // FR-MF-122: 00:30 Dhaka, open promises past their date become kept / partially kept / broken
      name: 'mf.promises',
      schedule: '30 0 * * *',
      handler: async () => {
        if (!(await ctx().ports.flagEnabled?.('module.microfinance', null))) return;
        await evaluatePromises();
        await followUpAlerts();
      },
    },
    {
      // FR-MF-209: 23:55 Dhaka, one portfolio row per branch for today's business date (idempotent upsert; a re-run overwrites the same row)
      name: 'mf.portfolio.snapshot',
      schedule: '55 23 * * *',
      heavy: true,
      handler: async () => {
        if (!(await ctx().ports.flagEnabled?.('module.microfinance', null))) return;
        await snapshotPortfolio();
      },
    },
    {
      name: 'mf.integrity',
      schedule: '30 2 * * *',
      heavy: true,
      handler: async () => {
        if (!(await ctx().ports.flagEnabled?.('module.microfinance', null))) return;
        const r = await integrityCheck();
        for (const m of r.mismatches) await recordAudit({ actorId: 'system', action: 'mf.loan.balance_mismatch', entity: 'loan', entityId: m.loanId, after: m });
      },
    },
  ],
};
