import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { payloadHash } from '../../core/idempotency/index.js';
import { businessDate } from '../../core/time/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import type { MfDoc } from './db.js';
import { outstandingOf } from './domain/loan.js';
import { recordMfChange, fanoutUpsert } from './feed.js';
import { onCollectionChanged } from './promises.js';
import { iso } from './loan-view.js';
import { raise } from './inbox.js';
import { MfBranch, MfCollection, MfCounter, MfCustomer, MfLoan, MfReceiptBlock, MfUser } from './models.js';
import { hasAllBranches } from './rbac.js';
import { samityAllows, samityLimit } from './samity-scope.js';
import { settingValue } from './settings.js';
import { refreshCustomer } from './customer-cache.js';

/** FR-MF-070…080. Money is poisha integers; a counted collection is `received`/`verified`/`resolved_applied`. */
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const nm = (n?: { bn?: string | null; en?: string | null } | null) => ({ bn: n?.bn ?? '', ...(n?.en ? { en: n.en } : {}) });

export interface CollectionInput {
  clientId: string;
  customerId: string;
  loanId?: string;
  amountPoisha: number;
  method: string;
  transactionRef?: string;
  payerName?: string;
  note?: string;
  receiptNo: string;
  physicalReceiptNo?: string;
  recordedAt: string;
  deviceTime: string;
  geo?: { lat: number; lng: number; accuracyM: number; mock: boolean; at: string; provider?: string };
  geoUnavailableReason?: string;
  photoMediaId?: string;
  visitClientId?: string;
}

export const distanceM = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const r = Math.PI / 180, R = 6371000;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};

/** `pre` lets a list load the collectors once for all its rows instead of once per row. */
export async function collectionDto(c: MfDoc, pre?: Map<string, { name?: { bn?: string | null; en?: string | null } | null; employeeCode?: string | null }>) {
  const users = pre ? null : await MfUser().find({ _id: { $in: [c.collectorId, c.void?.by, c.resolution?.by].filter(Boolean) } }).lean();
  const ref = (id: string) => { const u = pre ? pre.get(id) : users!.find((x) => String(x._id) === id); return { id, name: nm(u?.name), employeeCode: u?.employeeCode ?? '' }; };
  return {
    id: String(c._id), clientId: c.clientId, customerId: c.customerId, loanId: c.loanId ?? '', branchId: c.branchId, collector: ref(c.collectorId),
    amountPoisha: c.amountPoisha, method: c.method, receiptNo: c.receiptNo, recordedAt: iso(c.recordedAt), deviceTime: iso(c.deviceTime), receivedAt: iso(c.receivedAt),
    businessDate: c.businessDate, status: c.status, counted: !!c.counted, flags: c.flags ?? [], outstandingAfterPoisha: c.outstandingAfterPoisha ?? 0,
    ...(c.transactionRef ? { transactionRef: c.transactionRef } : {}), ...(c.payerName ? { payerName: c.payerName } : {}), ...(c.note ? { note: c.note } : {}),
    ...(c.physicalReceiptNo ? { physicalReceiptNo: c.physicalReceiptNo } : {}), ...(c.photoMediaId ? { photoMediaId: c.photoMediaId } : {}),
    ...(c.geo?.lat != null ? { geo: { lat: c.geo.lat, lng: c.geo.lng, accuracyM: c.geo.accuracyM, mock: !!c.geo.mock, at: iso(c.geo.at), ...(c.geo.provider ? { provider: c.geo.provider } : {}) } } : {}),
    ...(c.geoUnavailableReason ? { geoUnavailableReason: c.geoUnavailableReason } : {}), ...(c.conflictCode ? { conflictCode: c.conflictCode } : {}),
    ...(c.resolution?.action ? { resolution: { action: c.resolution.action, by: ref(c.resolution.by), at: iso(c.resolution.at), ...(c.resolution.note ? { note: c.resolution.note } : {}) } } : {}),
    ...(c.void?.by ? { void: { by: ref(c.void.by), at: iso(c.void.at), reason: c.void.reason } } : {}),
  };
}

