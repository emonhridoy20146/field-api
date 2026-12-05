/**
 * MF catalogs (ashar-alo docs/02-requirements.md §2–§5; field-api docs/02-requirements.md §4.17). Generated from the
 * requirements once, edited here afterwards. MF permission keys live ONLY here, never in a Howlader manifest.
 */
export const MF_ROLES = ["mf_super_admin", "mf_area_manager", "mf_branch_manager", "mf_field_staff", "mf_viewer"] as const;
export type MfRole = (typeof MF_ROLES)[number];
/** Roles whose scope is every MF branch (ashar-alo FR-MF-022). */
export const MF_ALL_BRANCH_ROLES: readonly MfRole[] = ['mf_super_admin', 'mf_area_manager'];

export interface MfPermissionDef {
  key: string;
  description: { en: string; bn: string };
  defaults: Partial<Record<MfRole, boolean>>;
  neverFor: MfRole[];
}
export const MF_PERMISSIONS: MfPermissionDef[] = [
  { key: 'mf.user.view', description: { en: 'List/view MF users in scope', bn: 'List/view MF users in scope' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.user.manage', description: { en: 'Create/edit/deactivate MF users, assign branches, reset password (only SA manages SA/AM/BM)', bn: 'Create/edit/deactivate MF users, assign branches, reset password (only SA manages SA/AM/BM)' }, defaults: {'mf_super_admin': true}, neverFor: ['mf_area_manager'] },
  { key: 'mf.rbac.view', description: { en: 'View MF roles, overrides, effective permissions', bn: 'View MF roles, overrides, effective permissions' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.rbac.manage', description: { en: 'Change MF branch/user permission overrides', bn: 'Change MF branch/user permission overrides' }, defaults: {'mf_super_admin': true}, neverFor: ['mf_area_manager'] },
  { key: 'mf.branch.view', description: { en: 'View MF branches', bn: 'View MF branches' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.branch.manage', description: { en: 'Create/edit/deactivate MF branches, set branch map point', bn: 'Create/edit/deactivate MF branches, set branch map point' }, defaults: {'mf_super_admin': true}, neverFor: ['mf_area_manager'] },
  { key: 'mf.settings.manage', description: { en: 'MF settings, shifts, holidays', bn: 'MF settings, shifts, holidays' }, defaults: {'mf_super_admin': true}, neverFor: ['mf_area_manager'] },
  { key: 'mf.flag.manage', description: { en: 'Toggle MF sub-flags (global / per branch)', bn: 'Toggle MF sub-flags (global / per branch)' }, defaults: {'mf_super_admin': true}, neverFor: ['mf_area_manager'] },
  { key: 'mf.samity.view', description: { en: 'View samities (clusters) of a branch', bn: 'View samities (clusters) of a branch' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.samity.manage', description: { en: 'Create/edit/deactivate samities of a branch in scope', bn: 'Create/edit/deactivate samities of a branch in scope' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.device.manage', description: { en: 'View MF devices, approve/unbind, revoke sessions', bn: 'View MF devices, approve/unbind, revoke sessions' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.customer.view', description: { en: 'View customers in scope (list, detail, timeline)', bn: 'View customers in scope (list, detail, timeline)' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.customer.create', description: { en: 'Create a customer (with first loan)', bn: 'Create a customer (with first loan)' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.customer.edit', description: { en: 'Edit customer fields, transfer branch (transfer: SA/AM only by scope)', bn: 'Edit customer fields, transfer branch (transfer: SA/AM only by scope)' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.customer.nid.view', description: { en: 'See the full NID number (others see last 4 digits)', bn: 'See the full NID number (others see last 4 digits)' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.customer.phone.manage', description: { en: 'Add/remove extra phone numbers of a customer', bn: 'Add/remove extra phone numbers of a customer' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true}, neverFor: [] },
  { key: 'mf.customer.export', description: { en: 'Export customer/loan lists', bn: 'Export customer/loan lists' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true}, neverFor: [] },
  { key: 'mf.customer.import', description: { en: 'Bulk import customers + loans (proposed, OQ-25)', bn: 'Bulk import customers + loans (proposed, OQ-25)' }, defaults: {'mf_super_admin': true}, neverFor: [] },
  { key: 'mf.loan.view', description: { en: 'View loans and their history', bn: 'View loans and their history' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.loan.manage', description: { en: 'Create a loan for an existing customer; edit loan dates, instalment plan, note', bn: 'Create a loan for an existing customer; edit loan dates, instalment plan, note' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.loan.adjust', description: { en: 'Adjust the receivable (+/−) with reason; close, write off, reopen a loan', bn: 'Adjust the receivable (+/−) with reason; close, write off, reopen a loan' }, defaults: {'mf_super_admin': true}, neverFor: [] },
  { key: 'mf.pin.propose', description: { en: 'Propose a customer pin from the app', bn: 'Propose a customer pin from the app' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true}, neverFor: [] },
  { key: 'mf.pin.approve', description: { en: 'Approve/reject pin proposals; set or delete a pin on the map', bn: 'Approve/reject pin proposals; set or delete a pin on the map' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.collection.record', description: { en: 'Record a field collection', bn: 'Record a field collection' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true}, neverFor: [] },
  { key: 'mf.collection.view', description: { en: 'View collections in scope', bn: 'View collections in scope' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.collection.void', description: { en: 'Void a collection with reason (restores outstanding)', bn: 'Void a collection with reason (restores outstanding)' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.collection.resolve', description: { en: 'Resolve collection conflicts', bn: 'Resolve collection conflicts' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.visit.record', description: { en: 'Check in / out at a customer', bn: 'Check in / out at a customer' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true}, neverFor: [] },
  { key: 'mf.visit.view', description: { en: 'View visits in scope', bn: 'View visits in scope' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.note.create', description: { en: 'Add notes on a customer', bn: 'Add notes on a customer' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true}, neverFor: [] },
  { key: 'mf.note.view', description: { en: 'View notes in scope', bn: 'View notes in scope' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.place.view', description: { en: 'See places (shop, mosque, market) on the map', bn: 'See places (shop, mosque, market) on the map' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.place.create', description: { en: 'Add a place and edit your own', bn: 'Add a place and edit your own' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true}, neverFor: [] },
  { key: 'mf.place.manage', description: { en: 'Edit, move or remove any place', bn: 'Edit, move or remove any place' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: ['mf_field_staff'] },
  { key: 'mf.promise.create', description: { en: 'Record / cancel / follow up a promise-to-pay', bn: 'Record / cancel / follow up a promise-to-pay' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true}, neverFor: [] },
  { key: 'mf.promise.view', description: { en: 'View promises in scope', bn: 'View promises in scope' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.promise.resolve', description: { en: 'Resolve a promise by hand (e.g. paid outside the app) with a note', bn: 'Resolve a promise by hand (e.g. paid outside the app) with a note' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: ['mf_field_staff'] },
  { key: 'mf.attendance.record', description: { en: 'Own work-in/out and breaks', bn: 'Own work-in/out and breaks' }, defaults: {'mf_field_staff': true}, neverFor: [] },
  { key: 'mf.attendance.view', description: { en: 'View attendance of others in scope', bn: 'View attendance of others in scope' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.attendance.manage', description: { en: 'Corrections, leave decisions, shift assignment, day override', bn: 'Corrections, leave decisions, shift assignment, day override' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.attendance.exempt', description: { en: 'Does not do attendance (hidden in app, never counted)', bn: 'Does not do attendance (hidden in app, never counted)' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true}, neverFor: [] },
  { key: 'mf.leave.request', description: { en: 'Request leave', bn: 'Request leave' }, defaults: {'mf_field_staff': true}, neverFor: [] },
  { key: 'mf.location.view', description: { en: 'Latest location map and tracking health', bn: 'Latest location map and tracking health' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.location.history.view', description: { en: 'Route history and stops', bn: 'Route history and stops' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.report.view', description: { en: 'Dashboard and reports in scope', bn: 'Dashboard and reports in scope' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.report.export', description: { en: 'Export reports (CSV/XLSX/PDF)', bn: 'Export reports (CSV/XLSX/PDF)' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.inbox.view', description: { en: 'Needs-attention inbox', bn: 'Needs-attention inbox' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.notice.broadcast', description: { en: 'Send notices to MF staff in scope', bn: 'Send notices to MF staff in scope' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
  { key: 'mf.audit.view', description: { en: 'MF audit log in scope', bn: 'MF audit log in scope' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.media.delete', description: { en: 'Delete old photos (typed confirmation; row kept as log)', bn: 'Delete old photos (typed confirmation; row kept as log)' }, defaults: {'mf_super_admin': true}, neverFor: [] },
  { key: 'mf.cash.view', description: { en: 'Cash in hand (own for FS) — proposed (OQ-10)', bn: 'Cash in hand (own for FS) — proposed (OQ-10)' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true, 'mf_viewer': true}, neverFor: [] },
  { key: 'mf.cash.deposit.record', description: { en: 'Record a deposit to the branch — proposed', bn: 'Record a deposit to the branch — proposed' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true, 'mf_field_staff': true}, neverFor: [] },
  { key: 'mf.cash.deposit.verify', description: { en: 'Verify/reject deposits — proposed', bn: 'Verify/reject deposits — proposed' }, defaults: {'mf_super_admin': true, 'mf_area_manager': true, 'mf_branch_manager': true}, neverFor: [] },
]

export interface MfSettingDef {
  key: string;
  type: 'string' | 'bool' | 'int' | 'enum' | 'list' | 'json';
  default: unknown;
  enum?: string[];
  branchOverridable?: boolean;
  exposeToApp?: boolean;
}
export const MF_SETTINGS: MfSettingDef[] = [
  { key: 'mf.org.nameBn', type: 'string', default: 'আশার আলো সার্বিক গ্রাম উন্নয়ন সমবায় সমিতি লিঃ', exposeToApp: true },
  { key: 'mf.org.nameEn', type: 'string', default: 'Ashar Alo Sarbik Gram Unnayan Samabay Samity Ltd.', exposeToApp: true },
  { key: 'mf.org.registrationNo', type: 'string', default: '' },
  { key: 'mf.org.hotline', type: 'string', default: '', exposeToApp: true },
  { key: 'mf.customers.staffVisibility', type: 'enum', enum: ['branch', 'assigned'], default: 'branch', branchOverridable: true },
  { key: 'mf.customers.nidMask', type: 'bool', default: true },
  { key: 'mf.customers.nidRequired', type: 'bool', default: false, exposeToApp: true },
  { key: 'mf.customers.samityRequired', type: 'bool', default: false, exposeToApp: true },
  { key: 'mf.auth.linkableRoles', type: 'list', default: ['mf_super_admin', 'mf_area_manager', 'mf_viewer'] },
  { key: 'mf.loans.maxActivePerCustomer', type: 'int', default: 1 },
  { key: 'mf.loans.skipHolidays', type: 'bool', default: false },
  { key: 'mf.collections.verification', type: 'bool', default: false },
  { key: 'mf.customers.photoEnabled', type: 'bool', default: false, exposeToApp: true },
  { key: 'mf.customers.staffPinApproval', type: 'enum', enum: ['when_missing', 'always'], default: 'when_missing', branchOverridable: true, exposeToApp: true },
  { key: 'mf.customers.pinMaxAccuracyM', type: 'int', default: 30, exposeToApp: true },
  { key: 'mf.loans.numberFormat', type: 'string', default: '{BRANCH}-{YY}-{SEQ5}' },
  { key: 'mf.loans.instalmentPlanEnabled', type: 'bool', default: true, exposeToApp: true },
  { key: 'mf.loans.maturedGraceDays', type: 'int', default: 0 },
  { key: 'mf.collections.methods', type: 'list', default: ['cash', 'bkash', 'nagad', 'rocket', 'bank_transfer'], exposeToApp: true },
  { key: 'mf.collections.photoRequiredAbovePoisha', type: 'int', default: 0, branchOverridable: true, exposeToApp: true },
  { key: 'mf.collections.receiptPrefix', type: 'string', default: 'AA' },
  { key: 'mf.collections.overpayMode', type: 'enum', enum: ['accept_flag', 'warn_block'], default: 'accept_flag', exposeToApp: true },
  { key: 'mf.collections.largeAmountWarnPoisha', type: 'int', default: 5000000, branchOverridable: true, exposeToApp: true },
  { key: 'mf.collections.staffVoidMinutes', type: 'int', default: 0, exposeToApp: true },
  { key: 'mf.geofenceRadiusM', type: 'int', default: 300, exposeToApp: true },
  { key: 'mf.visits.outcomes', type: 'list', default: ['paid', 'promised', 'not_home', 'refused', 'other'], exposeToApp: true },
  { key: 'mf.promises.maxDaysAhead', type: 'int', default: 60, exposeToApp: true },
  { key: 'mf.promises.graceDays', type: 'int', default: 0 },
  { key: 'mf.promises.followUpAlertDays', type: 'int', default: 2, branchOverridable: true },
  { key: 'mf.promises.reminderTime', type: 'string', default: '09:00', exposeToApp: true },
  { key: 'mf.leave.annualDays', type: 'int', default: 0 },
  { key: 'mf.attendance.defaultShift', type: 'json', default: { start: '09:00', end: '17:00', weeklyOff: ['fri'], lateGraceMin: 15, breakLimitMin: 60 }, branchOverridable: true, exposeToApp: true },
  { key: 'mf.attendance.selfieEvents', type: 'list', default: ['work_in', 'work_out'], exposeToApp: true },
  { key: 'mf.attendance.autoCloseAfterMin', type: 'int', default: 180 },
  { key: 'mf.attendance.workInGeofenceM', type: 'int', default: 0, branchOverridable: true, exposeToApp: true },
  { key: 'mf.location.sampling', type: 'json', default: {}, exposeToApp: true },
  { key: 'mf.location.trackDuringBreak', type: 'bool', default: false, exposeToApp: true },
  { key: 'mf.location.retentionDays', type: 'int', default: 90 },
  { key: 'mf.tracking.requireLocationForActions', type: 'bool', default: true, exposeToApp: true },
  { key: 'mf.tracking.gpsOffAlertMin', type: 'int', default: 5 },
  { key: 'mf.tracking.silentAlertMin', type: 'int', default: 15 },
  { key: 'mf.notifications.quietHours', type: 'string', default: '21:00-08:00', exposeToApp: true },
  { key: 'mf.app.minVersion', type: 'string', default: '0.1.0', exposeToApp: true },
  { key: 'mf.app.flagSecureMoneyScreens', type: 'bool', default: true, exposeToApp: true },
  { key: 'mf.devices.multiDeviceRoles', type: 'list', default: ['mf_super_admin'] },
  { key: 'mf.reports.leaderboardVisibleToStaff', type: 'bool', default: false, branchOverridable: true, exposeToApp: true },
  { key: 'mf.media.retentionMonths', type: 'int', default: 12 },
];

/** MF sub-flags (mf_feature_flags); all default OFF, per-branch override. The master switch is Howlader's `module.microfinance`. */
export const MF_FLAGS = [
  'mf.module.customers', 'mf.module.collections', 'mf.module.visits', 'mf.module.promises', 'mf.module.attendance',
  'mf.module.location', 'mf.module.notifications', 'mf.module.reports', 'mf.module.inbox', 'mf.module.cash',
] as const;
