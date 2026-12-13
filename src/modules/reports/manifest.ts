import { z } from 'zod';
import type { ModuleManifest } from '../../core/module/types.js';
import { indexMigration } from '../../core/db/migrations.js';
import { reportRoutes } from './routes.js';
import { snapshotOverdue } from './trends.js';
import { processExports } from './exports.js';

export const manifest: ModuleManifest = {
  name: 'reports',
  version: '1.0.0',
  description: 'Overview dashboard (FR-DSH-001), staff performance with targets, branch trends, reconciliation, leaderboard and own performance, data quality, exports incl. Bangla PDF (FR-REP-001..005, FR-COL-014/015, FR-CUS-009)',
  featureFlag: { key: 'module.reports', default: false, description: 'Dashboard and reports', owner: 'field-api' },
  dependsOn: ['flags', 'audit', 'rbac', 'users', 'branches', 'erp-gateway', 'customers', 'collections', 'visits', 'promises', 'attendance', 'cash', 'inbox', 'location', 'cowork', 'targets', 'settings', 'prospects', 'requests', 'notes', 'devices', 'sync', 'handovers'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'report.export.requested', entity: 'export', group: 'system', label: { en: 'Report exported', bn: 'রিপোর্ট এক্সপোর্ট' } },
  ],
  permissions: [
    { key: 'report.view', description: { en: 'Reports and dashboards in scope', bn: 'রিপোর্ট ও ড্যাশবোর্ড দেখা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, viewer: true } },
    { key: 'report.export', description: { en: 'Export reports (CSV/XLSX/PDF)', bn: 'রিপোর্ট এক্সপোর্ট' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
  ],
  routes: reportRoutes,
  settings: [
    { key: 'reports.leaderboardVisibleToStaff', label: { en: 'Staff see the leaderboard', bn: 'স্টাফ লিডারবোর্ড দেখবে' }, help: { en: 'On: field staff see their branch leaderboard and their own rank.', bn: 'চালু থাকলে স্টাফ নিজের শাখার লিডারবোর্ড ও নিজের র‍্যাংক দেখবে।' }, group: 'reports', type: 'bool', default: false, branchOverridable: true, exposeToApp: true, description: 'FR-REP-005 / OD-15: field staff may see the leaderboard of their branch and their own rank (managers always can)' },
    { key: 'reports.leaderboardScope', label: { en: 'Collection board covers', bn: 'কালেকশন বোর্ডে' }, help: { en: 'Every branch, or only the viewer\'s branches.', bn: 'সব শাখা, নাকি শুধু দর্শকের শাখা।' }, group: 'reports', optionLabels: { all: { en: 'All branches', bn: 'সব শাখা' }, branch: { en: 'Own branches', bn: 'নিজের শাখা' } }, type: 'enum', enum: ['all', 'branch'], default: 'all', exposeToApp: true, description: 'FR-REP-007 the collection board covers every branch for everyone who may open it (all), or only the branches of the viewer (branch)' },
    { key: 'reports.leaderboardMinPresentDays', label: { en: 'Present days to be ranked', bn: 'র‍্যাংকের জন্য উপস্থিত দিন' }, help: { en: 'Present days in the period needed to appear in the ranking.', bn: 'র‍্যাংকিংয়ে আসতে সময়ের মধ্যে এত দিন উপস্থিত থাকতে হবে।' }, group: 'reports', unit: 'd', min: 0, type: 'int', default: 1, branchOverridable: true, description: 'FR-REP-005 present days in the period needed to be ranked' },
    { key: 'reports.cashNotDepositedDays', label: { en: 'Cash not deposited after', bn: 'নগদ জমা না হলে' }, help: { en: 'Cash still in hand after this many days is listed as a stuck item.', bn: 'এত দিন পরও হাতে থাকা নগদ আটকে থাকা কাজের তালিকায় আসবে।' }, group: 'reports', unit: 'd', min: 1, type: 'int', default: 2, schema: z.number().int().min(1).max(60), description: 'FR-REP-014 (1.91.0) GET /reports/stuck-items lists cash_not_deposited for counted cash older than this many days; 1..60' },
    { key: 'reports.dataQualityMaxBranchKm', label: { en: 'Pin far from branch', bn: 'শাখা থেকে দূরের পিন' }, help: { en: 'A customer pin farther than this from the branch is reported.', bn: 'শাখা থেকে এর বেশি দূরের কাস্টমার পিন রিপোর্টে আসে।' }, group: 'reports', unit: 'km', min: 0, type: 'number', default: 30, branchOverridable: true, description: 'FR-CUS-009 a customer pin farther than this from the branch is reported as far_from_branch' },
  ],
  jobs: [
    // The day's closing overdue picture, before midnight changes every status. 23:30 with the half hour to midnight as
    // its window: the cron calls come every 5 minutes or later, and the 9 minutes after 23:50 it had were missed on
    // a late night, leaving a hole in the overdue history that cannot be rebuilt.
    { name: 'reports.overdue-snapshot', schedule: '30 23 * * *', catchUpMin: 29, handler: async () => void (await snapshotOverdue()) },
    // Heavy: after the quick jobs, with what is left of the call's time.
    { name: 'reports.exports', schedule: '* * * * *', catchUpMin: 5, heavy: true, handler: async (o) => void (await processExports(5, o?.budgetMs)) },
  ],
  migrations: [
    indexMigration('20261116-0001-reports-indexes', [
      { collection: 'overdue_snapshots', key: { businessDate: 1, branchId: 1 }, options: { unique: true } },
      { collection: 'exports', key: { status: 1, createdAt: 1 } },
      { collection: 'exports', key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } },
    ]),
    // 1.62.0 (FR-REP-012): cached ERP performance answers expire 40 days after they were fetched.
    indexMigration('20261203-0001-report-erp-cache-ttl', [{ collection: 'report_erp_cache', key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } }]),
  ],
};