/** The collector sees own collections; managers see their branches. */
async function fanout(c: MfDoc) {
  await recordMfChange({ entity: 'collection', entityId: String(c._id), op: 'upsert', branchId: c.branchId, fanoutBranchId: undefined, userIds: [c.collectorId] });
  await fanoutUpsert('collection', String(c._id), c.branchId);
}

async function applyToLoan(loanId: string, delta: number) {
  const l = await MfLoan().findByIdAndUpdate(loanId, { $inc: { paidPoisha: delta } }, { new: true });
  if (!l) return null;
  l.outstandingPoisha = outstandingOf({ openingReceivablePoisha: l.openingReceivablePoisha, adjustmentsPoisha: l.adjustmentsPoisha ?? 0, paidPoisha: l.paidPoisha ?? 0 });
  if (l.status === 'active' && l.outstandingPoisha <= 0) l.status = 'paid_off';
  if (l.status === 'paid_off' && l.outstandingPoisha > 0) l.status = 'active';
  if (delta > 0) l.lastCollectionAt = ctx().clock.now();
  l.version = (l.version ?? 1) + 1;
  l.updatedAt = ctx().clock.now();
  await l.save();
  return l;
}

/** FR-MF-070/072/074/076/077. A well-formed collection is never dropped: problems become a conflict. */
export async function recordCollection(actor: MfActor, b: CollectionInput): Promise<{ collection: MfDoc; replayed: boolean; conflict?: { code: string } }> {
  const hash = payloadHash(b as unknown as Record<string, unknown>);
  const existing = await MfCollection().findOne({ clientId: b.clientId });
  if (existing) {
    if (existing.payloadHash !== hash || existing.collectorId !== actor.id) throw new AppError('IDEMPOTENCY_MISMATCH');
    return { collection: existing, replayed: true, ...(existing.conflictCode ? { conflict: { code: existing.conflictCode } } : {}) };
  }
  if (!Number.isInteger(b.amountPoisha) || b.amountPoisha <= 0) throw bad('amountPoisha', 'must be a positive amount in poisha');
  const methods = (await settingValue<string[]>('mf.collections.methods', actor.branchIds[0] ?? null)) ?? ['cash'];
  if (!methods.includes(b.method)) throw bad('method', 'not an allowed method');
  if (b.method !== 'cash' && !b.transactionRef?.trim()) throw bad('transactionRef', 'required for non-cash methods');
  const recordedAt = new Date(b.recordedAt), deviceTime = new Date(b.deviceTime);
  if (Number.isNaN(recordedAt.getTime()) || Number.isNaN(deviceTime.getTime())) throw bad('recordedAt', 'invalid time');
  if (await MfCollection().exists({ receiptNo: b.receiptNo })) throw new AppError('BUSINESS_RULE', { reason: 'RECEIPT_NO_TAKEN' });
  const now = ctx().clock.now();

  const cust = await MfCustomer().findById(b.customerId);
  const inScope = !!cust && (hasAllBranches(actor.role) || actor.branchIds.includes(cust.branchId)) && samityAllows(actor, cust.samityId);
  let loan: MfDoc | null = null;
  let conflictCode: string | null = null;
  if (!cust || !inScope) conflictCode = 'NOT_IN_SCOPE_AT_RECORD_TIME';
  else if (cust.status === 'closed') conflictCode = 'CUSTOMER_CLOSED';
  else {
    if (b.loanId) loan = await MfLoan().findOne({ _id: b.loanId, customerId: b.customerId });
    else {
      const active = await MfLoan().find({ customerId: b.customerId, status: 'active' });
      if (active.length > 1) throw bad('loanId', 'required when the customer has more than one active loan');
      loan = active[0] ?? null;
    }
    if (!loan) conflictCode = 'LOAN_NOT_FOUND';
    else if (!['active', 'paid_off'].includes(loan.status)) conflictCode = 'LOAN_CLOSED';
  }

  const branchId = cust?.branchId ?? actor.branchIds[0] ?? '';
  const flags: string[] = [];
  if (b.geo?.mock) flags.push('mock_location');
  if (!b.geo) flags.push('no_location');
  if (b.geo && cust?.location?.coordinates?.length === 2) {
    const radius = (await settingValue<number>('mf.geofenceRadiusM', branchId)) ?? 300;
    if (distanceM({ lat: b.geo.lat, lng: b.geo.lng }, { lat: cust.location.coordinates[1], lng: cust.location.coordinates[0] }) > radius) flags.push('far_from_pin');
  }
  if (Math.abs(recordedAt.getTime() - deviceTime.getTime()) > 5 * 60_000) flags.push('clock_skew');
  if (now.getTime() - recordedAt.getTime() > 12 * 3600_000) flags.push('late_sync');
  if (b.transactionRef && (await MfCollection().exists({ transactionRef: b.transactionRef, method: b.method, status: { $ne: 'voided' } }))) flags.push('duplicate_txn_ref');
  const warn = (await settingValue<number>('mf.collections.largeAmountWarnPoisha', branchId)) ?? 5_000_000;
  if (b.amountPoisha > warn) flags.push('large_amount');
  const bizDate = businessDate(recordedAt);
  if (loan && (await MfCollection().exists({ loanId: String(loan._id), businessDate: bizDate, counted: true }))) flags.push('same_day_repeat');

  let outstandingAfter = loan?.outstandingPoisha ?? 0;
  if (loan && !conflictCode) {
    if (b.amountPoisha > (loan.outstandingPoisha ?? 0)) flags.push('overpaid');
    const updated = await applyToLoan(String(loan._id), b.amountPoisha);
    outstandingAfter = updated?.outstandingPoisha ?? outstandingAfter;
  }
  let doc: MfDoc;
  try {
    doc = await MfCollection().create({
      clientId: b.clientId, payloadHash: hash, customerId: b.customerId, loanId: loan ? String(loan._id) : (b.loanId ?? null), branchId, samityId: cust?.samityId ?? null, collectorId: actor.id,
      amountPoisha: b.amountPoisha, method: b.method, transactionRef: b.transactionRef, payerName: b.payerName, note: b.note, receiptNo: b.receiptNo, physicalReceiptNo: b.physicalReceiptNo,
      geo: b.geo ? { ...b.geo, at: new Date(b.geo.at) } : undefined, geoUnavailableReason: b.geoUnavailableReason, photoMediaId: b.photoMediaId, visitClientId: b.visitClientId,
      recordedAt, deviceTime, receivedAt: now, businessDate: bizDate, status: conflictCode ? 'conflict' : 'received', counted: !conflictCode, flags, outstandingAfterPoisha: outstandingAfter,
      ...(conflictCode ? { conflictCode } : {}), events: [{ at: now, by: actor.id, kind: conflictCode ? 'conflict' : 'received', note: conflictCode ?? undefined }],
    });
  } catch (e) {
    // the loan was already credited: take it back before telling the phone the receipt number is taken
    if (loan && !conflictCode) await applyToLoan(String(loan._id), -b.amountPoisha);
    if ((e as { code?: number }).code === 11000) throw new AppError('BUSINESS_RULE', { reason: 'RECEIPT_NO_TAKEN' });
    throw e;
  }
  await recordAudit({ actorId: actor.id, action: conflictCode ? 'mf.collection.conflict' : 'mf.collection.recorded', entity: 'collection', entityId: String(doc._id), after: { amountPoisha: b.amountPoisha, loanId: doc.loanId, flags, conflictCode } });
  if (!conflictCode) await onCollectionChanged(doc.loanId);
  if (cust) await refreshCustomer(String(cust._id));
  await fanout(doc);
  if (conflictCode) await raise({ type: 'mf.collection.conflict', severity: 'warning', title: 'Collection conflict: ' + conflictCode, link: '/mf/collections/conflicts', branchId, samityId: cust?.samityId ?? null, dedupeKey: 'conflict:' + String(doc._id) });
  return { collection: doc, replayed: false, ...(conflictCode ? { conflict: { code: conflictCode } } : {}) };
}

