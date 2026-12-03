import type { ModuleManifest } from '../../core/module/types.js';
import { syncMutations } from './sync.js';
import { ctx } from '../../core/context/index.js';
import { indexMigration } from '../../core/db/migrations.js';
import { handoverRoutes } from './routes.js';
import { onUserDeactivated, tick } from './service.js';

export const manifest: ModuleManifest = {
  name: 'handovers',
  version: '1.0.0',
  description: 'Staff-to-staff handover with receiver acceptance, 72 h expiry and temporary cover (FR-HO-*)',
  featureFlag: { key: 'module.handovers', default: false, description: 'Handovers', owner: 'field-api' },
  dependsOn: ['audit', 'rbac', 'users', 'customers', 'assignments'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'handover.created', entity: 'handover', group: 'customers', label: { en: 'Handover requested', bn: 'হস্তান্তর অনুরোধ' } },
    { action: 'handover.accepted', entity: 'handover', group: 'customers', label: { en: 'Handover accepted', bn: 'হস্তান্তর গ্রহণ' } },
    { action: 'handover.rejected', entity: 'handover', group: 'customers', label: { en: 'Handover rejected', bn: 'হস্তান্তর বাতিল' } },
    { action: 'handover.cancelled', entity: 'handover', group: 'customers', label: { en: 'Handover cancelled', bn: 'হস্তান্তর প্রত্যাহার' } },
    { action: 'handover.applied', entity: 'handover', group: 'customers', label: { en: 'Handover applied', bn: 'হস্তান্তর কার্যকর' } },
    { action: 'handover.reverted', entity: 'handover', group: 'customers', label: { en: 'Handover reverted', bn: 'হস্তান্তর ফেরত' } },
  ],
  permissions: [
    { key: 'handover.create', description: { en: 'Create a handover between staff', bn: 'হস্তান্তর তৈরি' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
    { key: 'handover.request', description: { en: 'Request handover of own customers (FR-HO-007, P4)', bn: 'নিজের গ্রাহক হস্তান্তরের অনুরোধ' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
  ],
  routes: handoverRoutes,
  events: {
    emits: ['handover.created', 'handover.accepted', 'handover.rejected', 'handover.cancelled', 'handover.expired', 'handover.unaccepted', 'handover.reverted'],
    consumes: ['user.deactivated'],
  },
  jobs: [{ name: 'handovers.tick', schedule: '*/15 * * * *', handler: async () => void (await tick()) }],
  inboxTypes: [{ type: 'handover.unaccepted', severity: 'medium', label: { en: 'Handover not accepted', bn: 'হস্তান্তর গৃহীত হয়নি' } }],
  notificationTypes: [{ type: 'handover.created' }, { type: 'handover.decided' }],
  syncMutations,
  migrations: [
    indexMigration('20261115-0001-handovers-indexes', [
      { collection: 'handovers', key: { toUserId: 1, status: 1 } },
      { collection: 'handovers', key: { fromUserId: 1, createdAt: -1 } },
      { collection: 'handovers', key: { branchId: 1, status: 1, createdAt: -1 } },
      { collection: 'handovers', key: { status: 1, expiresAt: 1 } },
    ]),
  ],
  init() {
    ctx().bus.on('user.deactivated', async (p) => onUserDeactivated(p.userId as string));
  },
};
