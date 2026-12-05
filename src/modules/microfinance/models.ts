import { Schema } from 'mongoose';
import { mfModel } from './db.js';

const opts = (collection: string) => ({ collection, versionKey: false as const });
const text = { bn: String, en: String };

/** Models resolve lazily (the connection needs the config), so each is a function. */
export const MfUser = () =>
  mfModel(
    'MfUser',
    new Schema(
      {
        name: text, phone: { type: String, required: true }, username: String, role: { type: String, required: true },
        branchIds: [String], employeeCode: String, passwordHash: String, mustChangePassword: { type: Boolean, default: true },
        active: { type: Boolean, default: true }, linkedFosUserId: { type: String, default: null }, shiftId: { type: String, default: null }, weeklyOffDays: { type: Schema.Types.Mixed, default: null }, samityIds: { type: [String], default: [] }, locale: { type: String, default: 'bn' },
        failedLogins: { type: Number, default: 0 }, lockedUntil: { type: Date, default: null }, lastLoginAt: Date,
        createdAt: Date, updatedAt: Date, version: { type: Number, default: 1 },
      },
      opts('mf_users'),
    ),
  );
/** A samity (cluster) of a branch (FR-MF-230): members and staff access are grouped by it. `code` is unique inside the branch and never changes. */
export const MfSamity = () =>
  mfModel(
    'MfSamity',
    new Schema({ branchId: { type: String, required: true }, code: { type: String, required: true }, name: text, note: String, active: { type: Boolean, default: true }, createdBy: String, version: { type: Number, default: 1 }, createdAt: Date, updatedAt: Date }, opts('mf_samities')),
  );
export const MfSession = () =>
  mfModel(
    'MfSession',
    new Schema(
      { userId: String, client: String, deviceId: String, refreshHash: { type: String, index: true }, prevRefreshHash: String, lastUsedAt: Date, createdAt: Date, expiresAt: Date, revokedAt: Date },
      opts('mf_sessions'),
    ),
  );
export const MfBranch = () =>
  mfModel(
    'MfBranch',
    new Schema(
      { code: { type: String, required: true }, name: text, address: String, phone: String, district: String, upazila: String, location: { lat: Number, lng: Number }, defaultShiftId: String, weeklyOffDays: [String], active: { type: Boolean, default: true }, codeLocked: { type: Boolean, default: false }, version: { type: Number, default: 1 }, createdAt: Date, updatedAt: Date },
      opts('mf_branches'),
    ),
  );
export const MfDevice = () =>
  mfModel('MfDevice', new Schema({ userId: String, deviceId: String, status: { type: String, default: 'pending' }, model: String, os: String, appVersion: String, lastSeenAt: Date, createdAt: Date }, opts('mf_devices')));
export const MfSettingRow = () =>
  mfModel('MfSettingRow', new Schema({ key: String, branchId: { type: String, default: null }, value: Schema.Types.Mixed, updatedAt: Date, updatedBy: String }, opts('mf_settings')));
export const MfFlagRow = () =>
  mfModel('MfFlagRow', new Schema({ key: String, branchId: { type: String, default: null }, enabled: Boolean, updatedAt: Date, updatedBy: String }, opts('mf_feature_flags')));
export const MfHoliday = () =>
  mfModel('MfHoliday', new Schema({ date: String, name: text, branchIds: [String] }, opts('mf_holidays')));
export const MfShift = () =>
  mfModel('MfShift', new Schema({ name: text, startTime: String, endTime: String, graceMin: Number, breakMin: Number, active: { type: Boolean, default: true } }, opts('mf_shifts')));
export const MfOverride = () =>
  mfModel('MfOverride', new Schema({ scope: String, scopeId: String, role: String, key: String, effect: String, reason: String, updatedAt: Date, updatedBy: String }, opts('mf_rbac_overrides')));
export const MfAuditRow = () =>
  mfModel(
    'MfAuditRow',
    new Schema({ seq: Number, at: Date, actorId: String, action: String, entity: String, entityId: String, before: Schema.Types.Mixed, after: Schema.Types.Mixed, meta: Schema.Types.Mixed, prevHash: String, hash: String }, opts('mf_audit_logs')),
  );