async function scopedCollection(actor: MfActor, id: string): Promise<MfDoc> {
  const c = await MfCollection().findById(id);
  if (!c) throw new AppError('NOT_FOUND');
  const own = c.collectorId === actor.id;
  if (!own && ((!hasAllBranches(actor.role) && !actor.branchIds.includes(c.branchId)) || !samityAllows(actor, c.samityId))) throw new AppError('NOT_FOUND');
  return c;
}
export async function getCollection(actor: MfActor, id: string) { return collectionDto(await scopedCollection(actor, id)); }

export async function listCollections(actor: MfActor, q: Record<string, string | undefined>, limit: number) {
  const f: Record<string, unknown> = {};
  if (actor.role === 'mf_field_staff') f.collectorId = actor.id;
  else if (!hasAllBranches(actor.role)) Object.assign(f, { branchId: { $in: actor.branchIds } }, samityLimit(actor));
  if (q.branchId) f.branchId = q.branchId;
  if (q.collectorId && actor.role !== 'mf_field_staff') f.collectorId = q.collectorId;
  for (const k of ['method', 'status', 'customerId', 'loanId'] as const) if (q[k]) f[k] = q[k];
  if (q.flag) f.flags = q.flag;
  if (q.from || q.to) f.businessDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  // q: customer name / member code, or receipt number (case-insensitive, literal text, never a user regex)
  const text = (q.q ?? '').trim().slice(0, 100);
  if (text) {
    const rx = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const custs = await MfCustomer().find({ ...(hasAllBranches(actor.role) ? {} : { branchId: { $in: actor.branchIds } }), ...samityLimit(actor), $or: [{ 'name.bn': rx }, { 'name.en': rx }, { code: rx }, { memberNo: rx }] }, { _id: 1 }).limit(1000).lean();
    f.$or = [{ customerId: { $in: custs.map((c) => String(c._id)) } }, { receiptNo: rx }, { physicalReceiptNo: rx }];
  }
  const rows = await MfCollection().find({ ...f, ...(q.cursor ? { _id: { $lt: q.cursor } } : {}) }).sort({ _id: -1 }).limit(limit + 1).lean();
  const page = rows.slice(0, limit);
  // one batch for the customers and one for the people on the page
  const custRows = await MfCustomer().find({ _id: { $in: [...new Set(page.map((c) => c.customerId as string))] } }, { name: 1, code: 1 }).lean();
  const custById = new Map(custRows.map((c) => [String(c._id), c]));
  const userRows = await MfUser().find({ _id: { $in: [...new Set(page.flatMap((c) => [c.collectorId, c.void?.by, c.resolution?.by]).filter(Boolean))] } }).lean();
  const userById = new Map(userRows.map((u) => [String(u._id), u as { name?: { bn?: string | null; en?: string | null } | null; employeeCode?: string | null }]));
  const all = await MfCollection().find({ ...f, counted: true }, { amountPoisha: 1, method: 1, collectorId: 1 }).lean();
  const byMethod: Record<string, number> = {}, byCollector: Record<string, number> = {};
  for (const r of all) { byMethod[r.method as string] = (byMethod[r.method as string] ?? 0) + (r.amountPoisha as number); byCollector[r.collectorId as string] = (byCollector[r.collectorId as string] ?? 0) + (r.amountPoisha as number); }
  return { items: await Promise.all(page.map(async (c) => ({ ...(await collectionDto(c, userById)), customer: { id: c.customerId as string, name: nm(custById.get(c.customerId as string)?.name), code: custById.get(c.customerId as string)?.code ?? '' } }))), nextCursor: rows.length > limit ? String(page[page.length - 1]!._id) : null, totals: { countedPoisha: all.reduce((s, r) => s + (r.amountPoisha as number), 0), byMethod, byCollector } };
}

