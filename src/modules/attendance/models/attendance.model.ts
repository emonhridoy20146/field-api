import { Schema, model } from 'mongoose';

const eventSchema = new Schema(
  {
    clientId: { type: String, required: true },
    userId: { type: String, required: true },
    branchId: { type: String, default: null },
    businessDate: { type: String, required: true },
    type: { type: String, enum: ['work_in', 'break_start', 'break_end', 'work_out'], required: true },
    at: { type: Date, required: true },
    deviceTime: { type: Date, default: null },
    receivedAt: { type: Date, required: true },
    geo: { type: { lat: Number, lng: Number, accuracyM: Number, mock: Boolean, _id: false }, default: null },
    geoUnavailableReason: { type: String, default: null },
    selfieMediaId: { type: String, default: null },
    // FR-ATT-016 (1.57.0): the app said the photo was taken and is uploading; cleared when it is linked.
    selfiePendingSince: { type: Date, default: null },
    // FR-ATT-016 (1.57.0): staff app version that delivered the event (X-Client); null for system / correction events.
    appVersion: { type: String, default: null },
    // FR-MED-004 (1.37.0): an admin deleted the photo; the log replaces it ("Deleted by admin <byName> · <at>").
    selfieDeleted: { type: { at: Date, by: String, byName: String, mediaId: String, _id: false }, default: null },
    source: { type: String, enum: ['app', 'correction', 'system'], default: 'app' },
    correction: { type: { by: String, reason: String, replacesEventId: String, _id: false }, default: null },
    replacedBy: { type: String, default: null }, // original stays; only excluded from the derived day (FR-ATT-006)
    flags: { type: [String], default: [] },
  },
  { collection: 'attendance_events', versionKey: false },
);
export const AttendanceEventModel = model('AttendanceEvent', eventSchema);

/** Derived per (userId, businessDate); always rebuildable from events. */
const daySchema = new Schema(
  {
    userId: { type: String, required: true },
    branchId: { type: String, default: null },
    businessDate: { type: String, required: true },
    status: String,
    state: String,
    firstIn: { type: Date, default: null },
    lastOut: { type: Date, default: null },
    lateMin: { type: Number, default: 0 },
    // FR-ATT-015 (1.55.0); absent on days derived before 1.55.0: such a closed day is derived again on its next read
    lateKind: { type: String, enum: ['none', 'small', 'big'] },
    halfDay: { type: Boolean, default: false },
    breakMin: { type: Number, default: 0 },
    dutyMin: { type: Number, default: 0 },
    overBreakMin: { type: Number, default: 0 },
    windowBreakMin: { type: Number, default: 0 },
    // absent on days derived before 1.25.0: such a day is derived again on its next read
    overtimeMin: Number,
    breaks: { type: [{ start: Date, end: Date, _id: false }], default: [] },
    autoClosed: { type: Boolean, default: false },
    corrected: { type: Boolean, default: false },
    closed: { type: Boolean, default: false },
    /** When the nightly finalize told the office about this absent day (once per day). */
    absentNotifiedAt: { type: Date, default: null },
    flags: { type: [String], default: [] },
    shift: { type: { start: String, end: String, _id: false }, default: null },
    // FR-ATT-017 (1.60.0): counts as a present day (work-in, or an admin's present / half-day override); absent on days
    // derived before 1.60.0, read as "has a work-in".
    countedPresent: Boolean,
    // FR-ATT-017 (1.60.0, ADR-079): an admin's override of the day's status; wins over the derived status for every count.
    // `recompute` never writes these three fields, so a re-derivation keeps them.
    override: { type: { status: String, reason: String, by: String, byName: String, at: Date, changeId: String, source: String, _id: false }, default: null },
    overrideHistory: {
      type: [{ changeId: String, at: Date, by: String, byName: String, from: String, to: String, reason: String, source: String, _id: false }],
      default: undefined,
    },
    // Where the last override change stands in the ERP (erp.hrSync on): pending | synced | refused. null = not forwarded.
    erpSync: { type: { state: String, changeId: String, code: String, message: String, at: Date, _id: false }, default: null },
    // 1.63.0 (FR-ATT-018): the last correction an ERP user made to the day in the ERP (times and/or status), as read back.
    erpCorrection: { type: { status: String, firstIn: Date, lastOut: Date, reason: String, byName: String, at: Date, _id: false }, default: null },
    updatedAt: Date,
  },
  { collection: 'attendance_days', versionKey: false },
);
export const AttendanceDayModel = model('AttendanceDay', daySchema);

const leaveSchema = new Schema(
  {
    userId: { type: String, required: true },
    branchId: { type: String, default: null },
    type: { type: String, enum: ['casual', 'sick', 'other'], required: true },
    from: { type: String, required: true },
    to: { type: String, required: true },
    reason: { type: String, default: null },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' },
    decidedBy: { type: String, default: null },
    decidedAt: { type: Date, default: null },
    decisionReason: { type: String, default: null },
    cancelledAt: { type: Date, default: null },
    createdAt: { type: Date, required: true },
  },
  { collection: 'leave_requests', versionKey: false },
);
export const LeaveModel = model('LeaveRequest', leaveSchema);