export const MfCounter = () => mfModel('MfCounter', new Schema({ _id: String, value: { type: Number, default: 0 } }, opts('mf_counters')));
export const MfIdempotency = () =>
  mfModel('MfIdempotency', new Schema({ _id: String, scope: String, payloadHash: String, state: { type: String, default: 'pending' }, statusCode: Number, response: Schema.Types.Mixed, entityId: String, createdAt: Date }, opts('mf_idempotency_records')));
export const MfChange = () =>
  mfModel('MfChange', new Schema({ seq: Number, userIds: [String], branchId: String, fanoutBranchId: String, entity: String, entityId: String, op: String, reason: String, at: Date }, opts('mf_sync_changes')));
export const MfJobRow = () =>
  mfModel('MfJobRow', new Schema({ _id: String, lastRunKey: String, lockedUntil: Date, lastStartedAt: Date, lastFinishedAt: Date, lastError: String, runs: Number }, opts('mf_jobs')));

export const MfCustomer = () =>
  mfModel(
    'MfCustomer',
    new Schema(
      {
        branchId: String, samityId: { type: String, default: null }, code: String, memberNo: String, name: text, fatherName: String, motherName: String, phone: String,
        phones: [{ number: String, label: String, of: String, addedBy: String, addedAt: Date }],
        address: { line: String, village: String, union: String, upazila: String, district: String },
        nid: String, nidLast4: String, nidHash: String,
        guarantor: { name: String, phone: String, address: String, relation: String },
        location: { type: { type: String }, coordinates: [Number] }, locationStatus: { type: String, default: 'missing' }, locationSource: String, locationSetAt: Date,
        assigneeId: { type: String, default: null }, status: { type: String, default: 'active' }, closedReason: String,
        payState: { type: String, default: 'onTrack' }, promiseCycle: { state: { type: String, default: 'none' }, promiseId: String, promisedDate: String, promisedAmountPoisha: Number },
        totals: { activeLoans: Number, outstandingPoisha: Number, arrearsPoisha: Number, maturedUnpaid: Boolean, daysOverdue: Number, nextDueDate: String, dueTodayPoisha: Number },
        searchText: String, note: String, createdBy: String, createdAt: Date, updatedAt: Date, version: { type: Number, default: 1 },
      },
      opts('mf_customers'),
    ),
  );
export const MfLoan = () =>
  mfModel(
    'MfLoan',
    new Schema(
      {
        customerId: String, branchId: String, samityId: { type: String, default: null }, loanNo: String, bookLoanNo: String, openingReceivablePoisha: Number, receivableAsOf: String,
        principalPoisha: Number, takenOn: String, maturityDate: String, plan: Schema.Types.Mixed,
        adjustmentsPoisha: { type: Number, default: 0 }, paidPoisha: { type: Number, default: 0 }, outstandingPoisha: Number, lastCollectionAt: Date,
        status: { type: String, default: 'active' }, statusReason: String, statusBy: String, statusAt: Date, writtenOffPoisha: { type: Number, default: 0 },
        note: String, createdBy: String, createdAt: Date, updatedAt: Date, version: { type: Number, default: 1 },
      },
      opts('mf_loans'),
    ),
  );
export const MfAdjustmentRow = () =>
  mfModel('MfAdjustmentRow', new Schema({ loanId: String, customerId: String, branchId: String, amountPoisha: Number, kind: String, reason: String, by: String, at: Date }, opts('mf_loan_adjustments')));
export const MfCustomerHistory = () =>
  mfModel('MfCustomerHistory', new Schema({ customerId: String, field: String, before: Schema.Types.Mixed, after: Schema.Types.Mixed, reason: String, by: String, at: Date }, opts('mf_customer_history')));

export const MfCollection = () =>
  mfModel(
    'MfCollection',
    new Schema(
      {
        clientId: { type: String, required: true, unique: true }, payloadHash: String, customerId: String, loanId: String, branchId: String, samityId: { type: String, default: null }, collectorId: String,
        amountPoisha: Number, method: String, transactionRef: String, payerName: String, note: String, receiptNo: { type: String, unique: true, sparse: true }, physicalReceiptNo: String,
        geo: { lat: Number, lng: Number, accuracyM: Number, mock: Boolean, provider: String, at: Date }, geoUnavailableReason: String, photoMediaId: String, visitClientId: String,
        recordedAt: Date, deviceTime: Date, receivedAt: Date, businessDate: String, status: String, counted: Boolean, flags: [String], outstandingAfterPoisha: Number,
        conflictCode: String, resolution: { action: String, by: String, at: Date, note: String, proofMediaId: String, loanId: String }, void: { by: String, at: Date, reason: String },
        events: [{ at: Date, by: String, kind: String, note: String }],
      },
      opts('mf_collections'),
    ),
  );
