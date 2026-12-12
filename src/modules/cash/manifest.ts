import type { ModuleManifest } from '../../core/module/types.js';
import { syncMutations } from './sync.js';
import { ctx } from '../../core/context/index.js';
import { indexMigration } from '../../core/db/migrations.js';
import { registerCashPositionProvider, registerCoverageProvider } from '../collections/index.js';
import { registerSummaryContributor } from '../handovers/index.js';
import { cashRoutes } from './routes.js';
import { coveredOfCollection, getDeposit, linkLegacyDeposits, onCollectionReceived, positionOf } from './service.js';

export const manifest: ModuleManifest = {
  name: 'cash',
  version: '1.0.0',
  description: 'Cash on hand, limits, final deposits that send collections to the ERP, end-of-day closing (FR-CASH-*)',
  featureFlag: { key: 'module.cash', default: false, description: 'Cash on hand and deposits', owner: 'field-api' },
  dependsOn: ['audit', 'settings', 'users', 'collections', 'handovers', 'promises'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'cash.deposit.recorded', entity: 'deposit', group: 'money', label: { en: 'Cash deposited', bn: 'নগদ জমা' } },
  ],
  permissions: [
    { key: 'cash.view', description: { en: 'View cash positions (own only for FS)', bn: 'হাতে নগদ দেখা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true, viewer: true } },
    { key: 'cash.deposit.record', description: { en: 'Record a deposit', bn: 'জমা রেকর্ড' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true } },
    { key: 'cash.deposit.verify', description: { en: 'Verify/reject deposits', bn: 'জমা যাচাই' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
    { key: 'cash.deposit.delete', description: { en: 'Delete a pending or verified deposit', bn: 'জমা মুছে ফেলা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
    { key: 'cash.limit.manage', description: { en: 'Set cash-on-hand limits per user/branch', bn: 'নগদ সীমা নির্ধারণ' }, defaults: { super_admin: true } },
  ],
  routes: cashRoutes,
  events: { emits: ['cash.deposit.submitted', 'cash.deposit.recorded', 'cash.deposit.verified', 'cash.deposit.rejected', 'cash.deposit.deleted', 'cash.limit_reached', 'cash.limit_cleared'], consumes: ['collection.received'] },
  settings: [
    { key: 'cash.limitPoisha', label: { en: 'Cash in hand limit', bn: 'হাতে নগদের সীমা' }, help: { en: 'Most cash a staff member should hold before depositing.', bn: 'জমা দেওয়ার আগে একজন স্টাফ সর্বোচ্চ কত নগদ রাখতে পারে।' }, group: 'collections', unit: 'poisha', min: 0, type: 'int', default: 5_000_000, branchOverridable: true, exposeToApp: true, description: 'FR-CASH-002 default limit (50,000 BDT); OD confirmation pending' },
    { key: 'cash.limitMode', label: { en: 'At the cash limit', bn: 'নগদ সীমায় পৌঁছালে' }, help: { en: 'Warn the staff member, or block new cash collections in the app.', bn: 'স্টাফকে সতর্ক করা, নাকি অ্যাপে নতুন নগদ কালেকশন বন্ধ।' }, group: 'collections', optionLabels: { warn: { en: 'Warn', bn: 'সতর্ক' }, block: { en: 'Block', bn: 'বন্ধ' } }, type: 'enum', enum: ['warn', 'block'], default: 'warn', branchOverridable: true, exposeToApp: true, description: 'App behaviour at 100 % (server never rejects collections)' },
  ],
  inboxTypes: [{ type: 'cash.over_limit', severity: 'high', label: { en: 'Cash over limit', bn: 'নগদ সীমার বেশি' } }, { type: 'cash.deposit.pending', severity: 'medium', label: { en: 'Deposit not verified', bn: 'জমা যাচাই হয়নি' } }],
  notificationTypes: [{ type: 'cash.limit_reached' }, { type: 'cash.deposit.decided' }, { type: 'cash.deposit.deleted' }],
  syncEntities: [
    {
      entity: 'deposit',
      load: async (ids, user) => {
        const out = new Map<string, Record<string, unknown>>();
        for (const id of ids) await getDeposit(user, id).then((v) => out.set(id, v), () => undefined);
        return out;
      },
    },
  ],
  syncMutations,
  migrations: [
    indexMigration('20261115-0001-cash-indexes', [
      { collection: 'cash_deposits', key: { clientId: 1 }, options: { unique: true } },
      { collection: 'cash_deposits', key: { userId: 1, status: 1 } },
      { collection: 'cash_deposits', key: { branchId: 1, status: 1, depositedAt: -1 } },
      { collection: 'cash_closings', key: { userId: 1, businessDate: 1 }, options: { unique: true } },
    ]),
    indexMigration('20261122-0001-collection-deposit-index', [{ collection: 'collections', key: { 'deposit.id': 1 } }]),
    // 1.35.0 (ADR-049): deposits from before mark the collections they fully covered, so those go to the ERP.
    { id: '20261122-0002-link-legacy-deposits', up: async () => void (await linkLegacyDeposits()) },
  ],
  init() {
    ctx().bus.on('collection.received', async (p) => onCollectionReceived(p as never));
    registerCashPositionProvider(async (userId) => positionOf(userId));
    registerCoverageProvider(coveredOfCollection);
    // FR-HO-005: cash is not transferred by a handover; the summary shows what the sender still holds.
    registerSummaryContributor(async (p) => ({ cashOnHandPoisha: (await positionOf(p.fromUserId)).onHandPoisha }));
  },
};
