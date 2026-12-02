import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import type { ModuleManifest } from '../../core/module/types.js';
import { syncMutations } from './sync.js';
import { indexMigration } from '../../core/db/migrations.js';
import type { AuthUser } from '../../core/security/types.js';
import { attendanceRoutes } from './routes.js';
import * as s from './service.js';

export const manifest: ModuleManifest = {
  name: 'attendance',
  version: '1.0.0',
  description: 'Work-in/out, breaks, derived days, corrections, auto-close and leave (FR-ATT-001..008)',
  featureFlag: { key: 'module.attendance', default: false, description: 'Attendance', owner: 'field-api' },
  dependsOn: ['audit', 'settings', 'users', 'media', 'rbac'],
  permissions: [
    { key: 'attendance.record', description: { en: 'Own work-in/out and breaks', bn: 'নিজের হাজিরা' }, defaults: { field_staff: true } },
    { key: 'attendance.view', description: { en: 'View attendance of others in scope', bn: 'হাজিরা দেখা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, viewer: true } },
    { key: 'attendance.manage', description: { en: 'Corrections, leave approval, shift assignment', bn: 'হাজিরা সংশোধন ও ছুটি অনুমোদন' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
    {
      key: 'attendance.exempt',
      description: { en: 'Does not do attendance: hidden in the app, never counted absent or late (FR-ATT-014)', bn: 'হাজিরা লাগবে না: অ্যাপে হাজিরা দেখাবে না, অনুপস্থিত বা দেরি গণনা হবে না' },
      defaults: { super_admin: true, area_manager: true },
    },
    {
      key: 'attendance.override',
      description: { en: "Override a staff member's day (absent, present, half day, leave, holiday, weekly off) with a reason (FR-ATT-017)", bn: 'কারণসহ কর্মীর দিনের হাজিরা পরিবর্তন (অনুপস্থিত, উপস্থিত, হাফ ডে, ছুটি…)' },
      defaults: { super_admin: true },
    },
    { key: 'leave.request', description: { en: 'Request leave', bn: 'ছুটির আবেদন' }, defaults: { field_staff: true } },
  ],
  routes: attendanceRoutes,
  events: { emits: ['attendance.event', 'attendance.corrected', 'attendance.auto_closed', 'attendance.absent', 'leave.requested', 'leave.decided', 'leave.cancelled', 'attendance.selfie_upload_stuck', 'attendance.selfie_linked', 'attendance.overridden'], consumes: ['hr.attendance_override_synced'] },
  settings: [
    { key: 'attendance.overtimeAfterMin', type: 'int', default: 30, branchOverridable: true, exposeToApp: true, description: 'FR-ATT-011 work past the shift end counts as overtime only from this many minutes (work on a weekly off day or holiday always counts)' },
    // Deprecated in 1.55.0 (ADR-073): still listed and sent to apps so older clients keep reading it; no longer used.
    { key: 'attendance.lateDaysPerAbsent', type: 'int', default: 2, branchOverridable: false, exposeToApp: true, description: 'DEPRECATED since 1.55.0, not used: replaced by attendance.smallLatesPerAbsent / bigLateAfterMin / bigLateIsHalfDay (FR-ATT-015). Was FR-ATT-012: this many late days in a month count as one absent day' },
    { key: 'attendance.bigLateAfterMin', type: 'int', default: 120, schema: z.number().int().min(1).max(1440), branchOverridable: false, exposeToApp: true, description: 'FR-ATT-015 a late of this many minutes or more from the shift start is a big late (a half duty day); 1..1440' },
    { key: 'attendance.smallLatesPerAbsent', type: 'int', default: 3, schema: z.number().int().min(0).max(31), branchOverridable: false, exposeToApp: true, description: 'FR-ATT-015 this many small lates in a month count as one absent day (leftovers do not carry over); 0 turns it off; 0..31' },
    { key: 'attendance.bigLateIsHalfDay', type: 'bool', default: true, branchOverridable: false, exposeToApp: true, description: 'FR-ATT-015 a big late day is a half duty day (0.5 day deducted); off: no big tier, every late is small' },
    { key: 'attendance.selfieRequired', type: 'bool', default: true, branchOverridable: true, exposeToApp: true, description: 'FR-ATT-001 master switch: a front-camera photo is required at the events listed in attendance.selfieEvents (a missing photo is flagged, not rejected)' },
    {
      key: 'attendance.selfiePendingAlertHours',
      type: 'int',
      default: s.DEFAULT_SELFIE_PENDING_ALERT_HOURS,
      schema: z.number().int().min(0).max(72),
      branchOverridable: false,
      exposeToApp: false,
      description: 'FR-ATT-016 (1.57.0) a photo the app announced (selfiePending) and has not uploaded after this many hours is flagged selfie_upload_stuck with one inbox item for the branch office; 0 = off; 0..72',
    },
    { key: 'attendance.selfieEvents', type: 'json', default: [...s.DEFAULT_SELFIE_EVENTS], branchOverridable: true, exposeToApp: true, description: 'FR-ATT-001 which attendance events need a photo: any of work_in, break_start, break_end, work_out (default since 1.36.0: work_in and work_out only, no photo at breaks)' },
  ],
  jobs: [
    { name: 'attendance.auto-close', schedule: '*/15 * * * *', handler: async () => void (await s.autoClose()) },
    { name: 'attendance.finalize', schedule: '15 0 * * *', handler: async () => void (await s.finalize()) },
    { name: 'attendance.selfie-stuck', schedule: '*/15 * * * *', handler: async () => void (await s.flagStuckSelfies()) },
  ],
  notificationTypes: [{ type: 'attendance.auto_closed' }, { type: 'leave.decided' }, { type: 'attendance.overridden' }],
  inboxTypes: [{ type: 'attendance.absent', severity: 'low' }, { type: 'leave.requested', severity: 'low' }, { type: 'attendance.selfie_upload_stuck', severity: 'low' }],
  syncEntities: [
    {
      entity: 'attendance_day',
      // entityId is `${userId}:${businessDate}`; a user only ever loads their own days.
      load: async (ids: string[], user: AuthUser) => {
        const out = new Map<string, Record<string, unknown>>();
        for (const id of ids) {
          const [userId, date] = id.split(':');
          if (userId === user.id && date) out.set(id, await s.dayOf(user, date));
        }
        return out;
      },
      // A fresh device starts from today's state (work-in done? on a break?) and the days since the 1st of the previous
      // month, so the month and day views work offline on a new phone (1.60.1).
      snapshot: async (user: AuthUser, cursor: string | null, limit: number) => s.snapshotDays(user, cursor, limit),
    },
  ],
  syncMutations,
  migrations: [
    indexMigration('20261115-0001-attendance-indexes', [
      { collection: 'attendance_events', key: { clientId: 1 }, options: { unique: true } },
      { collection: 'attendance_events', key: { userId: 1, businessDate: 1, at: 1 } },
      { collection: 'attendance_days', key: { userId: 1, businessDate: 1 }, options: { unique: true } },
      { collection: 'attendance_days', key: { branchId: 1, businessDate: 1 } },
      { collection: 'attendance_days', key: { closed: 1, state: 1 } },
      { collection: 'leave_requests', key: { userId: 1, from: 1 } },
      { collection: 'leave_requests', key: { branchId: 1, status: 1, createdAt: -1 } },
    ]),
    // FR-ATT-016 (1.57.0): the selfie-stuck job looks for photos still awaited.
    indexMigration('20261130-0001-attendance-selfie-pending-index', [{ collection: 'attendance_events', key: { selfiePendingSince: 1 } }]),
  ],
  init() {
    // FR-ATT-017 (1.60.0): the ERP's answer to an override, from the hr module (by event: attendance never imports hr).
    ctx().bus.on('hr.attendance_override_synced', s.onOverrideErpResult);
  },
};
