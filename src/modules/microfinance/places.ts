import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import { recordMfChange } from './feed.js';
import { MfBranch } from './models.js';
import { SharedPlace } from './shared-places.js';
import { mfConn } from './db.js';
import { permissionSet } from './rbac.js';

/**
 * Places: a text marker on the map (a shop, a mosque, a market …). Not customer data. Owner decision 2026-12-05: ONE set
 * of places for both businesses — Howlader's collection `map_places` is the single store. A place added from the Ashar
 * Alo app is written there and goes out on BOTH change feeds; a place set by Howlader staff reaches MF phones through
 * the `place.changed` event (see `watchPlaces`). Customer pins are NOT shared (they stay in each business's own data).
 * The shared-store documents carry the creator's id as a string; an MF user's id never clashes with a Howlader id.
 */
export const PLACE_ICONS = ['shop', 'market', 'mosque', 'school', 'bank', 'hospital', 'bus_stop', 'office', 'landmark', 'other'] as const;
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const iso = (d?: Date | string | null) => (d ? new Date(d).toISOString() : undefined);
const inBd = (lat: number, lng: number) => lat >= 20.3 && lat <= 26.8 && lng >= 87.9 && lng <= 92.8;

export interface PlaceIn { clientId?: string; name: string; note?: string | null; icon: string; location: { lat: number; lng: number } }

