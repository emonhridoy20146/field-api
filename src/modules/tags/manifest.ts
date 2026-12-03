import type { ModuleManifest } from '../../core/module/types.js';
import { syncMutations } from './sync.js';
import { ctx } from '../../core/context/index.js';
import { indexMigration } from '../../core/db/migrations.js';
import { tagRoutes } from './routes.js';
import { onBalanceCleared } from './service.js';

export const manifest: ModuleManifest = {
  name: 'tags',
  version: '1.0.0',
  description: 'Bad-customer tag, history, approval mode and balance-cleared reviews (FR-TAG-*)',
  featureFlag: { key: 'module.tags', default: false, description: 'Bad-customer tagging', owner: 'field-api' },
  dependsOn: ['audit', 'settings', 'rbac', 'users', 'customers'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'tag.changed', entity: 'customer', group: 'customers', label: { en: 'Customer tag changed', bn: 'কাস্টমার ট্যাগ পরিবর্তন' } },
    { action: 'tag.requested', entity: 'customer', group: 'customers', label: { en: 'Customer tag requested', bn: 'কাস্টমার ট্যাগ অনুরোধ' } },
    { action: 'tag.review.approved', entity: 'customer', group: 'customers', label: { en: 'Customer tag approved', bn: 'কাস্টমার ট্যাগ অনুমোদন' } },
    { action: 'tag.review.rejected', entity: 'customer', group: 'customers', label: { en: 'Customer tag rejected', bn: 'কাস্টমার ট্যাগ বাতিল' } },
  ],
  permissions: [
    { key: 'tag.view', description: { en: 'See bad-customer suggestion, tag and history', bn: 'খারাপ গ্রাহক ট্যাগ ও ইতিহাস দেখা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true, viewer: true } },
    { key: 'tag.set', description: { en: 'Tag/untag a customer (reason required)', bn: 'গ্রাহক ট্যাগ/আনট্যাগ (কারণসহ)' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true } },
    { key: 'tag.approve', description: { en: 'Review staff tags and balance-cleared prompts', bn: 'ট্যাগ পর্যালোচনা ও অনুমোদন' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
  ],
  routes: tagRoutes,
  events: { emits: ['tag.changed', 'tag.review_requested', 'tag.review_decided'], consumes: ['customer.balance_cleared'] },
  settings: [{ key: 'tags.requireApproval', label: { en: 'Staff tags need approval', bn: 'স্টাফের ট্যাগে অনুমোদন' }, help: { en: 'On: a tag set by staff waits for a manager.', bn: 'চালু থাকলে স্টাফের ট্যাগ ম্যানেজারের অনুমোদনের অপেক্ষায় থাকে।' }, group: 'customers', type: 'bool', default: false, branchOverridable: true, exposeToApp: true, description: 'FR-TAG-007 staff tags need approval' }],
  inboxTypes: [{ type: 'tag.review', severity: 'medium', label: { en: 'Tag to review', bn: 'ট্যাগ যাচাই' } }],
  notificationTypes: [{ type: 'tag.balance_cleared' }, { type: 'tag.review_requested' }, { type: 'tag.review_decided' }],
  syncMutations,
  migrations: [
    indexMigration('20261115-0001-tags-indexes', [
      { collection: 'tag_events', key: { customerId: 1, at: -1 } },
      { collection: 'tag_reviews', key: { status: 1, branchId: 1, createdAt: 1 } },
      { collection: 'tag_reviews', key: { customerId: 1, kind: 1, status: 1 } },
    ]),
  ],
  init() {
    ctx().bus.on('customer.balance_cleared', async (p) => onBalanceCleared(p as { customerId: string; branchId: string | null; tagged: boolean }));
  },
};
