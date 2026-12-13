import type { ModuleManifest } from '../../core/module/types.js';
import { indexMigration } from '../../core/db/migrations.js';
import { CONSUMED_EVENTS, subscribe } from './events.js';
import { inboxRoutes } from './routes.js';

export const manifest: ModuleManifest = {
  name: 'inbox',
  version: '1.0.0',
  description: '"Needs attention" exceptions inbox fed by domain events (FR-INB-001)',
  featureFlag: { key: 'module.inbox', default: false, description: 'Exceptions inbox', owner: 'field-api' },
  dependsOn: ['audit', 'rbac', 'users'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'inbox.resolved', entity: 'inbox_item', group: 'system', label: { en: 'Alert resolved', bn: 'সতর্কতা সমাধান' } },
  ],
  permissions: [{ key: 'inbox.view', description: { en: '"Needs attention" exceptions inbox', bn: 'জরুরি বিষয়ের ইনবক্স' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } }],
  routes: inboxRoutes,
  events: { emits: [], consumes: CONSUMED_EVENTS },
  inboxTypes: [
    { type: 'tag.review', severity: 'medium', label: { en: 'Tag to review', bn: 'ট্যাগ যাচাই' } },
    { type: 'location.proposal', severity: 'low', label: { en: 'Pin to approve', bn: 'পিন অনুমোদন' } },
    // D2 (1.89.0): raised when the inbox is read and the scheduler has not run for 20 minutes
    { type: 'system.scheduler_stale', severity: 'high', label: { en: 'Scheduled jobs not running', bn: 'নির্ধারিত কাজ চলছে না' } },
  ],
  migrations: [
    indexMigration('20261115-0001-inbox-indexes', [
      { collection: 'inbox_items', key: { key: 1 }, options: { unique: true } },
      { collection: 'inbox_items', key: { branchId: 1, status: 1, severityRank: -1, _id: -1 } },
    ]),
  ],
  init() {
    subscribe();
  },
};
