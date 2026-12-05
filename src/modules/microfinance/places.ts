import mongoose from 'mongoose';
import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import { recordMfChange } from './feed.js';
import { MfBranch, MfPlace } from './models.js';
import { permissionSet } from './rbac.js';

/**
 * Places: a text marker on the map (a shop, a mosque, a market …). Not customer data. Every MF user sees every place
 * (like Howlader, ADR-054). Owner decision 2026-12-05: the places Howlader staff set are shown here too, read only
 * (`source: "howlader"`); a place added here stays in Ashar Alo (own collection `mf_places`).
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

/** Every active place: Ashar Alo's own, then Howlader's (read only). */
export async function list(_actor: MfActor, q: { q?: string; bbox?: string }) {
  const f: Record<string, unknown> = { status: 'active' };
  if (q.q) f.name = { $regex: q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const rows = await MfPlace().find(f).sort({ name: 1 }).limit(2000).lean();
  const own = rows.map(placeDto);
  let shared: ReturnType<typeof sharedDto>[] = [];
  try {
    const h = mongoose.connection.collection('mapplaces'); // Howlader's collection of the `MapPlace` model
    const hf: Record<string, unknown> = { status: { $ne: 'deleted' } };
    if (q.q) hf.name = f.name;
    shared = (await h.find(hf).limit(2000).toArray()).filter((p) => p.point?.coordinates).map(sharedDto);
  } catch {
    shared = [];
  }
  return { items: [...own, ...shared] };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sharedDto = (p: any) => ({ id: `hw:${String(p._id)}`, name: String(p.name), ...(p.note ? { note: String(p.note) } : {}), icon: String(p.icon ?? 'other'), source: 'howlader' as const, location: { lat: Number(p.point.coordinates[1]), lng: Number(p.point.coordinates[0]) }, version: Number(p.version ?? 1), updatedAt: iso(p.updatedAt) });

async function everyBranch(): Promise<string[]> {
  return (await MfBranch().find({}, { _id: 1 }).lean()).map((b) => String(b._id));
}
/** A place is global: every branch's staff get it in their feed. */
async function publish(id: string, op: 'upsert' | 'delete') {
  for (const b of await everyBranch()) await recordMfChange({ entity: 'place', entityId: id, op, branchId: b, fanoutBranchId: b, ...(op === 'delete' ? { reason: 'scope' } : {}) });
}

export async function create(actor: MfActor, b: PlaceIn) {
  check(b);
  if (b.clientId) {
    const prior = await MfPlace().findOne({ createdBy: actor.id, clientId: b.clientId }).lean();
    if (prior) return { place: placeDto(prior), replayed: true };
  }
  const now = ctx().clock.now();
  const doc = await MfPlace().create({
    clientId: b.clientId ?? null, name: b.name.trim(), note: b.note?.trim() || null, icon: b.icon, point: { type: 'Point', coordinates: [b.location.lng, b.location.lat] },
    branchId: actor.branchIds[0] ?? null, status: 'active', createdBy: actor.id, updatedBy: actor.id, createdAt: now, updatedAt: now,
  });
  await recordAudit({ actorId: actor.id, action: 'mf.place.created', entity: 'place', entityId: String(doc._id), after: { name: doc.name, icon: doc.icon } });
  await publish(String(doc._id), 'upsert');
  return { place: placeDto(doc.toObject()), replayed: false };
}

export async function edit(actor: MfActor, id: string, b: { name?: string; note?: string | null; icon?: string; location?: { lat: number; lng: number } }) {
  check(b);
  const p = await MfPlace().findOne({ _id: id, status: 'active' });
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
  await p.save();
  await recordAudit({ actorId: actor.id, action: b.location ? 'mf.place.moved' : 'mf.place.updated', entity: 'place', entityId: id, after: { name: p.name, icon: p.icon } });
  await publish(id, 'upsert');
  return placeDto(p.toObject());
}

/** A phone edits its own place before the create came back: resolve it by the clientId (= the create's mutationId). */
export async function idByClientId(actor: MfActor, clientId: string): Promise<string> {
  const p = clientId ? await MfPlace().findOne({ createdBy: actor.id, clientId, status: 'active' }).lean() : null;
  if (!p) throw new AppError('NOT_FOUND');
  return String(p._id);
}

export async function remove(actor: MfActor, id: string, reason?: string) {
  const p = await MfPlace().findOne({ _id: id, status: 'active' });
  if (!p) throw new AppError('NOT_FOUND');
  p.status = 'deleted';
  p.deletedAt = ctx().clock.now();
  p.updatedAt = p.deletedAt;
  p.version = (p.version ?? 1) + 1;
  await p.save();
  await recordAudit({ actorId: actor.id, action: 'mf.place.deleted', entity: 'place', entityId: id, meta: { reason: reason ?? null } });
  await publish(id, 'delete');
}

/** Sync pull: every active place (global), ids given. */
export async function syncLoad(ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const p of await MfPlace().find({ _id: { $in: ids }, status: 'active' }).lean()) out.set(String(p._id), placeDto(p));
  return out;
}
export async function snapshotIds(): Promise<string[]> {
  return (await MfPlace().find({ status: 'active' }, { _id: 1 }).sort({ _id: 1 }).lean()).map((p) => String(p._id));
}
