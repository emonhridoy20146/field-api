import type { ModuleManifest } from '../../core/module/types.js';
import { syncMutations } from './sync.js';
import { ctx } from '../../core/context/index.js';
import { indexMigration } from '../../core/db/migrations.js';
import type { AuthUser } from '../../core/security/types.js';
import { registerDetailContributor, registerListEnricher, registerTimelineSource } from '../customers/index.js';
import { registerSummaryContributor } from '../handovers/index.js';
import { replaceUntouchedGlobal } from '../settings/index.js';
import { promiseRoutes } from './routes.js';
import * as s from './service.js';

export const manifest: ModuleManifest = {
  name: 'promises',
  version: '1.0.0',
  description: 'Promise-to-pay with supersede, reminders, nightly evaluation and customer promise cycles and history (FR-PRM-001..003, FR-PRM-007, FR-PRM-009)',
  featureFlag: { key: 'module.promises', default: false, description: 'Promises to pay', owner: 'field-api' },
  dependsOn: ['settings', 'users', 'customers', 'collections', 'handovers', 'audit', 'inbox'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'promise.created', entity: 'promise', group: 'money', label: { en: 'Promise recorded', bn: 'প্রতিশ্রুতি রেকর্ড' } },
  ],
  permissions: [
    { key: 'promise.create', description: { en: 'Record/update promise-to-pay', bn: 'প্রতিশ্রুতি রেকর্ড' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true } },
    { key: 'promise.view', description: { en: 'View promises in scope', bn: 'প্রতিশ্রুতি দেখা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, field_staff: true, viewer: true } },
  ],
  routes: promiseRoutes,
  events: { emits: ['promise.created', 'promise.kept', 'promise.broken', 'promise.due', 'promise.follow_up_overdue'], consumes: ['customer.payments_synced', 'handover.accepted', 'handover.reverted', 'collection.received', 'collection.voided', 'collection.withdrawn', 'collection.edited'] },
  settings: [
    // 1.54.0 (owner decision 2026-11-30): grace 0, a promise not paid by the end of its date is judged at 00:30 next day.
    { key: 'promises.graceDays', label: { en: 'Promise grace days', bn: 'প্রতিশ্রুতির অতিরিক্ত দিন' }, help: { en: 'Days after the promised date before a promise counts as broken.', bn: 'প্রতিশ্রুত তারিখের পর এত দিন পর প্রতিশ্রুতি ভাঙা ধরা হয়।' }, group: 'promises', unit: 'd', min: 0, type: 'int', default: 0, branchOverridable: true, exposeToApp: true, description: 'FR-PRM-003 grace days after the promised date (default 0 since 1.54.0)' },
    { key: 'promises.followUpAlertDays', label: { en: 'Follow-up alert after', bn: 'ফলো-আপ সতর্কতা' }, help: { en: 'Days after a broken promise without a follow-up before the office is alerted.', bn: 'ভাঙা প্রতিশ্রুতির পর ফলো-আপ না হলে এত দিন পর অফিসকে জানানো হয়।' }, group: 'promises', unit: 'd', min: 0, type: 'int', default: 2, branchOverridable: true, description: 'FR-PRM-006 Dhaka days after a broken / partially kept promise without a follow-up before the office is alerted' },
  ],
  jobs: [
    // Audit 2026-12-13: every 10 minutes from 00:30 to 02:50 Dhaka within the run's budget; a run with nothing due is one query.
    { name: 'promises.evaluate', schedule: '30,40,50 0 * * *', handler: async (opts) => void (await s.evaluateDue(opts)) },
    { name: 'promises.evaluate-more', schedule: '*/10 1-2 * * *', handler: async (opts) => void (await s.evaluateDue(opts)) },
    // A reminder later than noon is noise: catch up at most 3 hours (1.45.0).
    { name: 'promises.remind', schedule: '0 9 * * *', catchUpMin: 180, handler: async () => void (await s.remindToday()) },
    { name: 'promises.follow-up-alert', schedule: '45 9 * * *', handler: async () => void (await s.followUpAlert()) },
  ],
  notificationTypes: [{ type: 'promise.due' }, { type: 'promise.broken' }],
  inboxTypes: [
    { type: 'promise.broken', severity: 'medium', label: { en: 'Broken promise', bn: 'ভাঙা প্রতিশ্রুতি' } },
    { type: 'promise.no_follow_up', severity: 'medium', label: { en: 'No follow-up after broken promise', bn: 'ভাঙা প্রতিশ্রুতির ফলো-আপ নেই' } },
  ],
  syncEntities: [
    {
      entity: 'promise',
      load: async (ids: string[], user: AuthUser) => {
        const out = new Map<string, Record<string, unknown>>();
        for (const id of ids) await s.get(user, id).then((v) => out.set(id, v), () => undefined);
        return out;
      },
      snapshot: s.syncSnapshot,
    },
  ],
  syncMutations,
  migrations: [
    indexMigration('20261115-0001-promises-indexes', [
      { collection: 'promises', key: { clientId: 1 }, options: { unique: true } },
      { collection: 'promises', key: { customerId: 1, status: 1 } },
      { collection: 'promises', key: { ownerId: 1, status: 1, promisedDate: 1 } },
      { collection: 'promises', key: { branchId: 1, promisedDate: 1, status: 1 } },
      { collection: 'promises', key: { status: 1, promisedDate: 1 } },
    ]),
    // 1.45.0 (FR-PRM-006): brokenWithoutFollowUp lists, the follow-up alert job and a promise's follow-ups.
    indexMigration('20261123-0001-promises-follow-up-indexes', [
      { collection: 'promises', key: { status: 1, followUpId: 1, closedAt: -1 } },
      { collection: 'promises', key: { followUpOf: 1 } },
      { collection: 'promises', key: { customerId: 1, createdAt: -1 } },
    ]),
    // 1.54.0 (FR-PRM-007): GET /promises?customerId= history pages (newest first by _id).
    indexMigration('20261130-0001-promises-history-index', [{ collection: 'promises', key: { customerId: 1, _id: -1 } }]),
    // 1.62.0 (FR-PRM-008, FR-REP-012): promises a person made in a period; broken promises of a period by branch.
    indexMigration('20261203-0001-promises-activity-indexes', [
      { collection: 'promises', key: { createdBy: 1, createdDate: 1 } },
      { collection: 'promises', key: { status: 1, branchId: 1, promisedDate: 1 } },
    ]),
    // 1.54.0: the old default 1 stored as a global value by a system write (never saved by a person) becomes 0.
    // A value an admin saved, and branch overrides, are kept: the owner changes those in Settings.
    { id: '20261130-0002-grace-days-zero', up: async () => void (await replaceUntouchedGlobal('promises.graceDays', 1, 0)) },
    // 1.54.0 (FR-PRM-007, ADR-072): every customer with a promise gets its cycle once; changed customers go through
    // the change feed so phones receive `promiseCycle` as ordinary deltas (no resync floor).
    { id: '20261130-0003-promise-cycle-backfill', up: async () => void (await s.recomputeAllCycles()) },
    // 1.64.0 (FR-PRM-009): stored cycles get the latest promise's owner (`promiseCycle.latest.owner`); changed
    // customers reach phones through the change feed as ordinary deltas.
    { id: '20261203-0002-promise-cycle-owner', up: async () => void (await s.recomputeAllCycles()) },
  ],
  init() {
    const bus = ctx().bus;
    bus.on('customer.payments_synced', async (p) => s.onPaymentsSynced(p.customerId as string));
    bus.on('handover.accepted', async (p) => s.onHandoverAccepted(p as never));
    bus.on('handover.reverted', async (p) => void (await s.onHandoverReverted(p as never)));
    // FR-PRM-007: field money arriving or going away moves the customer on or off the broken list.
    for (const e of ['collection.received', 'collection.voided', 'collection.withdrawn', 'collection.edited'])
      bus.on(e, async (p) => void (typeof p.customerId === 'string' ? await s.recomputeCycle(p.customerId) : undefined));
    registerListEnricher(async (ids) => new Map([...(await s.openByCustomer(ids))].map(([k, v]) => [k, { openPromise: v }])));
    registerListEnricher(async (ids) => new Map([...(await s.monthByCustomer(ids))].map(([k, v]) => [k, { monthPromises: v }])));
    registerTimelineSource(async (customerId, _u, before, limit) => s.timelineItems(customerId, before, limit));
    registerDetailContributor(async (c) => ({ recentPromises: await s.recentPromises(c.id) }));
    registerSummaryContributor(async (p) => ({ openPromises: await s.openCount(p.customerIds) }));
  },
};
