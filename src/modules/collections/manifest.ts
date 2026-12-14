import type { ModuleManifest } from '../../core/module/types.js';
import { syncMutations } from './sync.js';
import { ctx } from '../../core/context/index.js';
import { raiseResyncFloor } from '../../core/changefeed/index.js';
import { indexMigration } from '../../core/db/migrations.js';
import type { AuthUser } from '../../core/security/types.js';
import { registerDetailContributor, registerListEnricher, registerMonthPendingSource, registerTimelineSource } from '../customers/index.js';
import { registerSummaryContributor } from '../handovers/index.js';
import { collectionRoutes } from './routes.js';
import * as s from './service.js';

export const manifest: ModuleManifest = {
  name: 'collections',
  version: '1.0.0',
  description: 'Field collections: idempotent record, ERP posting via outbox, conflicts, void, resolve (FR-COL-*)',
  featureFlag: { key: 'module.collections', default: false, description: 'Field collections', owner: 'field-api' },
  dependsOn: ['audit', 'settings', 'branches', 'users', 'rbac', 'customers', 'erp-gateway', 'handovers', 'devices'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'collection.received', entity: 'collection', group: 'money', label: { en: 'Collection received', bn: 'কালেকশন গ্রহণ' } },
    { action: 'collection.edited', entity: 'collection', group: 'money', label: { en: 'Collection edited', bn: 'কালেকশন সম্পাদনা' } },
    { action: 'collection.voided', entity: 'collection', group: 'money', label: { en: 'Collection voided', bn: 'কালেকশন বাতিল' } },
    { action: 'collection.withdrawn', entity: 'collection', group: 'money', label: { en: 'Collection withdrawn by staff', bn: 'স্টাফ কালেকশন ফেরত নিয়েছেন' } },
    { action: 'collection.posted', entity: 'collection', group: 'money', label: { en: 'Collection posted to ERP', bn: 'কালেকশন ERP-তে পোস্ট' } },
    { action: 'collection.posting_failed', entity: 'collection', group: 'money', label: { en: 'Collection posting failed', bn: 'কালেকশন পোস্ট ব্যর্থ' } },
    { action: 'collection.conflict', entity: 'collection', group: 'money', label: { en: 'Collection in conflict', bn: 'কালেকশনে সমস্যা' } },
    { action: 'collection.reversed_in_erp', entity: 'collection', group: 'money', label: { en: 'Collection reversed in ERP', bn: 'ERP-তে কালেকশন ফেরত' } },
    { action: 'collection.resolved.post_to_plan', entity: 'collection', group: 'money', label: { en: 'Conflict solved: posted to a plan', bn: 'সমস্যা সমাধান: প্ল্যানে পোস্ট' } },
    { action: 'collection.resolved.post_as_advance', entity: 'collection', group: 'money', label: { en: 'Conflict solved: posted as advance', bn: 'সমস্যা সমাধান: অগ্রিম হিসেবে পোস্ট' } },
    { action: 'collection.resolved.retry_post', entity: 'collection', group: 'money', label: { en: 'Conflict solved: posting retried', bn: 'সমস্যা সমাধান: আবার পোস্ট' } },
    { action: 'collection.resolved.refund', entity: 'collection', group: 'money', label: { en: 'Conflict solved: refunded', bn: 'সমস্যা সমাধান: টাকা ফেরত' } },
    { action: 'collection.resolved.void', entity: 'collection', group: 'money', label: { en: 'Conflict solved: voided', bn: 'সমস্যা সমাধান: বাতিল' } },
  ],
  permissions: [
    { key: 'collection.record', description: { en: 'Record a field collection', bn: 'মাঠে টাকা আদায় রেকর্ড' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true } },
    { key: 'collection.view', description: { en: 'View collections in scope (the branch for FS)', bn: 'আদায় দেখা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true, viewer: true } },
    { key: 'collection.void', description: { en: 'Void a collection not yet posted to ERP', bn: 'পোস্টের আগে আদায় বাতিল' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
    { key: 'collection.withdraw', description: { en: 'Withdraw (delete) your own cash collection until it is deposited', bn: 'জমার আগে নিজের নগদ আদায় বাতিল' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true } },
    { key: 'collection.edit', description: { en: 'Correct the amount, note or payer of your own cash collection until it is deposited', bn: 'জমার আগে নিজের নগদ আদায় সংশোধন' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true } },
    { key: 'collection.resolve', description: { en: 'Resolve collection conflicts', bn: 'আদায়ের সমস্যা সমাধান' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
  ],
  routes: collectionRoutes,
  events: {
    emits: ['collection.received', 'collection.posted', 'collection.conflict', 'collection.posting_failed', 'collection.voided', 'collection.withdrawn', 'collection.edited', 'collection.resolved', 'collection.reversed', 'collection.posted_after_close'],
    consumes: ['erp.payment.posting', 'erp.payment.posted', 'erp.payment.rejected', 'erp.payment.retrying', 'erp.payment.failed', 'erp.payment.deferred', 'customer.payments_synced'],
  },
  settings: [
    { key: 'collections.geofenceM', label: { en: 'Far-from-pin distance', bn: 'পিন থেকে দূরত্ব' }, help: { en: 'A collection farther than this from the customer pin is flagged.', bn: 'কাস্টমার পিন থেকে এর বেশি দূরে কালেকশন হলে চিহ্নিত হয়।' }, group: 'collections', unit: 'm', min: 0, type: 'int', default: 300, branchOverridable: true, exposeToApp: true, description: 'FR-COL-013 far_from_pin radius' },
    { key: 'collections.txnRefPatterns', label: { en: 'Transaction ID formats', bn: 'লেনদেন আইডির ধরন' }, help: { en: 'Allowed formats of mobile banking transaction IDs, per method.', bn: 'প্রতিটি মোবাইল ব্যাংকিং পদ্ধতির লেনদেন আইডির ধরন।' }, group: 'collections', type: 'json', default: {}, exposeToApp: true, description: 'Overrides of per-method transaction id regex' },
    { key: 'collections.shareManagerPhone', label: { en: 'Staff can call their manager', bn: 'স্টাফ ম্যানেজারকে ফোন করতে পারবে' }, help: { en: "Show the branch manager's phone to staff on a collection problem, for a call button. Off: name only; staff send a request in the app instead.", bn: 'আদায়ে সমস্যা হলে স্টাফকে শাখা ম্যানেজারের ফোন নম্বর দেখানো (কল বোতামের জন্য)। বন্ধ: শুধু নাম; স্টাফ অ্যাপে অনুরোধ পাঠাবে।' }, group: 'collections', type: 'bool', default: true, branchOverridable: true, description: 'FR-COL-019 (1.105.0): GET /collections/contacts returns the phone of the branch manager(s) who hold collection.resolve; on by default (owner decision 2026-12-14, OD-45); off = phone null, org-wide or per branch' },
    { key: 'collections.photoRequiredAbovePoisha', label: { en: 'Photo needed above', bn: 'এর বেশি হলে ছবি' }, help: { en: 'The app asks for a receipt photo above this amount. 0 = never.', bn: 'এর বেশি টাকায় অ্যাপ রসিদের ছবি চাইবে। ০ = কখনো না।' }, group: 'collections', unit: 'poisha', min: 0, type: 'int', default: 0, branchOverridable: true, exposeToApp: true, description: 'App requires a photo above this amount (0 = off); server never rejects for it' },
  ],
  jobs: [{ name: 'collections.requeue-stuck', schedule: '*/10 * * * *', handler: async () => void (await s.requeueStuck()) }],
  inboxTypes: [
    { type: 'collection.conflict', severity: 'high', label: { en: 'Collection conflict', bn: 'আদায়ে সমস্যা' } },
    { type: 'collection.posting_failed', severity: 'critical', label: { en: 'Not posted to ERP', bn: 'ERP-তে পোস্ট হয়নি' } },
    { type: 'collection.flagged', severity: 'medium', label: { en: 'Suspicious collection', bn: 'সন্দেহজনক আদায়' } },
  ],
  notificationTypes: [{ type: 'collection.conflict' }, { type: 'collection.resolved' }, { type: 'collection.voided' }, { type: 'collection.reversed' }],
  syncEntities: [
    {
      entity: 'collection',
      load: async (ids: string[], user: AuthUser) => {
        const out = new Map<string, Record<string, unknown>>();
        for (const id of ids) {
          try {
            out.set(id, await s.get(user, id));
          } catch {
            /* out of scope → tombstone */
          }
        }
        return out;
      },
      snapshot: s.syncSnapshot,
    },
  ],
  syncMutations,
  migrations: [
    indexMigration('20261115-0001-collections-indexes', [
      { collection: 'collections', key: { idempotencyKey: 1 }, options: { unique: true } },
      { collection: 'collections', key: { receiptNo: 1 }, options: { unique: true } },
      { collection: 'collections', key: { collectorId: 1, businessDate: -1 } },
      { collection: 'collections', key: { branchId: 1, businessDate: -1, status: 1 } },
      { collection: 'collections', key: { customerId: 1, recordedAt: -1 } },
      { collection: 'collections', key: { status: 1, 'erp.attempts': 1 } },
      { collection: 'collections', key: { method: 1, transactionRef: 1 }, options: { sparse: true } },
      { collection: 'collections', key: { 'erp.paymentId': 1 }, options: { sparse: true } },
      { collection: 'receipt_blocks', key: { userId: 1, businessDate: -1 } },
    ]),
    // C1: the cash in hand reads only a person's cash not handed in yet (works without it, only slower)
    indexMigration('20261213-0001-cash-in-hand-index', [{ collection: 'collections', key: { collectorId: 1, 'deposit.id': 1, method: 1, recordedAt: 1 } }]),
    // Audit 2026-12-13 (item 6): GET /collections' default order, per branch and for all-branch users (works without them).
    indexMigration('20261213-0002-collections-list-order', [
      { collection: 'collections', key: { branchId: 1, recordedAt: -1, _id: -1 } },
      { collection: 'collections', key: { recordedAt: -1, _id: -1 } },
    ]),
  ],
  async init() {
    // ADR-046: phones that took their snapshot when staff held only their own records reload once.
    await raiseResyncFloor('branch-wide-activity');
    const bus = ctx().bus;
    bus.on('erp.payment.posting', async (p) => s.onPosting(p as never));
    bus.on('erp.payment.posted', async (p) => s.onPosted(p as never));
    bus.on('erp.payment.rejected', async (p) => s.onRejected(p as never));
    bus.on('erp.payment.retrying', async (p) => s.onRetrying(p as never));
    bus.on('erp.payment.failed', async (p) => s.onFailed(p as never));
    bus.on('erp.payment.deferred', async (p) => s.onDeferred(p as never));
    bus.on('customer.payments_synced', async (p) => s.onPaymentsSynced(p as never));
    registerListEnricher(async (ids) => new Map([...(await s.pendingByCustomer(ids))].map(([k, v]) => [k, { pendingFieldPoisha: v }])));
    registerListEnricher(async (ids) => new Map([...(await s.monthPendingByCustomer(ids))].map(([k, v]) => [k, { monthPendingPoisha: v }])));
    registerListEnricher(async (ids) => new Map([...(await s.monthCollectionsByCustomer(ids))].map(([k, v]) => [k, { monthCollections: v }])));
    registerMonthPendingSource((month) => s.monthPendingCustomerIds(month));
    registerDetailContributor(async (c) => ({ pendingCollections: await s.pendingForDetail(c.id) }));
    registerTimelineSource(async (customerId, _u, before, limit) => s.timelineItems(customerId, before, limit));
    registerSummaryContributor(async (p) => ({ openConflicts: await s.openConflictsFor(p.customerIds) }));
  },
};