export async function listConflicts(actor: MfActor, limit: number, cursor?: string) {
  const f: Record<string, unknown> = { status: 'conflict' };
  if (!hasAllBranches(actor.role)) Object.assign(f, { branchId: { $in: actor.branchIds } }, samityLimit(actor));
  const rows = await MfCollection().find({ ...f, ...(cursor ? { _id: { $lt: cursor } } : {}) }).sort({ _id: -1 }).limit(limit + 1).lean();
  const page = rows.slice(0, limit);
  return { items: await Promise.all(page.map((c) => collectionDto(c))), nextCursor: rows.length > limit ? String(page[page.length - 1]!._id) : null };
}

/** FR-MF-075: reason ≥ 5 chars; the outstanding is restored in the same step; a staff member may withdraw an own cash collection inside the window. */
export async function voidCollection(actor: MfActor, id: string, reason: string, byPermission: boolean) {
  if ((reason ?? '').trim().length < 5) throw bad('reason', 'at least 5 characters');
  const c = await scopedCollection(actor, id);
  if (!byPermission) {
    const minutes = (await settingValue<number>('mf.collections.staffVoidMinutes', c.branchId)) ?? 0;
    if (!(minutes > 0 && c.collectorId === actor.id && c.method === 'cash' && ctx().clock.now().getTime() - c.receivedAt.getTime() <= minutes * 60_000)) throw new AppError('FORBIDDEN', { permission: 'mf.collection.void' });
  }
  if (c.status === 'voided') throw new AppError('BUSINESS_RULE', { reason: 'ALREADY_VOIDED' });
  const now = ctx().clock.now();
  if (c.counted && c.loanId) await applyToLoan(c.loanId, -c.amountPoisha);
  c.status = 'voided'; c.counted = false; c.void = { by: actor.id, at: now, reason: reason.trim() };
  c.events.push({ at: now, by: actor.id, kind: 'voided', note: reason.trim() });
  await c.save();
  await recordAudit({ actorId: actor.id, action: 'mf.collection.voided', entity: 'collection', entityId: id, after: { amountPoisha: c.amountPoisha, loanId: c.loanId }, meta: { reason } });
  await onCollectionChanged(c.loanId);
  await refreshCustomer(c.customerId);
  await fanout(c);
  return collectionDto(c);
}

