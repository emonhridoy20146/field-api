import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { payloadHash } from '../../core/idempotency/index.js';
import { businessDate } from '../../core/time/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import type { MfDoc } from './db.js';
import { distanceM } from './collections.js';
import { recordMfChange, fanoutUpsert } from './feed.js';
import { iso } from './loan-view.js';
import { MfBranch, MfCustomer, MfNote, MfUser, MfVisit } from './models.js';
import { samityAllows, samityLimit } from './samity-scope.js';
import { hasAllBranches } from './rbac.js';
import { settingValue } from './settings.js';
import { ownsMedia } from './media.js';

/** FR-MF-100..106. Visits and notes are idempotent by `clientId` (= the sync mutationId); a repeat returns the stored row. */
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const nm = (n?: { bn?: string | null; en?: string | null } | null) => ({ bn: n?.bn ?? '', ...(n?.en ? { en: n.en } : {}) });
const inScope = (a: MfActor, branchId: string, samityId?: string | null) => (hasAllBranches(a.role) || a.branchIds.includes(branchId)) && samityAllows(a, samityId);

export interface GeoIn { lat: number; lng: number; accuracyM: number; mock: boolean; at: string; provider?: string }
export interface VisitIn { clientId: string; customerId: string; outcome?: string; note?: string; checkInAt?: string; checkOutAt?: string; geo?: GeoIn }

async function userRef(id: string) {
  const u = await MfUser().findById(id).lean();
  return { id, name: nm(u?.name), employeeCode: u?.employeeCode ?? '' };
}

export async function visitDto(v: MfDoc) {
  return (await visitDtos([v]))[0]!;
}

/** The visits with the names an office list needs (member, branch), looked up once for the whole page. */
export async function visitDtos(rows: MfDoc[]) {
  const [custs, branches] = await Promise.all([
    MfCustomer().find({ _id: { $in: [...new Set(rows.map((v) => v.customerId as string))] } }, { name: 1, code: 1 }).lean(),
    MfBranch().find({ _id: { $in: [...new Set(rows.map((v) => v.branchId as string).filter(Boolean))] } }, { code: 1, name: 1 }).lean(),
  ]);
  const C = new Map(custs.map((c) => [String(c._id), c]));
  const B = new Map(branches.map((b) => [String(b._id), b]));
  return Promise.all(rows.map(async (v) => {
    const c = C.get(v.customerId as string);
    const b = B.get(v.branchId as string);
    return {
      id: String(v._id), clientId: v.clientId, customerId: v.customerId, user: await userRef(v.userId), checkInAt: iso(v.checkInAt), outcome: v.outcome ?? 'other',
      customer: { id: v.customerId as string, name: nm(c?.name), code: (c?.code as string | undefined) ?? '' },
      ...(b ? { branch: { id: String(b._id), code: b.code as string, name: nm(b.name) } } : {}),
      geo: v.geo?.lat != null ? { lat: v.geo.lat, lng: v.geo.lng, accuracyM: v.geo.accuracyM, mock: !!v.geo.mock, at: iso(v.geo.at), ...(v.geo.provider ? { provider: v.geo.provider } : {}) } : { lat: 0, lng: 0, accuracyM: 0, mock: false, at: iso(v.checkInAt) },
      flags: v.flags ?? [], ...(v.checkOutAt ? { checkOutAt: iso(v.checkOutAt) } : {}), ...(v.note ? { note: v.note } : {}), ...(v.distanceToPinM != null ? { distanceToPinM: v.distanceToPinM } : {}), photos: (v.photos ?? []).map((p: { mediaId: string }) => ({ mediaId: p.mediaId })),
    };
  }));
}

