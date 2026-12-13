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
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'attendance.photos_deleted', entity: 'attendance_day', group: 'attendance', label: { en: 'Attendance photos deleted', bn: 'হাজিরার ছবি মুছে ফেলা' } },
    { action: 'attendance.corrected', entity: 'attendance_day', group: 'attendance', label: { en: 'Attendance corrected', bn: 'হাজিরা সংশোধন' } },
    { action: 'attendance.override', entity: 'attendance_day', group: 'attendance', label: { en: 'Attendance overridden', bn: 'হাজিরা পরিবর্তন (অ্যাডমিন)' } },
    { action: 'attendance.override_imported', entity: 'attendance_day', group: 'attendance', label: { en: 'Attendance changed in the ERP', bn: 'ERP-তে হাজিরা পরিবর্তন' } },
    { action: 'leave.approved', entity: 'leave_request', group: 'attendance', label: { en: 'Leave approved', bn: 'ছুটি অনুমোদন' } },
    { action: 'leave.rejected', entity: 'leave_request', group: 'attendance', label: { en: 'Leave rejected', bn: 'ছুটি বাতিল' } },
  ],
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
  events: { emits: ['attendance.event', 'attendance.corrected', 'attendance.auto_closed', 'attendance.absent', 'leave.requested', 'leave.decided', 'leave.cancelled', 'attendance.selfie_upload_stuck', 'attendance.selfie_linked', 'attendance.overridden'], consumes: ['hr.attendance_override_synced', 'holiday.changed'] },
  settings: [
    { key: 'attendance.overtimeAfterMin', label: { en: 'Overtime starts after', bn: 'ওভারটাইম শুরু' }, help: { en: 'Work past the shift end counts as overtime only from this many minutes.', bn: 'শিফট শেষের পর এত মিনিট থেকে ওভারটাইম ধরা হয়।' }, group: 'attendance', unit: 'min', min: 0, type: 'int', default: 30, branchOverridable: true, exposeToApp: true, description: 'FR-ATT-011 work past the shift end counts as overtime only from this many minutes (work on a weekly off day or holiday always counts)' },
    // Deprecated in 1.55.0 (ADR-073): still listed and sent to apps so older clients keep reading it; no longer used.
    { key: 'attendance.lateDaysPerAbsent', label: { en: 'Late days per absent (old)', bn: 'দেরিতে অনুপস্থিত (পুরনো)' }, help: { en: 'No longer used; see Small lates per absent.', bn: 'আর ব্যবহার হয় না; ছোট দেরি প্রতি অনুপস্থিত দেখুন।' }, group: 'attendance', unit: 'count', deprecated: true, type: 'int', default: 2, branchOverridable: false, exposeToApp: true, description: 'DEPRECATED since 1.55.0, not used: replaced by attendance.smallLatesPerAbsent / bigLateAfterMin / bigLateIsHalfDay (FR-ATT-015). Was FR-ATT-012: this many late days in a month count as one absent day' },
    { key: 'attendance.bigLateAfterMin', label: { en: 'Big late from', bn: 'বড় দেরি' }, help: { en: 'A late of this many minutes or more is a big late (half duty day).', bn: 'এত মিনিট বা বেশি দেরি হলে বড় দেরি (অর্ধেক দিন)।' }, group: 'attendance', unit: 'min', min: 1, max: 1440, type: 'int', default: 120, schema: z.number().int().min(1).max(1440), branchOverridable: false, exposeToApp: true, description: 'FR-ATT-015 a late of this many minutes or more from the shift start is a big late (a half duty day); 1..1440' },
    { key: 'attendance.smallLatesPerAbsent', label: { en: 'Small lates per absent', bn: 'ছোট দেরি প্রতি অনুপস্থিত' }, help: { en: 'This many small lates in a month count as one absent day. 0 = off.', bn: 'মাসে এতগুলো ছোট দেরি হলে এক দিন অনুপস্থিত। ০ = বন্ধ।' }, group: 'attendance', unit: 'count', min: 0, max: 31, type: 'int', default: 3, schema: z.number().int().min(0).max(31), branchOverridable: false, exposeToApp: true, description: 'FR-ATT-015 this many small lates in a month count as one absent day (leftovers do not carry over); 0 turns it off; 0..31' },
    { key: 'attendance.bigLateIsHalfDay', label: { en: 'Big late is a half day', bn: 'বড় দেরি অর্ধেক দিন' }, help: { en: 'On: a big late day counts as half a duty day.', bn: 'চালু থাকলে বড় দেরির দিন অর্ধেক দিন ধরা হয়।' }, group: 'attendance', type: 'bool', default: true, branchOverridable: false, exposeToApp: true, description: 'FR-ATT-015 a big late day is a half duty day (0.5 day deducted); off: no big tier, every late is small' },
    { key: 'attendance.selfieRequired', label: { en: 'Selfie at attendance', bn: 'হাজিরায় সেলফি' }, help: { en: 'On: a front camera photo is required at the chosen attendance events.', bn: 'চালু থাকলে নির্বাচিত হাজিরায় সামনের ক্যামেরার ছবি লাগবে।' }, group: 'attendance', type: 'bool', default: true, branchOverridable: true, exposeToApp: true, description: 'FR-ATT-001 master switch: a front-camera photo is required at the events listed in attendance.selfieEvents (a missing photo is flagged, not rejected)' },
    {
      key: 'attendance.selfiePendingAlertHours', label: { en: 'Stuck selfie alert after', bn: 'আটকে থাকা সেলফি সতর্কতা' }, help: { en: 'A selfie not uploaded after this many hours is reported to the office. 0 = off.', bn: 'এত ঘণ্টায় সেলফি আপলোড না হলে অফিসকে জানানো হয়। ০ = বন্ধ।' }, group: 'attendance', unit: 'h', min: 0, max: 72,
      type: 'int',
      default: s.DEFAULT_SELFIE_PENDING_ALERT_HOURS,
      schema: z.number().int().min(0).max(72),
      branchOverridable: false,
      exposeToApp: false,
      description: 'FR-ATT-016 (1.57.0) a photo the app announced (selfiePending) and has not uploaded after this many hours is flagged selfie_upload_stuck with one inbox item for the branch office; 0 = off; 0..72',
    },
    { key: 'attendance.selfieEvents', label: { en: 'Selfie needed at', bn: 'যেখানে সেলফি লাগবে' }, help: { en: 'Which attendance events need a photo: work in, break start, break end, work out.', bn: 'কোন হাজিরায় ছবি লাগবে: কাজ শুরু, বিরতি শুরু, বিরতি শেষ, কাজ শেষ।' }, group: 'attendance', type: 'json', default: [...s.DEFAULT_SELFIE_EVENTS], branchOverridable: true, exposeToApp: true, description: 'FR-ATT-001 which attendance events need a photo: any of work_in, break_start, break_end, work_out (default since 1.36.0: work_in and work_out only, no photo at breaks)' },
  ],
  jobs: [
    { name: 'attendance.auto-close', schedule: '*/15 * * * *', handler: async () => void (await s.autoClose()) },
    // C3: every 5 minutes from 00:15 to 05:55 (earlier calls return; as late as the old 6-hour catch-up); each continues where the last one stopped
    { name: 'attendance.finalize', schedule: '*/5 0-5 * * *', catchUpMin: 10, handler: async (opts) => void (await s.finalizeNightly(opts)) },
    { name: 'attendance.selfie-stuck', schedule: '*/15 * * * *', handler: async () => void (await s.flagStuckSelfies()) },
  ],
  notificationTypes: [{ type: 'attendance.auto_closed' }, { type: 'leave.decided' }, { type: 'attendance.overridden' }],
  inboxTypes: [{ type: 'attendance.absent', severity: 'low', label: { en: 'Absent', bn: 'অনুপস্থিত' } }, { type: 'leave.requested', severity: 'low', label: { en: 'Leave request', bn: 'ছুটির আবেদন' } }, { type: 'attendance.selfie_upload_stuck', severity: 'low', label: { en: 'Attendance photo missing', bn: 'হাজিরার ছবি আসেনি' } }],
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
    // 1.94.0: a holiday added or removed reaches the phones of the staff it applies to
    ctx().bus.on('holiday.changed', async (p) => void (await s.onHolidayChanged(p as Record<string, unknown>)));
  },
};