export const MfReceiptBlock = () =>
  mfModel('MfReceiptBlock', new Schema({ userId: String, deviceId: String, businessDate: String, prefix: String, fromSeq: Number, toSeq: Number, createdAt: Date }, opts('mf_receipt_blocks')));

export const MfVisit = () =>
  mfModel(
    'MfVisit',
    new Schema(
      {
        clientId: { type: String, required: true, unique: true }, payloadHash: String, customerId: String, branchId: String, samityId: { type: String, default: null }, userId: String, outcome: String, note: String,
        geo: { lat: Number, lng: Number, accuracyM: Number, mock: Boolean, provider: String, at: Date }, distanceToPinM: Number, flags: [String],
        checkInAt: Date, checkOutAt: Date, businessDate: String, receivedAt: Date, photos: [{ mediaId: String }],
      },
      opts('mf_visits'),
    ),
  );
export const MfNote = () =>
  mfModel(
    'MfNote',
    new Schema({ clientId: { type: String, required: true, unique: true }, customerId: String, branchId: String, samityId: { type: String, default: null }, category: String, text: String, createdBy: String, createdAt: Date, updatedAt: Date }, opts('mf_notes')),
  );

export const MfPromise = () =>
  mfModel(
    'MfPromise',
    new Schema(
      {
        clientId: { type: String, required: true, unique: true }, payloadHash: String, customerId: String, loanId: String, branchId: String, samityId: { type: String, default: null }, userId: String,
        promisedDate: String, promisedAmountPoisha: Number, note: String, status: { type: String, default: 'open' }, followUpOf: String, attempt: { type: Number, default: 1 },
        paidTowardPoisha: { type: Number, default: 0 }, createdAt: Date, evaluatedAt: Date, cancelReason: String,
        // FR-MF-124..128: chain, close and resolve details
        chainRootId: String, followUpId: String, closedAt: Date, closeReason: String, reasonCode: String, cancelledBy: String,
        resolveNote: String, resolvedBy: String, resolvedAt: Date, resolvedFrom: String, noFollowUpAlertedAt: Date,
        geo: { lat: Number, lng: Number, accuracyM: Number, mock: Boolean, provider: String, at: Date },
      },
      opts('mf_promises'),
    ),
  );

export const MfPinProposal = () =>
  mfModel(
    'MfPinProposal',
    new Schema(
      {
        clientId: { type: String, required: true, unique: true }, payloadHash: String, customerId: String, branchId: String, samityId: { type: String, default: null }, proposedBy: String, method: String, lat: Number, lng: Number,
        accuracyM: Number, mock: Boolean, note: String, photoMediaId: String, currentLat: Number, currentLng: Number, distanceM: Number, status: { type: String, default: 'pending' },
        decidedBy: String, decidedAt: Date, reason: String, direct: Boolean, createdAt: Date,
      },
      opts('mf_pin_proposals'),
    ),
  );
export const MfContactAttempt = () =>
  mfModel(
    'MfContactAttempt',
    new Schema({ clientId: { type: String, required: true, unique: true }, customerId: String, branchId: String, samityId: { type: String, default: null }, userId: String, channel: String, outcome: String, target: String, phoneIndex: Number, durationSec: Number, note: String, at: Date, receivedAt: Date }, opts('mf_contact_attempts')),
  );

export const MfMedia = () =>
  mfModel(
    'MfMedia',
    new Schema({ ownerId: String, branchId: String, kind: String, contentType: String, sizeBytes: Number, sha256: String, key: String, capturedAt: Date, status: { type: String, default: 'pending' }, createdAt: Date, confirmedAt: Date }, opts('mf_media')),
  );