export async function recordVisit(actor: MfActor, b: VisitIn): Promise<{ visit: MfDoc; replayed: boolean }> {
  const hash = payloadHash(b as unknown as Record<string, unknown>);
  const existing = await MfVisit().findOne({ clientId: b.clientId });
  if (existing) {
    if (existing.payloadHash !== hash || existing.userId !== actor.id) throw new AppError('IDEMPOTENCY_MISMATCH');
    return { visit: existing, replayed: true };
  }
  const cust = await MfCustomer().findById(b.customerId);
  if (!cust || !inScope(actor, cust.branchId, cust.samityId)) throw new AppError('NOT_FOUND');
  const outcomes = (await settingValue<string[]>('mf.visits.outcomes', cust.branchId)) ?? ['other'];
  const outcome = b.outcome ?? 'other';
  if (!outcomes.includes(outcome)) throw bad('outcome', 'not an allowed outcome');
  if ((b.note ?? '').length > 1000) throw bad('note', 'at most 1000 characters');
  const now = ctx().clock.now();
  const checkInAt = b.checkInAt ? new Date(b.checkInAt) : now;
  const flags: string[] = [];
  let distance: number | undefined;
  if (!b.geo) flags.push('no_location');
  else {
    if (b.geo.mock) flags.push('mock_location');
    if (cust.location?.coordinates?.length === 2) {
      distance = Math.round(distanceM({ lat: b.geo.lat, lng: b.geo.lng }, { lat: cust.location.coordinates[1], lng: cust.location.coordinates[0] }));
      if (distance > ((await settingValue<number>('mf.geofenceRadiusM', cust.branchId)) ?? 300)) flags.push('far_from_pin');
    }
  }
  const sameDay = await MfVisit().exists({ customerId: b.customerId, userId: actor.id, businessDate: businessDate(checkInAt) });
  if (sameDay) flags.push('same_day_repeat'); // a warning, never blocking (FR-MF-100)
  const doc = await MfVisit().create({
    clientId: b.clientId, payloadHash: hash, customerId: b.customerId, branchId: cust.branchId, samityId: cust.samityId ?? null, userId: actor.id, outcome, note: b.note, geo: b.geo ? { ...b.geo, at: new Date(b.geo.at) } : undefined,
    distanceToPinM: distance, flags, checkInAt, checkOutAt: b.checkOutAt ? new Date(b.checkOutAt) : undefined, businessDate: businessDate(checkInAt), receivedAt: now, photos: [],
  });
  await recordAudit({ actorId: actor.id, action: 'mf.visit.recorded', entity: 'visit', entityId: String(doc._id), after: { customerId: b.customerId, outcome, flags } });
  await recordMfChange({ entity: 'visit', entityId: String(doc._id), op: 'upsert', branchId: cust.branchId, fanoutBranchId: undefined, userIds: [actor.id] });
  await fanoutUpsert('visit', String(doc._id), cust.branchId);
  return { visit: doc, replayed: false };
}

/** The phone links its confirmed photos to a visit it already sent (`visit` with op `update`). */
export async function linkVisitPhotos(actor: MfActor, visitClientId: string, mediaIds: string[]) {
  const v = await MfVisit().findOne({ clientId: visitClientId });
  if (!v || v.userId !== actor.id) throw new AppError('NOT_FOUND');
  for (const id of mediaIds) if (!(await ownsMedia(actor, id))) throw bad('photoMediaIds', 'not your upload');
  const have = new Set((v.photos ?? []).map((p: { mediaId: string }) => p.mediaId));
  for (const id of mediaIds) if (!have.has(id)) v.photos.push({ mediaId: id });
  await v.save();
  await recordMfChange({ entity: 'visit', entityId: String(v._id), op: 'upsert', branchId: v.branchId, fanoutBranchId: undefined, userIds: [actor.id] });
  await fanoutUpsert('visit', String(v._id), v.branchId);
  return String(v._id);
}

/** Check-out by the visit's id or its clientId (the phone only knows the clientId until the first answer). */
export async function checkoutVisit(actor: MfActor, idOrClient: string, checkOutAt?: string) {
  const v = (await MfVisit().findOne({ clientId: idOrClient })) ?? (/^[0-9a-f]{24}$/i.test(idOrClient) ? await MfVisit().findById(idOrClient) : null);
  if (!v || (v.userId !== actor.id && !inScope(actor, v.branchId, v.samityId))) throw new AppError('NOT_FOUND');
  if (v.userId !== actor.id) throw new AppError('FORBIDDEN', { permission: 'mf.visit.record' });
  if (!v.checkOutAt) {
    v.checkOutAt = checkOutAt ? new Date(checkOutAt) : ctx().clock.now();
    await v.save();
    await recordMfChange({ entity: 'visit', entityId: String(v._id), op: 'upsert', branchId: v.branchId, fanoutBranchId: undefined, userIds: [actor.id] });
    await fanoutUpsert('visit', String(v._id), v.branchId);
  }
  return visitDto(v);
}

export async function getVisit(actor: MfActor, id: string) {
  const v = await MfVisit().findById(id);
  if (!v || (v.userId !== actor.id && !inScope(actor, v.branchId, v.samityId))) throw new AppError('NOT_FOUND');
  return visitDto(v);
}

function visitFilter(actor: MfActor, q: Record<string, string | undefined>) {
  const f: Record<string, unknown> = {};
  if (actor.role === 'mf_field_staff') f.userId = actor.id;
  else if (!hasAllBranches(actor.role)) Object.assign(f, { branchId: { $in: actor.branchIds } }, samityLimit(actor));
  if (q.branchId) f.branchId = hasAllBranches(actor.role) || actor.branchIds.includes(q.branchId) ? q.branchId : { $in: [] };
  if (q.userId && actor.role !== 'mf_field_staff') f.userId = q.userId;
  if (q.customerId) f.customerId = q.customerId;
  if (q.from || q.to) f.businessDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  if (q.flag) f.flags = q.flag;
  return f;
}

