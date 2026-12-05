import mongoose, { Schema } from 'mongoose';

/**
 * The places collection both businesses share (owner decision 2026-12-05): Howlader's `map_places`, on the main
 * connection. This is a DATA binding only — Howlader's module code is not imported (architecture rule) and its schema
 * is not changed: the shape below is the subset Ashar Alo reads and writes, written compatibly with Howlader's.
 */
const point = new Schema({ type: { type: String, enum: ['Point'], required: true }, coordinates: { type: [Number], required: true } }, { _id: false });
const event = new Schema(
  { type: String, by: String, at: Date, note: { type: String, default: null }, from: { type: Schema.Types.Mixed, default: null }, to: { type: Schema.Types.Mixed, default: null }, clientId: { type: String, default: null } },
  { _id: false },
);
const schema = new Schema(
  {
    clientId: { type: String, default: null }, branchId: { type: String, default: null }, name: { type: String, required: true }, note: { type: String, default: null }, icon: { type: String, required: true },
    point: { type: point, required: true }, status: { type: String, enum: ['active', 'deleted'], default: 'active' }, version: { type: Number, default: 1 },
    pendingMove: { type: Schema.Types.Mixed, default: null }, lastMoveDecision: { type: Schema.Types.Mixed, default: null }, events: { type: [event], default: [] },
    createdBy: { type: String, required: true }, updatedBy: { type: String, required: true }, createdAt: { type: Date, required: true }, updatedAt: { type: Date, required: true },
    deletedAt: { type: Date, default: null }, deletedBy: { type: String, default: null }, deleteReason: { type: String, default: null },
  },
  { collection: 'map_places', versionKey: false },
);
const make = () => mongoose.model('MfSharedPlace', schema);
export const SharedPlace = () => (mongoose.models.MfSharedPlace ?? make()) as unknown as ReturnType<typeof make>;
