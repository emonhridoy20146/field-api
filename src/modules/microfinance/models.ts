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
        active: { type: Boolean, default: true }, linkedFosUserId: { type: String, default: null }, locale: { type: String, default: 'bn' },
        failedLogins: { type: Number, default: 0 }, lockedUntil: { type: Date, default: null }, lastLoginAt: Date,
        createdAt: Date, updatedAt: Date, version: { type: Number, default: 1 },
      },
      opts('mf_users'),
    ),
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