/** FR-MF-074: apply to another loan of the customer, apply anyway, refund (proof) or void. */
export async function resolveCollection(actor: MfActor, id: string, b: { action: 'apply_to_loan' | 'apply_anyway' | 'refund' | 'void'; loanId?: string; note: string; proofMediaId?: string }) {
  if ((b.note ?? '').trim().length < 5) throw bad('note', 'at least 5 characters');
  const c = await scopedCollection(actor, id);
  if (c.status !== 'conflict') throw new AppError('BUSINESS_RULE', { reason: 'NOT_A_CONFLICT' });
  const now = ctx().clock.now();
  let status = 'resolved_voided';
  if (b.action === 'apply_to_loan' || b.action === 'apply_anyway') {
    const target = b.action === 'apply_to_loan' ? await MfLoan().findOne({ _id: b.loanId, customerId: c.customerId, status: 'active' }) : c.loanId ? await MfLoan().findById(c.loanId) : null;
    if (!target) throw bad('loanId', b.action === 'apply_to_loan' ? 'an active loan of this customer is required' : 'the loan no longer exists');
    const updated = await applyToLoan(String(target._id), c.amountPoisha);
    c.loanId = String(target._id); c.counted = true; c.outstandingAfterPoisha = updated?.outstandingPoisha ?? 0; status = 'resolved_applied';
  } else if (b.action === 'refund') {
    if (!b.proofMediaId) throw bad('proofMediaId', 'a proof photo is required for a refund');
    status = 'resolved_refunded'; c.counted = false;
  } else c.counted = false;
  c.status = status;
  c.resolution = { action: b.action, by: actor.id, at: now, note: b.note.trim(), proofMediaId: b.proofMediaId, loanId: c.loanId };
  c.events.push({ at: now, by: actor.id, kind: status, note: b.note.trim() });
  await c.save();
  await recordAudit({ actorId: actor.id, action: 'mf.collection.resolved', entity: 'collection', entityId: id, after: { action: b.action, status, loanId: c.loanId }, meta: { note: b.note } });
  await onCollectionChanged(c.loanId);
  await refreshCustomer(c.customerId);
  await fanout(c);
  return collectionDto(c);
}