export const MfLocPoint = () =>
  mfModel(
    'MfLocPoint',
    new Schema({ userId: String, branchId: String, deviceId: String, t: Date, lat: Number, lng: Number, acc: Number, mock: Boolean, bat: Number, chg: Boolean, spd: Number, hdg: Number, act: String, createdAt: Date }, opts('mf_location_points')),
  );
export const MfTrackState = () =>
  mfModel('MfTrackState', new Schema({ userId: String, branchId: String, deviceId: String, at: Date, state: String, details: Schema.Types.Mixed, createdAt: Date }, opts('mf_tracking_states')));
export const MfTrackBeat = () =>
  mfModel('MfTrackBeat', new Schema({ userId: { type: String, unique: true }, branchId: String, deviceId: String, at: Date, data: Schema.Types.Mixed }, opts('mf_tracking_beats')));
export const MfTrackToken = () =>
  mfModel('MfTrackToken', new Schema({ userId: String, sessionId: String, deviceId: String, hash: { type: String, index: true }, expiresAt: Date, revokedAt: Date, createdAt: Date }, opts('mf_tracking_tokens')));
export const MfTrackIncident = () =>
  mfModel('MfTrackIncident', new Schema({ userId: String, branchId: String, kind: String, date: String, openedAt: Date, resolvedAt: Date }, opts('mf_tracking_incidents')));
export const MfAttEvent = () =>
  mfModel(
    'MfAttEvent',
    new Schema(
      {
        clientId: { type: String, required: true, unique: true }, payloadHash: String, userId: String, branchId: String, type: String, at: Date, deviceTime: Date, receivedAt: Date, businessDate: String,
        geo: { lat: Number, lng: Number, accuracyM: Number, mock: Boolean, provider: String, at: Date }, mock: Boolean, geoUnavailableReason: String, photoMediaId: String, flags: [String], correctedBy: String, reason: String,
      },
      opts('mf_attendance_events'),
    ),
  );
export const MfAttOverride = () =>
  mfModel('MfAttOverride', new Schema({ userId: String, date: String, status: String, reason: String, by: String, at: Date }, opts('mf_attendance_overrides')));
export const MfLeave = () =>
  mfModel(
    'MfLeave',
    new Schema({ clientId: String, userId: String, branchId: String, from: String, to: String, reason: String, status: { type: String, default: 'pending' }, decidedBy: String, decidedAt: Date, decisionReason: String, createdAt: Date }, opts('mf_leave_requests')),
  );

export const MfNotification = () =>
  mfModel('MfNotification', new Schema({ userId: String, type: String, title: String, body: String, link: String, readAt: Date, createdAt: Date }, opts('mf_notifications')));
export const MfNotice = () =>
  mfModel('MfNotice', new Schema({ title: Schema.Types.Mixed, body: Schema.Types.Mixed, branchIds: [String], roles: [String], userIds: [String], priority: { type: String, default: 'normal' }, expiresAt: { type: Date, default: null }, requireAck: { type: Boolean, default: false }, recipientIds: [String], acks: [{ userId: String, at: Date }], createdBy: String, createdAt: Date }, opts('mf_notices')));

export const MfInboxItem = () =>
  mfModel('MfInboxItem', new Schema({ type: String, severity: String, status: { type: String, default: 'open' }, title: String, link: String, branchId: String, samityId: { type: String, default: null }, dedupeKey: String, snoozedUntil: Date, resolvedBy: String, resolvedAt: Date, createdAt: Date }, opts('mf_inbox')));

export const MfPushToken = () =>
  mfModel('MfPushToken', new Schema({ userId: String, deviceId: String, fcmToken: String, updatedAt: Date }, opts('mf_push_tokens')));

export const MfExportJob = () =>
  mfModel('MfExportJob', new Schema({ kind: String, params: Schema.Types.Mixed, status: String, key: String, rows: Number, requestedBy: String, createdAt: Date }, opts('mf_export_jobs')));

/** Daily portfolio numbers per branch and business date, written by the nightly job `mf.portfolio.snapshot` (FR-MF-209). */
export const MfPortfolioSnapshot = () =>
  mfModel('MfPortfolioSnapshot', new Schema({ branchId: String, date: String, outstandingPoisha: Number, arrearsPoisha: Number, activeLoans: Number, membersInArrears: Number, takenAt: Date }, opts('mf_portfolio_snapshots')));
