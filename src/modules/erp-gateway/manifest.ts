import type { ModuleManifest } from '../../core/module/types.js';
import { z } from 'zod';
import { registerOutboxHandler } from '../../core/events/outbox.js';
import { indexMigration } from '../../core/db/migrations.js';
import { erpRoutes } from './routes.js';
import { handlePostPayment, onPostPaymentGaveUp, reconcileNightly } from './service.js';
import { OUTBOX_REFRESH, OUTBOX_SYNC, handleRefreshCustomer, handleSyncRequest, runDeltaSync } from './freshness.js';

export const manifest: ModuleManifest = {
  name: 'erp-gateway',
  version: '1.0.0',
  core: true,
  description: 'The only integration point with the Laravel ERP (ADR-005)',
  dependsOn: ['settings'],
  permissions: [
    { key: 'erp.sync', description: { en: 'Pull the latest customer data from the ERP now ("Sync from ERP")', bn: 'ERP থেকে এখনই সর্বশেষ গ্রাহক তথ্য আনা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
  ],
  routes: erpRoutes,
  events: {
    emits: [
      'erp.branches.synced',
      'erp.customer.synced',
      'erp.reconcile.completed',
      'erp.payment.posting',
      'erp.payment.posted',
      'erp.payment.rejected',
      'erp.payment.retrying',
      'erp.payment.failed',
      'erp.payment.deferred',
      'erp.auth_failed',
    ],
    consumes: ['outbox:erp.post_payment', 'outbox:erp.refresh_customer', 'outbox:erp.sync_request'],
  },
  settings: [
    { key: 'erp.recordOnly', label: { en: 'ERP record-only mode', bn: 'ERP শুধু রেকর্ড মোড' }, help: { en: 'On: collections are only recorded in FOS and not posted to the ERP (fallback while the ERP is down).', bn: 'চালু থাকলে কালেকশন শুধু FOS-এ থাকবে, ERP-তে পোস্ট হবে না (ERP বন্ধ থাকলে)।' }, group: 'erp', type: 'bool', default: false, description: 'FR-ERP-005 record-only fallback' },
    { key: 'erp.staleAfterMin', label: { en: 'ERP data is old after', bn: 'ERP ডেটা পুরনো হয়' }, help: { en: 'ERP numbers older than this are marked as old.', bn: 'এর চেয়ে পুরনো ERP সংখ্যাকে পুরনো দেখানো হবে।' }, group: 'erp', unit: 'min', min: 1, type: 'int', default: 15, description: 'FR-ERP-004 admin header warning' },
    {
      key: 'erp.customerScope', label: { en: 'ERP customers pulled', bn: 'কোন ERP কাস্টমার আনা হবে' }, help: { en: 'All customers and invoices, or only customers with an installment or credit invoice.', bn: 'সব কাস্টমার ও ইনভয়েস, নাকি শুধু কিস্তি বা বাকি ইনভয়েসের কাস্টমার।' }, group: 'erp', optionLabels: { all: { en: 'All customers', bn: 'সব কাস্টমার' }, receivables: { en: 'Only with dues', bn: 'শুধু বাকি আছে এমন' } },
      type: 'enum',
      enum: ['receivables', 'all'],
      default: 'all',
      description:
        'FR-ERP-008 (1.44.0, owner decision 2026-11-23): which ERP customers and invoices are pulled. all (default) = every customer and every invoice, cash sales included (shown, never due); receivables = only customers with an installment or credit invoice (the pull before 1.44.0). A change makes the next pull start over for every branch',
    },
    {
      key: 'erp.freshPullMaxAgeSec', label: { en: 'Refresh from ERP after', bn: 'ERP থেকে রিফ্রেশ' }, help: { en: 'Pull-to-refresh asks the ERP first only when its last sync is older than this.', bn: 'শেষ সিঙ্ক এর চেয়ে পুরনো হলে টেনে রিফ্রেশে ERP থেকে নতুন তথ্য আনা হয়।' }, group: 'erp', unit: 's', min: 0, max: 3600,
      type: 'int',
      default: 60,
      schema: z.number().int().min(0).max(3600),
      description: 'FR-ERP-012 (1.56.0): pull-to-refresh (GET /sync/pull?fresh=true) runs a short ERP sync first only when the last one ended longer ago than this; 0..3600 seconds',
    },
    {
      key: 'erp.freshFetchTimeoutSec', label: { en: 'ERP wait time', bn: 'ERP অপেক্ষার সময়' }, help: { en: 'How long a live customer read waits for the ERP before cached data is shown.', bn: 'ক্যাশ দেখানোর আগে ERP-র জন্য কতক্ষণ অপেক্ষা।' }, group: 'erp', unit: 's', min: 1, max: 20,
      type: 'int',
      default: 8,
      schema: z.number().int().min(1).max(20),
      description: 'FR-ERP-010/012 (1.56.0): how long a live fetch of one customer waits for the ERP (webhook, GET /customers/{id}?fresh=true) before the cache is used and the refresh is queued; 1..20 seconds',
    },
    {
      key: 'erp.hrSync', label: { en: 'Use ERP HR and payroll', bn: 'ERP HR ও বেতন ব্যবহার' }, help: { en: 'On: attendance goes to the ERP and day results, payslips and targets come from it.', bn: 'চালু থাকলে হাজিরা ERP-তে যায় এবং দিনের ফল, বেতন স্লিপ ও টার্গেট ERP থেকে আসে।' }, group: 'erp',
      type: 'bool',
      default: false,
      description:
        'FR-HR-001..006 (1.59.0, ADR-077): use the ERP HR attendance v2 and payroll v2 APIs. On: attendance events and corrections are sent to the ERP, the ERP day results, month summary, shifts, weekly offs, holidays, off-day plans, payslips, advances, targets and performance are read from it. Off (default): nothing is sent, the /hr routes answer 403 FEATURE_DISABLED and attendance stays as derived by FOS. Turn on after HR_ATTENDANCE_V2_ENABLED / PAYROLL_V2_ENABLED are on in the ERP and the integration user has field-api.hr-write',
    },
    {
      key: 'erp.hrCacheMin', label: { en: 'ERP HR cache time', bn: 'ERP HR ক্যাশ সময়' }, help: { en: 'ERP HR answers younger than this are served from FOS.', bn: 'এর চেয়ে নতুন ERP HR তথ্য FOS থেকে দেখানো হয়।' }, group: 'erp', unit: 'min', min: 1, max: 1440,
      type: 'int',
      default: 10,
      schema: z.number().int().min(1).max(1440),
      description: 'FR-HR-002 (1.59.0): an ERP HR read (day results, summary, rules, payslips, targets, performance) younger than this is served from the FOS cache; the ERP webhook refreshes it sooner; 1..1440 minutes',
    },
  ],
  migrations: [
    // 1.56.0 (ADR-074): webhook event ids, kept 7 days so repeats do nothing.
    indexMigration('20261130-0001-erp-webhook-events-ttl', [{ collection: 'erp_webhook_events', key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } }]),
  ],
  jobs: [
    // 1.45.0 (owner request 2026-11-23): every 2 minutes, so the app is fresh without anyone pressing "Sync from ERP".
    // In a serverless cron call the run gets the call's time left (budgetMs) and resumes on the next call (1.17.0).
    // 1.56.0: reads the ERP change list first (when the ERP has one), then the delta sync in the time left.
    { name: 'erp.delta-sync', schedule: '*/2 * * * *', catchUpMin: 10, handler: async (o) => void (await runDeltaSync(o?.budgetMs !== undefined ? { budgetMs: o.budgetMs } : {})) },
    // Every 5 minutes from 02:00 to 05:55 Dhaka: a part per call inside the call's budget until the night's run is
    // done, then nothing until the next night. One slot at 02:00 could not finish inside a 60 s function.
    { name: 'erp.nightly-reconcile', schedule: '*/5 2-5 * * *', catchUpMin: 10, heavy: true, handler: async (o) => reconcileNightly(o?.budgetMs !== undefined ? { budgetMs: o.budgetMs } : {}) },
  ],
  init() {
    registerOutboxHandler('erp.post_payment', handlePostPayment, onPostPaymentGaveUp, { priority: true });
    registerOutboxHandler(OUTBOX_REFRESH, handleRefreshCustomer);
    registerOutboxHandler(OUTBOX_SYNC, handleSyncRequest);
  },
};
