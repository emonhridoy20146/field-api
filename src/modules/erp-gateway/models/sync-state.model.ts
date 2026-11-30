import { Schema, model } from 'mongoose';

const syncStateSchema = new Schema(
  {
    _id: String, // e.g. 'customers:branch:3'
    cursor: { type: String, default: null }, // updated_since watermark (ISO)
    lastSuccessAt: { type: Date, default: null },
    lastErrorAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    consecutiveFailures: { type: Number, default: 0 },
    lagSec: { type: Number, default: null },
    // 1.17.0: a customer pull that ran out of time (manual sync button) continues here on the next run.
    resume: { type: Schema.Types.Mixed, default: null }, // { cursor, since, serverTime, done? (1.44.0) }
    // 1.44.0: ERP rows of this branch the mapper could not read on the last run ({ erpCustomerId, error }, at most 50).
    lastSkipped: { type: Schema.Types.Mixed, default: undefined },
    // 1.44.0: the customer scope (`erp.customerScope`) the watermark `cursor` was made with; absent = receivables.
    scope: { type: String, default: undefined },
    lockedUntil: { type: Date, default: null }, // manual sync lock (_id 'manual-sync')
    // 1.56.0 (ADR-074) — _id 'delta-run': when a full delta sync last ended (pull-to-refresh age check)
    lastRunAt: { type: Date, default: undefined },
    lastPartial: { type: Boolean, default: undefined },
    // _id 'changes': the ERP change list (`cursor` = last event id handled); supported false = the ERP answered 404
    supported: { type: Boolean, default: undefined },
    checkedAt: { type: Date, default: undefined },
    // _id 'webhook': when the ERP last pushed a verified event
    lastReceivedAt: { type: Date, default: undefined },
    lastEventType: { type: String, default: undefined },
  },
  { collection: 'erp_sync_state', versionKey: false },
);
export const ErpSyncStateModel = model('ErpSyncState', syncStateSchema);