/** FR-MF-071: per-device receipt number blocks, `{PREFIX}-{BRANCH}-{STAFF}-{YYMMDD}` + a 4-digit sequence the phone appends. */
export async function allocateReceiptBlock(actor: MfActor, b: { deviceId: string; businessDate: string; size?: number }) {
  const size = Math.min(500, Math.max(10, b.size ?? 100));
  const branch = actor.branchIds[0] ? await MfBranch().findById(actor.branchIds[0]).lean() : null;
  const user = await MfUser().findById(actor.id).lean();
  const base = (await settingValue<string>('mf.collections.receiptPrefix', null)) ?? 'AA';
  const prefix = `${base}-${branch?.code ?? 'XX'}-${user?.employeeCode ?? 'STAFF'}-${b.businessDate.replace(/-/g, '').slice(2)}`;
  const counter = await MfCounter().findOneAndUpdate({ _id: `receipt:${actor.id}:${b.businessDate}` }, { $inc: { value: size } }, { upsert: true, new: true });
  const toSeq = counter!.value;
  const fromSeq = toSeq - size + 1;
  await MfReceiptBlock().create({ userId: actor.id, deviceId: b.deviceId, businessDate: b.businessDate, prefix, fromSeq, toSeq, createdAt: ctx().clock.now() });
  return { prefix, fromSeq, toSeq };
}

/** FR-MF-079: receipt data (the phone renders and shares it). */
export async function receiptOf(actor: MfActor, id: string) {
  const c = await scopedCollection(actor, id);
  const [cust, loan, branch] = await Promise.all([MfCustomer().findById(c.customerId).lean(), c.loanId ? MfLoan().findById(c.loanId).lean() : null, MfBranch().findById(c.branchId).lean()]);
  return {
    collection: await collectionDto(c),
    org: { nameBn: 'আশার আলো সার্বিক গ্রাম উন্নয়ন সমবায় সমিতি লিঃ' },
    branch: { id: c.branchId, code: branch?.code ?? '', name: nm(branch?.name) },
    customer: { id: c.customerId, name: nm(cust?.name), code: cust?.code ?? '' },
    loan: loan ? { id: String(loan._id), loanNo: loan.loanNo } : null,
  };
}

/** FR-MF-078: recompute every active loan's outstanding from its parts and compare with the stored value. */
export async function integrityCheck(): Promise<{ checked: number; mismatches: { loanId: string; stored: number; computed: number }[] }> {
  const mismatches: { loanId: string; stored: number; computed: number }[] = [];
  let checked = 0;
  for await (const l of MfLoan().find({ status: { $in: ['active', 'paid_off'] } }).cursor()) {
    checked += 1;
    const paid = await MfCollection().aggregate([{ $match: { loanId: String(l._id), counted: true } }, { $group: { _id: null, sum: { $sum: '$amountPoisha' } } }]);
    const computed = outstandingOf({ openingReceivablePoisha: l.openingReceivablePoisha, adjustmentsPoisha: l.adjustmentsPoisha ?? 0, paidPoisha: (paid[0]?.sum as number | undefined) ?? 0 });
    if (computed !== l.outstandingPoisha) mismatches.push({ loanId: String(l._id), stored: l.outstandingPoisha, computed });
  }
  return { checked, mismatches };
}