function check(b: { name?: string; note?: string | null; icon?: string; location?: { lat: number; lng: number } }) {
  if (b.name !== undefined && (!b.name.trim() || b.name.trim().length > 80)) throw bad('name', '1 to 80 characters');
  if (b.note != null && b.note.length > 300) throw bad('note', 'at most 300 characters');
  if (b.icon !== undefined && !(PLACE_ICONS as readonly string[]).includes(b.icon)) throw bad('icon', 'unknown icon');
  if (b.location && !inBd(b.location.lat, b.location.lng)) throw bad('location', 'outside Bangladesh');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const placeDto = (p: any) => ({
  id: String(p._id), ...(p.clientId ? { clientId: p.clientId } : {}), name: p.name, ...(p.note ? { note: p.note } : {}), icon: p.icon, source: 'mf' as const,
  location: { lat: p.point.coordinates[1] as number, lng: p.point.coordinates[0] as number }, version: p.version ?? 1, createdBy: p.createdBy, updatedAt: iso(p.updatedAt),
});

export async function list(_actor: MfActor, q: { q?: string; bbox?: string }) {
  const f: Record<string, unknown> = { status: 'active' };
  if (q.q) f.name = { $regex: q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const rows = await SharedPlace().find(f).sort({ name: 1 }).limit(2000).lean();
  return { items: rows.map(placeDto) };
}

async function everyBranch(): Promise<string[]> {
  return (await MfBranch().find({}, { _id: 1 }).lean()).map((b) => String(b._id));
}
/** A place is global: every branch's staff get it in their feed. */
async function publish(id: string, op: 'upsert' | 'delete') {
  await publishMf(id, op);
}
export async function publishMf(id: string, op: 'upsert' | 'delete') {
  for (const b of await everyBranch()) await recordMfChange({ entity: 'place', entityId: id, op, branchId: b, fanoutBranchId: b, ...(op === 'delete' ? { reason: 'scope' } : {}) });
}

export async function create(actor: MfActor, b: PlaceIn) {
  check(b);
  if (b.clientId) {
    const prior = await SharedPlace().findOne({ createdBy: actor.id, clientId: b.clientId }).lean();
    if (prior) return { place: placeDto(prior), replayed: true };
  }
  const now = ctx().clock.now();
  const doc = await SharedPlace().create({
    clientId: b.clientId ?? null, name: b.name.trim(), note: b.note?.trim() || null, icon: b.icon, point: { type: 'Point', coordinates: [b.location.lng, b.location.lat] },
    branchId: null, status: 'active', createdBy: actor.id, updatedBy: actor.id, createdAt: now, updatedAt: now,
    events: [{ type: 'created', by: actor.id, at: now, note: null, from: null, to: { lat: b.location.lat, lng: b.location.lng }, clientId: null }],
  });
  await recordAudit({ actorId: actor.id, action: 'mf.place.created', entity: 'place', entityId: String(doc._id), after: { name: doc.name, icon: doc.icon } });
  await publish(String(doc._id), 'upsert');
  return { place: placeDto(doc.toObject()), replayed: false };
}

export async function edit(actor: MfActor, id: string, b: { name?: string; note?: string | null; icon?: string; location?: { lat: number; lng: number } }) {
  check(b);
  const p = await SharedPlace().findOne({ _id: id, status: 'active' });
  if (!p) throw new AppError('NOT_FOUND');
  const manage = (await permissionSet(actor)).has('mf.place.manage');
  if (!manage && p.createdBy !== actor.id) throw new AppError('FORBIDDEN', { reason: 'ONLY_YOUR_OWN_PLACE' });
  if (b.location && !manage) throw new AppError('FORBIDDEN', { reason: 'MOVE_NEEDS_MANAGE' });
  if (b.name !== undefined) p.name = b.name.trim();
  if (b.note !== undefined) p.note = b.note?.trim() || null;
  if (b.icon !== undefined) p.icon = b.icon;
  if (b.location) p.point = { type: 'Point', coordinates: [b.location.lng, b.location.lat] };
  p.updatedBy = actor.id;
  p.updatedAt = ctx().clock.now();
  p.version = (p.version ?? 1) + 1;
  p.events.push({ type: b.location ? 'moved' : 'edited', by: actor.id, at: p.updatedAt, note: null, from: null, to: b.location ?? null, clientId: null } as never);
  await p.save();
  await recordAudit({ actorId: actor.id, action: b.location ? 'mf.place.moved' : 'mf.place.updated', entity: 'place', entityId: id, after: { name: p.name, icon: p.icon } });
  await publish(id, 'upsert');
  return placeDto(p.toObject());
}

/** A phone edits its own place before the create came back: resolve it by the clientId (= the create's mutationId). */
export async function idByClientId(actor: MfActor, clientId: string): Promise<string> {
  const p = clientId ? await SharedPlace().findOne({ createdBy: actor.id, clientId, status: 'active' }).lean() : null;
  if (!p) throw new AppError('NOT_FOUND');
  return String(p._id);
}

export async function remove(actor: MfActor, id: string, reason?: string) {
  const p = await SharedPlace().findOne({ _id: id, status: 'active' });
  if (!p) throw new AppError('NOT_FOUND');
  p.status = 'deleted';
  p.deletedAt = ctx().clock.now();
  p.deletedBy = actor.id;
  p.deleteReason = reason ?? null;
  p.updatedAt = p.deletedAt;
  p.events.push({ type: 'deleted', by: actor.id, at: p.deletedAt, note: reason ?? null, from: null, to: null, clientId: null } as never);
  p.version = (p.version ?? 1) + 1;
  await p.save();
  await recordAudit({ actorId: actor.id, action: 'mf.place.deleted', entity: 'place', entityId: id, meta: { reason: reason ?? null } });
  await publish(id, 'delete');
}

/** Sync pull: every active place (global), ids given. */
export async function syncLoad(ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const p of await SharedPlace().find({ _id: { $in: ids }, status: 'active' }).lean()) out.set(String(p._id), placeDto(p));
  return out;
}
export async function snapshotIds(): Promise<string[]> {
  return (await SharedPlace().find({ status: 'active' }, { _id: 1 }).sort({ _id: 1 }).lean()).map((p) => String(p._id));
}

/**
 * Places set from the Howlader app land in the shared collection without any call into this module (and Howlader code is
 * not touched). Before a pull we look at what changed there since the last look (`updatedAt` watermark kept in our own
 * database) and put it on the Ashar Alo feed. At most once every 20 seconds per process; only reads Howlader's data.
 */
let lastScan = 0;
export async function syncSharedPlaces(force = false): Promise<void> {
  const nowMs = ctx().clock.now().getTime();
  if (!force && nowMs - lastScan < 20_000) return;
  lastScan = nowMs;
  const meta = mfConn().db!.collection('mf_meta');
  const mark = (await meta.findOne({ _id: 'places_watermark' as never })) as { at?: Date } | null;
  if (!mark?.at) { await meta.updateOne({ _id: 'places_watermark' as never }, { $set: { at: ctx().clock.now() } }, { upsert: true }); return; } // first look: the snapshot already has everything
  const since = mark.at;
  const rows = await SharedPlace().find({ updatedAt: { $gt: since } }, { _id: 1, status: 1, updatedAt: 1 }).sort({ updatedAt: 1 }).limit(500).lean();
  if (!rows.length) return;
  for (const r of rows) await publishMf(String(r._id), r.status === 'deleted' ? 'delete' : 'upsert');
  await meta.updateOne({ _id: 'places_watermark' as never }, { $set: { at: rows[rows.length - 1]!.updatedAt } }, { upsert: true });
}
