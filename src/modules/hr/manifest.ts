import type { ModuleManifest } from '../../core/module/types.js';
import type { AuthUser } from '../../core/security/types.js';
import { ctx } from '../../core/context/index.js';
import { businessDate } from '../../core/time/index.js';
import { registerOutboxHandler } from '../../core/events/outbox.js';
import { indexMigration } from '../../core/db/migrations.js';
import { registerErpEventHandler } from '../erp-gateway/index.js';
import { registerAttendanceOverrideErpPort } from '../attendance/index.js';
import { hrRoutes } from './routes.js';
import * as s from './service.js';

/** A change-feed id `<userId>:<YYYY-MM>` of the caller (sync loaders only ever load the caller's own HR data). */
const ownMonth = (id: string, user: AuthUser): string | null => {
  const [userId, month] = id.split(':');
  return userId === user.id && month ? month : null;
};

/** Loads each id with `load`; an id whose ERP answer cannot be read now is skipped (the phone keeps its copy). */
async function loadOwn(ids: string[], user: AuthUser, load: (month: string) => Promise<Record<string, unknown>>) {
  const out = new Map<string, Record<string, unknown>>();
  for (const id of ids) {
    const month = ownMonth(id, user);
    if (!month) continue;
    try {
      out.set(id, { id, ...(await load(month)) });
    } catch (e) {
      ctx().logger.warn({ err: e }, 'hr sync load skipped');
    }
  }
  return out;
}

/**
 * 1.59.0 (FR-HR-001..006, ADR-077). A core module like erp-gateway: it does nothing until setting `erp.hrSync` is on
 * (the owner's switch, after the ERP flags HR_ATTENDANCE_V2_ENABLED / PAYROLL_V2_ENABLED are on), so it needs no flag.
 */
export const manifest: ModuleManifest = {
  name: 'hr',
  version: '1.0.0',
  core: true,
  description: 'ERP HR attendance v2 + payroll v2: attendance sent to the ERP, ERP day results, schedule, off-day plans, payslips, targets and performance read back (FR-HR-001..006)',
  dependsOn: ['erp-gateway', 'settings', 'users', 'branches', 'audit', 'attendance', 'reports'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'hr.rules_set', entity: 'user', group: 'attendance', label: { en: 'Shift and weekly off set in ERP', bn: 'ERP-তে শিফট ও সাপ্তাহিক ছুটি নির্ধারণ' } },
    { action: 'hr.off_day_plan_set', entity: 'user', group: 'attendance', label: { en: 'Off-day plan set', bn: 'ছুটির দিনের পরিকল্পনা' } },
    { action: 'hr.target_set', entity: 'user', group: 'targets', label: { en: 'Monthly ERP target set', bn: 'মাসিক ERP টার্গেট নির্ধারণ' } },
  ],
  permissions: [
    {
      key: 'payroll.view',
      description: { en: "View staff payslips and salary advances from the ERP (in scope)", bn: 'ERP থেকে কর্মীদের বেতন স্লিপ ও অগ্রিম দেখা' },
      defaults: { super_admin: true },
    },
  ],
  routes: hrRoutes,
  events: {
    emits: ['hr.attendance_override_synced'],
    consumes: ['attendance.event', 'attendance.auto_closed', 'attendance.corrected', 'attendance.overridden', 'outbox:hr.push_day', 'outbox:hr.push_correction', 'outbox:hr.push_override'],
  },
  jobs: [{ name: 'hr.send-unlinked', schedule: '17 * * * *', handler: async () => void (await s.resendUnlinked()) }],
  syncEntities: [
    // 1.59.0: pushed when the ERP says a day, the schedule, a payslip or a target changed (ERP webhook).
    { entity: 'hr_month', load: async (ids, user) => loadOwn(ids, user, async (month) => s.myAttendance(user, month)) },
    { entity: 'payslip', load: async (ids, user) => loadOwn(ids, user, async (month) => s.myPayslips(user, month)) },
    { entity: 'hr_performance', load: async (ids, user) => loadOwn(ids, user, async (month) => s.myPerformance(user, month)) },
    {
      entity: 'hr_schedule',
      load: async (ids, user) => {
        const out = new Map<string, Record<string, unknown>>();
        if (ids.includes(user.id)) out.set(user.id, { id: user.id, ...(await s.mySchedule(user, businessDate(ctx().clock.now()).slice(0, 7))) });
        return out;
      },
    },
  ],
  migrations: [
    indexMigration('20261130-0002-hr-erp-indexes', [
      { collection: 'hr_erp_pushes', key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } },
      { collection: 'hr_erp_pushes', key: { status: 1, businessDate: 1 } },
      { collection: 'hr_erp_pushes', key: { status: 1, branchId: 1, at: -1 } },
      { collection: 'hr_erp_cache', key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } },
      { collection: 'hr_erp_cache', key: { userId: 1 } },
    ]),
  ],
  init() {
    const bus = ctx().bus;
    bus.on('attendance.event', s.onAttendanceDay);
    bus.on('attendance.auto_closed', s.onAttendanceDay);
    bus.on('attendance.corrected', s.onAttendanceCorrected);
    registerOutboxHandler(s.OUTBOX_PUSH_DAY, s.handlePushDay, (p, err) => s.onPushGaveUp(p, err, 'event'));
    registerOutboxHandler(s.OUTBOX_PUSH_CORRECTION, s.handlePushCorrection, (p, err) => s.onPushGaveUp(p, err, 'correction'));
    // 1.60.0 (FR-ATT-017, ADR-079): admin day overrides go to the ERP; the attendance module asks about locks first.
    bus.on('attendance.overridden', s.onAttendanceOverridden);
    registerOutboxHandler(s.OUTBOX_PUSH_OVERRIDE, s.handlePushOverride, (p, err) => s.onPushGaveUp(p, err, 'override'));
    // 1.63.0 (FR-ATT-018): giving up only logs; the next attendance.changed or a month read brings the day in again.
    registerOutboxHandler(s.OUTBOX_IMPORT_CORRECTIONS, s.handleImportCorrections);
    registerAttendanceOverrideErpPort({ check: s.overrideErpCheck });
    registerErpEventHandler(s.onErpEvent);
  },
};