export async function listVisits(actor: MfActor, q: Record<string, string | undefined>, limit: number) {
  const f = visitFilter(actor, q);
  if (q.outcome) f.outcome = q.outcome.includes(',') ? { $in: q.outcome.split(',') } : q.outcome;
  const rows = await MfVisit().find({ ...f, ...(q.cursor ? { _id: { $lt: q.cursor } } : {}) }).sort({ _id: -1 }).limit(limit + 1).lean();
  const page = rows.slice(0, limit);
  return { items: await visitDtos(page), nextCursor: rows.length > limit ? String(page[page.length - 1]!._id) : null };
}

/** FR-MF-106: counts per outcome for the chips and KPI strip of the admin Visits page (same filters as the list, except outcome). */
export async function visitsSummary(actor: MfActor, q: Record<string, string | undefined>) {
  const f = visitFilter(actor, q);
  const rows = await MfVisit().find(f, { outcome: 1, userId: 1, customerId: 1, flags: 1 }).lean();
  const byOutcome: Record<string, number> = {};
  for (const r of rows) byOutcome[(r.outcome as string) ?? 'other'] = (byOutcome[(r.outcome as string) ?? 'other'] ?? 0) + 1;
  const staff = new Set(rows.map((r) => r.userId as string));
  return {
    total: rows.length, byOutcome, staff: staff.size, members: new Set(rows.map((r) => r.customerId as string)).size,
    flagged: rows.filter((r) => ((r.flags as string[] | undefined) ?? []).length > 0).length,
    farFromPin: rows.filter((r) => ((r.flags as string[] | undefined) ?? []).includes('far_from_pin')).length,
    noLocation: rows.filter((r) => ((r.flags as string[] | undefined) ?? []).includes('no_location')).length,
  };
}

// ---------- notes (FR-MF-104)
export async function noteDto(n: MfDoc) {
  return { id: String(n._id), clientId: n.clientId, customerId: n.customerId, category: n.category, text: n.text, createdAt: iso(n.createdAt), ...(n.createdBy ? { createdBy: await userRef(n.createdBy) } : {}) };
}

export async function addNote(actor: MfActor, customerId: string, b: { clientId: string; category: string; text: string }): Promise<{ note: MfDoc; replayed: boolean }> {
  const existing = await MfNote().findOne({ clientId: b.clientId });
  if (existing) {
    if (existing.createdBy !== actor.id || existing.text !== b.text) throw new AppError('IDEMPOTENCY_MISMATCH');
    return { note: existing, replayed: true };
  }
  const cust = await MfCustomer().findById(customerId);
  if (!cust || !inScope(actor, cust.branchId, cust.samityId)) throw new AppError('NOT_FOUND');
  const text = (b.text ?? '').trim();
  if (!text || text.length > 1000) throw bad('text', '1 to 1000 characters');
  const now = ctx().clock.now();
  const note = await MfNote().create({ clientId: b.clientId, customerId, branchId: cust.branchId, samityId: cust.samityId ?? null, category: b.category || 'general', text, createdBy: actor.id, createdAt: now, updatedAt: now });
  await recordMfChange({ entity: 'note', entityId: String(note._id), op: 'upsert', branchId: cust.branchId, fanoutBranchId: undefined, userIds: [actor.id] });
  await fanoutUpsert('note', String(note._id), cust.branchId);
  return { note, replayed: false };
}

/** The author may change a note for 15 minutes (FR-MF-104). */
export async function patchNote(actor: MfActor, id: string, b: { category?: string; text?: string }) {
  const n = await MfNote().findById(id);
  if (!n || !inScope(actor, n.branchId, n.samityId)) throw new AppError('NOT_FOUND');
  if (n.createdBy !== actor.id) throw new AppError('FORBIDDEN', { permission: 'mf.note.create' });
  if (ctx().clock.now().getTime() - n.createdAt.getTime() > 15 * 60_000) throw new AppError('BUSINESS_RULE', { reason: 'EDIT_WINDOW_OVER' });
  if (b.text !== undefined) { if (!b.text.trim() || b.text.length > 1000) throw bad('text', '1 to 1000 characters'); n.text = b.text.trim(); }
  if (b.category) n.category = b.category;
  n.updatedAt = ctx().clock.now();
  await n.save();
  await fanoutUpsert('note', String(n._id), n.branchId);
  return noteDto(n);
}

export async function listNotes(actor: MfActor, customerId: string, limit = 20, cursor?: string) {
  const cust = await MfCustomer().findById(customerId);
  if (!cust || !inScope(actor, cust.branchId, cust.samityId)) throw new AppError('NOT_FOUND');
  const rows = await MfNote().find({ customerId, ...(cursor ? { _id: { $lt: cursor } } : {}) }).sort({ _id: -1 }).limit(limit + 1).lean();
  const page = rows.slice(0, limit);
  return { items: await Promise.all(page.map((n) => noteDto(n))), nextCursor: rows.length > limit ? String(page[page.length - 1]!._id) : null };
}
