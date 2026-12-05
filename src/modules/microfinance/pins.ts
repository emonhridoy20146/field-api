import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { payloadHash } from '../../core/idempotency/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import type { MfDoc } from './db.js';
import { distanceM } from './collections.js';
import { setLocation } from './customers.js';
import { recordMfChange, fanoutUpsert } from './feed.js';
import { iso } from './loan-view.js';
import { MfBranch, MfContactAttempt, MfCustomer, MfPinProposal, MfUser } from './models.js';
import { samityAllows, samityLimit } from './samity-scope.js';
import { hasAllBranches, permissionSet } from './rbac.js';
import { settingValue } from './settings.js';

/** FR-MF-140..142 pin proposals and FR-MF-105 contact attempts. */
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const nm = (n?: { bn?: string | null; en?: string | null } | null) => ({ bn: n?.bn ?? '', ...(n?.en ? { en: n.en } : {}) });
const inScope = (a: MfActor, branchId: string, samityId?: string | null) => (hasAllBranches(a.role) || a.branchIds.includes(branchId)) && samityAllows(a, samityId);
const ref = async (id?: string | null) => {
  if (!id) return undefined;
  const u = await MfUser().findById(id).lean();
  return { id, name: nm(u?.name), employeeCode: u?.employeeCode ?? '' };
};

export interface PinIn { clientId: string; method: 'gps' | 'map'; lat: number; lng: number; mock: boolean; accuracyM?: number; note?: string; photoMediaId?: string }

export async function pinDto(p: MfDoc, names?: { customer?: MfDoc | null; branch?: MfDoc | null }) {
  const c = names ? names.customer : await MfCustomer().findById(p.customerId, { name: 1, code: 1, address: 1 }).lean();
  const b = names ? names.branch : p.branchId ? await MfBranch().findById(p.branchId, { code: 1, name: 1 }).lean() : null;
  return {
    id: String(p._id), customerId: p.customerId,
    // 1.73.0: who and where, so the approval queue reads without opening the member
    customer: { id: p.customerId as string, name: nm(c?.name), code: (c?.code as string | undefined) ?? '', ...(c?.address?.village ? { village: c.address.village as string } : {}) },
    ...(b ? { branch: { id: String(b._id), code: b.code as string, name: nm(b.name) } } : {}), status: p.status, point: { lat: p.lat, lng: p.lng }, method: p.method, mock: !!p.mock,
    ...(p.accuracyM != null ? { accuracyM: p.accuracyM } : {}), createdAt: iso(p.createdAt), currentPoint: p.currentLat != null ? { lat: p.currentLat, lng: p.currentLng } : null,
    ...(p.distanceM != null ? { distanceM: p.distanceM } : {}), ...(p.proposedBy ? { proposedBy: await ref(p.proposedBy) } : {}), ...(p.decidedBy ? { decidedBy: await ref(p.decidedBy), decidedAt: iso(p.decidedAt) } : {}), ...(p.reason ? { reason: p.reason } : {}),
  };
}
async function changed(p: MfDoc) {
  await recordMfChange({ entity: 'pin_proposal', entityId: String(p._id), op: 'upsert', branchId: p.branchId, fanoutBranchId: undefined, userIds: [p.proposedBy] });
  await fanoutUpsert('pin_proposal', String(p._id), p.branchId);
}

/**
 * The rule (FR-MF-141): an approver sets the pin directly; a customer with no pin takes the staff pin at once (`when_missing`);
 * a move of an existing pin waits for an approver.
 */
export async function proposePin(actor: MfActor, customerId: string, b: PinIn): Promise<{ proposal: MfDoc; applied: boolean; direct: boolean; replayed: boolean }> {
  const hash = payloadHash(b as unknown as Record<string, unknown>);
  const existing = await MfPinProposal().findOne({ clientId: b.clientId });
  if (existing) {
    if (existing.payloadHash !== hash || existing.proposedBy !== actor.id) throw new AppError('IDEMPOTENCY_MISMATCH');
    return { proposal: existing, applied: existing.status === 'approved', direct: !!existing.direct, replayed: true };
  }
  const cust = await MfCustomer().findById(customerId);
  if (!cust || !inScope(actor, cust.branchId, cust.samityId)) throw new AppError('NOT_FOUND');
  if (b.mock) throw bad('mock', 'a mock location cannot be proposed');
  const maxAcc = (await settingValue<number>('mf.customers.pinMaxAccuracyM', cust.branchId)) ?? 30;
  if (b.method === 'gps' && (b.accuracyM ?? Infinity) > maxAcc) throw bad('accuracyM', `GPS accuracy must be ${maxAcc} m or better`);
  const hasPin = cust.locationStatus === 'ok' && cust.location?.coordinates?.length === 2;
  const cur = hasPin ? { lat: cust.location.coordinates[1] as number, lng: cust.location.coordinates[0] as number } : null;
  const now = ctx().clock.now();
  const approver = (await permissionSet(actor)).has('mf.pin.approve');
  const applyNow = approver || !hasPin;
  if (!applyNow) for (const old of await MfPinProposal().find({ customerId, status: 'pending' })) { old.status = 'superseded'; await old.save(); await changed(old); }
  const doc = await MfPinProposal().create({
    clientId: b.clientId, payloadHash: hash, customerId, branchId: cust.branchId, samityId: cust.samityId ?? null, proposedBy: actor.id, method: b.method, lat: b.lat, lng: b.lng, accuracyM: b.accuracyM, mock: false, note: b.note,
    photoMediaId: b.photoMediaId, currentLat: cur?.lat, currentLng: cur?.lng, distanceM: cur ? Math.round(distanceM(cur, { lat: b.lat, lng: b.lng })) : undefined,
    status: applyNow ? 'approved' : 'pending', direct: approver, decidedBy: applyNow ? actor.id : undefined, decidedAt: applyNow ? now : undefined, createdAt: now,
  });
  if (applyNow) await setLocation(actor, customerId, { lat: b.lat, lng: b.lng }, approver ? 'pin set by approver' : 'pin set by staff (customer had none)');
  await recordAudit({ actorId: actor.id, action: 'mf.pin.proposed', entity: 'customer', entityId: customerId, after: { proposalId: String(doc._id), status: doc.status, direct: approver } });
  await changed(doc);
  return { proposal: doc, applied: applyNow, direct: approver, replayed: false };
}

