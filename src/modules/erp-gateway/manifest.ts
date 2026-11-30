import type { ModuleManifest } from '../../core/module/types.js';
import { z } from 'zod';
import { registerOutboxHandler } from '../../core/events/outbox.js';
import { indexMigration } from '../../core/db/migrations.js';
import { erpRoutes } from './routes.js';
import { handlePostPayment, onPostPaymentGaveUp, reconcile } from './service.js';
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
    { key: 'erp.recordOnly', type: 'bool', default: false, description: 'FR-ERP-005 record-only fallback' },
    { key: 'erp.staleAfterMin', type: 'int', default: 15, description: 'FR-ERP-004 admin header warning' },
    {
      key: 'erp.customerScope',
      type: 'enum',
      enum: ['receivables', 'all'],
      default: 'all',
      description:
        'FR-ERP-008 (1.44.0, owner decision 2026-11-23): which ERP customers and invoices are pulled. all (default) = every customer and every invoice, cash sales included (shown, never due); receivables = only customers with an installment or credit invoice (the pull before 1.44.0). A change makes the next pull start over for every branch',
    },
    {
      key: 'erp.freshPullMaxAgeSec',
      type: 'int',
      default: 60,
      schema: z.number().int().min(0).max(3600),
      description: 'FR-ERP-012 (1.56.0): pull-to-refresh (GET /sync/pull?fresh=true) runs a short ERP sync first only when the last one ended longer ago than this; 0..3600 seconds',
    },
    {
      key: 'erp.freshFetchTimeoutSec',
      type: 'int',
      default: 8,
      schema: z.number().int().min(1).max(20),
      description: 'FR-ERP-010/012 (1.56.0): how long a live fetch of one customer waits for the ERP (webhook, GET /customers/{id}?fresh=true) before the cache is used and the refresh is queued; 1..20 seconds',
    },
    {
      key: 'erp.hrSync',
      type: 'bool',
      default: false,
      description:
        'FR-HR-001..006 (1.59.0, ADR-077): use the ERP HR attendance v2 and payroll v2 APIs. On: attendance events and corrections are sent to the ERP, the ERP day results, month summary, shifts, weekly offs, holidays, off-day plans, payslips, advances, targets and performance are read from it. Off (default): nothing is sent, the /hr routes answer 403 FEATURE_DISABLED and attendance stays as derived by FOS. Turn on after HR_ATTENDANCE_V2_ENABLED / PAYROLL_V2_ENABLED are on in the ERP and the integration user has field-api.hr-write',
    },
    {
      key: 'erp.hrCacheMin',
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
    { name: 'erp.nightly-reconcile', schedule: '0 2 * * *', heavy: true, handler: async () => void (await reconcile()) },
  ],
  init() {
    registerOutboxHandler('erp.post_payment', handlePostPayment, onPostPaymentGaveUp);
    registerOutboxHandler(OUTBOX_REFRESH, handleRefreshCustomer);
    registerOutboxHandler(OUTBOX_SYNC, handleSyncRequest);
  },
};