export async function decidePin(actor: MfActor, id: string, b: { decision: 'approve' | 'reject'; reason?: string }) {
  const p = await MfPinProposal().findById(id);
  if (!p || !inScope(actor, p.branchId, p.samityId)) throw new AppError('NOT_FOUND');
  if (p.status !== 'pending') throw new AppError('BUSINESS_RULE', { reason: 'NOT_PENDING' });
  if (b.decision === 'reject' && (b.reason ?? '').trim().length < 5) throw bad('reason', 'at least 5 characters');
  p.status = b.decision === 'approve' ? 'approved' : 'rejected';
  p.decidedBy = actor.id; p.decidedAt = ctx().clock.now(); p.reason = b.reason;
  await p.save();
  if (b.decision === 'approve') await setLocation(actor, p.customerId, { lat: p.lat, lng: p.lng }, 'pin proposal approved');
  await recordAudit({ actorId: actor.id, action: `mf.pin.${b.decision === 'approve' ? 'approved' : 'rejected'}`, entity: 'customer', entityId: p.customerId, after: { proposalId: id }, meta: { reason: b.reason } });
  await changed(p);
  return pinDto(p);
}

export async function listPins(actor: MfActor, q: { status?: string; branchId?: string; userId?: string; q?: string }, mine = false) {
  const f: Record<string, unknown> = {};
  if (mine) f.proposedBy = actor.id;
  else if (!hasAllBranches(actor.role)) Object.assign(f, { branchId: { $in: actor.branchIds } }, samityLimit(actor));
  if (q.branchId) f.branchId = mine || hasAllBranches(actor.role) || actor.branchIds.includes(q.branchId) ? q.branchId : { $in: [] };
  if (q.userId && !mine) f.proposedBy = q.userId;
  // counts per status for the chips, before the status filter
  const g = await MfPinProposal().aggregate([{ $match: f }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  const counts: Record<string, number> = { pending: 0, approved: 0, rejected: 0, superseded: 0 };
  for (const r of g) counts[r._id as string] = r.n as number;
  if (q.status) f.status = q.status;
  const rows = await MfPinProposal().find(f).sort({ _id: -1 }).limit(200).lean();
  const [custs, branches] = await Promise.all([
    MfCustomer().find({ _id: { $in: [...new Set(rows.map((r) => r.customerId as string))] } }, { name: 1, code: 1, address: 1 }).lean(),
    MfBranch().find({ _id: { $in: [...new Set(rows.map((r) => r.branchId as string).filter(Boolean))] } }, { code: 1, name: 1 }).lean(),
  ]);
  const C = new Map(custs.map((c) => [String(c._id), c]));
  const B = new Map(branches.map((x) => [String(x._id), x]));
  return { items: await Promise.all(rows.map((p) => pinDto(p, { customer: C.get(p.customerId as string) ?? null, branch: B.get(p.branchId as string) ?? null }))), counts };
}

// ---------- contact attempts (sync only; the number is never stored)
export interface ContactIn { clientId: string; customerId: string; channel: string; at: string; outcome?: string; target?: string; phoneIndex?: number; durationSec?: number | null; note?: string }
export async function recordContact(actor: MfActor, b: ContactIn) {
  const existing = await MfContactAttempt().findOne({ clientId: b.clientId });
  if (existing) return { id: String(existing._id), replayed: true };
  const cust = await MfCustomer().findById(b.customerId);
  if (!cust || !inScope(actor, cust.branchId, cust.samityId)) throw new AppError('NOT_FOUND');
  if (!['call', 'sms', 'whatsapp'].includes(b.channel)) throw bad('channel', 'unknown channel');
  const doc = await MfContactAttempt().create({ ...b, durationSec: b.durationSec ?? undefined, at: new Date(b.at), branchId: cust.branchId, samityId: cust.samityId ?? null, userId: actor.id, receivedAt: ctx().clock.now() });
  return { id: String(doc._id), replayed: false };
}
