import { createHash } from 'node:crypto';
import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { withIdempotency, payloadHash, type IdempotencyModel } from '../../core/idempotency/index.js';
import { recordAudit } from './audit.js';
import type { MfActor } from './auth.js';
import { normalizeDigits, normalizeMobile, normalizeNid, nidHash, nidLast4 } from './domain/nid.js';
import type { PayState } from './domain/loan.js';
import type { MfDoc } from './db.js';
import { MfAdjustmentRow, MfAuditRow, MfBranch, MfCounter, MfCustomer, MfCustomerHistory, MfIdempotency, MfLoan, MfUser } from './models.js';
import { hasAllBranches } from './rbac.js';
import { settingValue } from './settings.js';
import { insertLoan, validateLoanInput, type LoanCreate } from './loans.js';
import { iso as isoOf, loanDto, today } from './loan-view.js';
import { refreshCustomer } from './customer-cache.js';
import { fanoutDelete } from './feed.js';
import { assertMemberSamity, branchHasActiveSamity, propagateCustomerSamity, samityRefs, type samityRef } from './samities.js';
import { isSamityRestricted, samityLimit } from './samity-scope.js';
export { refreshCustomer };

const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nm = (n?: { bn?: string | null; en?: string | null } | null) => ({ bn: n?.bn ?? '', ...(n?.en ? { en: n.en } : {}) });
const iso = isoOf;

/** Server-side pepper for NID hashes: derived from the deployment's own JWT key id and MF database name, never committed. */
const pepper = () => createHash('sha256').update(`mf-nid|${ctx().config.MF_DB_NAME}|${ctx().config.JWT_KEY_ID}|${ctx().config.JWT_PRIVATE_KEY ?? 'dev'}`).digest('hex');

// ---------- scope
export async function scopeFilter(actor: MfActor): Promise<Record<string, unknown>> {
  if (hasAllBranches(actor.role)) return {};
  const f: Record<string, unknown> = { branchId: { $in: actor.branchIds }, ...samityLimit(actor) };
  if (actor.role === 'mf_field_staff' && (await settingValue<string>('mf.customers.staffVisibility', actor.branchIds[0] ?? null)) === 'assigned') f.assigneeId = actor.id;
  return f;
}
async function scopedCustomer(actor: MfActor, id: string): Promise<MfDoc> {
  const c = await MfCustomer().findOne({ _id: id, ...(await scopeFilter(actor)) });
  if (!c) throw new AppError('NOT_FOUND');
  return c;
}

// ---------- DTOs
async function listItem(c: MfDoc, samities?: Map<string, ReturnType<typeof samityRef>>) {
  const branch = await MfBranch().findById(c.branchId).lean();
  const samity = c.samityId ? (samities ?? (await samityRefs([c.samityId]))).get(c.samityId) ?? null : null;
  return {
    id: String(c._id), code: c.code, samityId: c.samityId ?? null, samity, ...(c.memberNo ? { memberNo: c.memberNo } : {}), branch: { id: c.branchId, code: branch?.code ?? '', name: nm(branch?.name) },
    name: nm(c.name), fatherName: c.fatherName ?? '', phone: c.phone, nidLast4: c.nidLast4 ?? null,
    location: c.locationStatus === 'ok' && c.location?.coordinates?.length === 2 ? { status: 'ok', point: { lat: c.location.coordinates[1], lng: c.location.coordinates[0] } } : { status: 'missing' },
    status: c.status, payState: c.payState as PayState,
    totals: { activeLoans: c.totals?.activeLoans ?? 0, outstandingPoisha: c.totals?.outstandingPoisha ?? 0, arrearsPoisha: c.totals?.arrearsPoisha ?? 0, daysOverdue: c.totals?.daysOverdue ?? 0, maturedUnpaid: !!c.totals?.maturedUnpaid, nextDueDate: c.totals?.nextDueDate ?? null, dueTodayPoisha: c.totals?.dueTodayPoisha ?? 0 },
    promiseCycle: { state: c.promiseCycle?.state ?? 'none', ...(c.promiseCycle?.promiseId ? { promiseId: c.promiseCycle.promiseId, promisedDate: c.promiseCycle.promisedDate, promisedAmountPoisha: c.promiseCycle.promisedAmountPoisha } : {}) },
    activity: { visitedToday: false, paidThisMonthPoisha: 0 },
    ...(c.assigneeId ? { assignee: await userRef(c.assigneeId) } : {}), updatedAt: iso(c.updatedAt),
  };
}
async function userRef(id: string) {
  const u = await MfUser().findById(id).lean();
  return u ? { id, name: nm(u.name), employeeCode: u.employeeCode ?? '' } : undefined;
}

export async function customerDetail(actor: MfActor, c: MfDoc, canNid: boolean, audit = true) {
  const base = await listItem(c);
  const loans = await MfLoan().find({ customerId: String(c._id) }).sort({ takenOn: -1 }).lean();
  let nid: string | null = null;
  if (canNid && c.nid) {
    nid = c.nid;
    if (audit) await auditNidView(actor, String(c._id));
  }
  return {
    ...base, motherName: c.motherName ?? '', address: { line: c.address?.line ?? '', ...(c.address?.village ? { village: c.address.village } : {}), ...(c.address?.union ? { union: c.address.union } : {}), ...(c.address?.upazila ? { upazila: c.address.upazila } : {}), ...(c.address?.district ? { district: c.address.district } : {}) },
    nid, phones: [{ number: c.phone, label: 'self', of: 'customer' }, ...(c.phones ?? []).map((p: MfDoc) => ({ number: p.number, label: p.label, of: p.of, addedAt: iso(p.addedAt) }))],
    guarantor: { name: c.guarantor?.name ?? '', phone: c.guarantor?.phone ?? '', address: c.guarantor?.address ?? '', ...(c.guarantor?.relation ? { relation: c.guarantor.relation } : {}) },
    ...(c.note ? { note: c.note } : {}), ...(c.closedReason ? { closedReason: c.closedReason } : {}), loans: await Promise.all(loans.map((l) => loanDto(l))),
    version: c.version ?? 1, createdAt: iso(c.createdAt), createdBy: (await userRef(c.createdBy)) ?? { id: c.createdBy ?? '', name: { bn: '' }, employeeCode: '' },
  };
}

/** Viewing the full NID is audited once per user, customer and Dhaka day (FR-MF-048). */
async function auditNidView(actor: MfActor, customerId: string) {
  const day = today();
  const seen = await MfAuditRow().exists({ action: 'mf.customer.nid_viewed', actorId: actor.id, entityId: customerId, 'meta.date': day });
  if (!seen) await recordAudit({ actorId: actor.id, action: 'mf.customer.nid_viewed', entity: 'customer', entityId: customerId, meta: { date: day } });
}

// ---------- create
export interface CustomerCreate {
  branchId: string;
  samityId?: string | null;
  name: { bn: string; en?: string };
  fatherName?: string;
  motherName?: string;
  phone: string;
  address?: { line?: string; village?: string; union?: string; upazila?: string; district?: string };
  nid?: string;
  guarantor?: { name?: string; phone?: string; address?: string; relation?: string };
  memberNo?: string;
  note?: string;
  assigneeId?: string;
  loan: Omit<LoanCreate, 'customerId'>;
}

export async function checkDuplicates(actor: MfActor, b: { nid?: string; phone?: string; guarantorPhone?: string }, excludeId?: string) {
  let nidTaken = false;
  if (b.nid) {
    const n = normalizeNid(b.nid);
    if (n) nidTaken = !!(await MfCustomer().exists({ nidHash: nidHash(n, pepper()), ...(excludeId ? { _id: { $ne: excludeId } } : {}) }));
  }
  const phones = [b.phone, b.guarantorPhone].map((p) => (p ? normalizeMobile(p) : null)).filter((p): p is string => !!p);
  const matches = phones.length ? await MfCustomer().find({ $or: [{ phone: { $in: phones } }, { 'phones.number': { $in: phones } }], ...(excludeId ? { _id: { $ne: excludeId } } : {}), ...(await scopeFilter(actor)) }).limit(10).lean() : [];
  return { nidTaken, phoneMatches: await Promise.all(matches.map((m) => listItem(m))) };
}

export async function createCustomer(actor: MfActor, b: CustomerCreate, key: string) {
  const res = await withIdempotency(`mf.customer.create:${actor.id}`, key, payloadHash(b as unknown as Record<string, unknown>), async () => {
    if (!hasAllBranches(actor.role) && !actor.branchIds.includes(b.branchId)) throw new AppError('FORBIDDEN', { reason: 'BRANCH_OUT_OF_SCOPE' });
    const branch = await MfBranch().findById(b.branchId).lean();
    if (!branch || !branch.active) throw bad('branchId', 'unknown or inactive branch');
    // samity (FR-MF-230): of this branch, active, inside the actor's samity limit; required by setting (when the branch has one) and always for a samity-limited actor, who could not see a member without one
    let samity: MfDoc | null = null;
    if (b.samityId) samity = await assertMemberSamity(actor, b.samityId, b.branchId);
    else if (isSamityRestricted(actor)) throw bad('samityId', 'required for a user limited to some samities');
    else if ((await settingValue<boolean>('mf.customers.samityRequired', null)) === true && (await branchHasActiveSamity(b.branchId))) throw bad('samityId', 'required');
    const phone = normalizeMobile(b.phone);
    if (!phone) throw bad('phone', 'invalid BD mobile number');
    const gPhone = b.guarantor?.phone ? normalizeMobile(b.guarantor.phone) : '';
    if (b.guarantor?.phone && !gPhone) throw bad('guarantor.phone', 'invalid BD mobile number');
    if (gPhone && phone === gPhone) throw bad('guarantor.phone', 'must differ from the customer mobile');
    const required = (await settingValue<boolean>('mf.customers.nidRequired', null)) === true;
    const nid = b.nid ? normalizeNid(b.nid) : null;
    if (b.nid && !nid) throw bad('nid', 'must be 10, 13 or 17 digits');
    if (required && !nid) throw bad('nid', 'required');
    validateLoanInput(b.loan, today());
    const hash = nid ? nidHash(nid, pepper()) : null;
    if (hash) {
      const dup = await MfCustomer().findOne({ nidHash: hash }).lean();
      if (dup) {
        const inScope = hasAllBranches(actor.role) || actor.branchIds.includes(dup.branchId as string);
        throw new AppError('NID_DUPLICATE', inScope ? { existing: { id: String(dup._id), code: dup.code, branchId: dup.branchId } } : { existing: 'ANOTHER_BRANCH' });
      }
    }
    const warnings = (await checkDuplicates(actor, { phone: b.phone })).phoneMatches;
    const seq = await MfCounter().findOneAndUpdate({ _id: `cust:${b.branchId}` }, { $inc: { value: 1 } }, { upsert: true, new: true });
    const now = ctx().clock.now();
    const c = await MfCustomer().create({
      branchId: b.branchId, samityId: samity ? String(samity._id) : null, code: `${branch.code}-${String(seq!.value).padStart(6, '0')}`, memberNo: b.memberNo, name: b.name, fatherName: b.fatherName ?? '', motherName: b.motherName ?? '', phone, phones: [],
      address: { ...b.address, line: b.address?.line ?? '' }, ...(nid ? { nid, nidLast4: nidLast4(nid), nidHash: hash } : {}), guarantor: { name: b.guarantor?.name ?? '', phone: gPhone || '', address: b.guarantor?.address ?? '', ...(b.guarantor?.relation ? { relation: b.guarantor.relation } : {}) }, locationStatus: 'missing', assigneeId: b.assigneeId ?? null,
      status: 'active', note: b.note, createdBy: actor.id, createdAt: now, updatedAt: now, version: 1,
    });
    try {
      await insertLoan(actor, c.toObject(), b.loan);
    } catch (e) {
      await MfCustomer().deleteOne({ _id: c._id });
      throw e;
    }
    await refreshCustomer(String(c._id));
    await recordAudit({ actorId: actor.id, action: 'mf.customer.created', entity: 'customer', entityId: String(c._id), after: { code: c.code, branchId: b.branchId, ...(samity ? { samity: { code: samity.code, name: nm(samity.name) } } : {}) } });
    const body = await customerDetail(actor, (await MfCustomer().findById(c._id))!.toObject(), false);
    return { statusCode: 201, body: { ...body, warnings: warnings.length ? [{ code: 'PHONE_IN_USE', customers: warnings }] : [] }, entityId: String(c._id) };
  }, MfIdempotency() as unknown as typeof IdempotencyModel);
  return res;
}

// ---------- read
export async function getCustomer(actor: MfActor, id: string, canNid: boolean) {
  return customerDetail(actor, (await scopedCustomer(actor, id)).toObject(), canNid);
}

const SORTS: Record<string, Record<string, 1 | -1>> = {
  '-daysOverdue': { 'totals.daysOverdue': -1, _id: 1 }, name: { 'name.bn': 1, _id: 1 }, '-outstandingPoisha': { 'totals.outstandingPoisha': -1, _id: 1 }, maturityDate: { 'totals.nextDueDate': 1, _id: 1 },
};
const yes = (v?: string) => v === 'true' || v === '1' || v === 'yes';

export async function listCustomers(actor: MfActor, q: Record<string, string | undefined>, limit: number) {
  const f: Record<string, unknown> = { ...(await scopeFilter(actor)) };
  if (q.branchId) {
    if (!hasAllBranches(actor.role) && !actor.branchIds.includes(q.branchId)) return { items: [], nextCursor: null, total: 0 };
    f.branchId = q.branchId;
  }
  if (q.status) f.status = q.status;
  if (q.payState) f.payState = { $in: q.payState.split(',').map((s) => s.trim()) };
  if (yes(q.dueToday)) f['totals.dueTodayPoisha'] = { $gt: 0 };
  if (yes(q.overdue)) f['totals.daysOverdue'] = { $gt: 0 };
  if (yes(q.maturedUnpaid)) f['totals.maturedUnpaid'] = true;
  if (yes(q.noLocation)) f.locationStatus = { $ne: 'ok' };
  if (q.assigneeId) f.assigneeId = q.assigneeId;
  if (q.samityId) {
    // several samities, comma separated; `none` = members without a samity. A samity-limited user keeps only their own.
    const want = q.samityId.split(',').map((s) => s.trim()).filter(Boolean);
    const ids = isSamityRestricted(actor) ? want.filter((s) => actor.samityIds!.includes(s)) : want.filter((s) => s !== 'none');
    f.samityId = { $in: [...ids, ...(want.includes('none') && !isSamityRestricted(actor) ? [null] : [])] };
  }
  if (q.q) {
    const latin = q.q.replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d))).toLowerCase().trim();
    // a number written with spaces or dashes ("০১৭০০ ০০০০১১") is one term; words are matched one by one
    const terms = /^[\d\s+-]+$/.test(latin) ? [normalizeDigits(latin).replace(/^\+?88/, '')] : latin.split(/\s+/).filter(Boolean);
    f.$and = terms.map((t) => ({ searchText: { $regex: esc(t) } }));
  }
  const offsetMode = q.offset !== undefined || !!q.sort || yes(q.includeTotal);
  const sort = SORTS[q.sort ?? ''] ?? { _id: 1 as const };
  const C = MfCustomer();
  let skip = 0;
  if (offsetMode) skip = Number(q.offset ?? q.cursor ?? 0) || 0;
  else if (q.cursor) f._id = { $gt: q.cursor };
  const rows = await C.find(f).sort(sort).skip(skip).limit(limit + 1).lean();
  const page = rows.slice(0, limit);
  const samities = await samityRefs(page.map((c) => c.samityId as string | null));
  const more = rows.length > limit;
  const out: Record<string, unknown> = { items: await Promise.all(page.map(async (c) => listItem(c, samities))), nextCursor: more ? (offsetMode ? String(skip + limit) : String(page[page.length - 1]!._id)) : null };
  if (yes(q.includeTotal)) {
    const agg = await C.aggregate([{ $match: f }, { $group: { _id: null, customers: { $sum: 1 }, outstandingPoisha: { $sum: '$totals.outstandingPoisha' }, arrearsPoisha: { $sum: '$totals.arrearsPoisha' } } }]);
    const a = agg[0] ?? { customers: 0, outstandingPoisha: 0, arrearsPoisha: 0 };
    out.total = a.customers;
    out.totals = { customers: a.customers, outstandingPoisha: a.outstandingPoisha, arrearsPoisha: a.arrearsPoisha };
  }
  return out;
}

export async function customerMap(actor: MfActor, q: Record<string, string | undefined>) {
  const f: Record<string, unknown> = { ...(await scopeFilter(actor)), locationStatus: 'ok' };
  if (q.branchId) f.branchId = q.branchId;
  if (q.payState) f.payState = { $in: q.payState.split(',') };
  if (q.bbox) {
    const [w, s, e, n] = q.bbox.split(',').map(Number);
    if ([w, s, e, n].every((x) => Number.isFinite(x))) f.location = { $geoWithin: { $box: [[w, s], [e, n]] } };
  }
  const rows = await MfCustomer().find(f).limit(2000).lean();
  return { pins: rows.map((c) => ({ id: String(c._id), point: { lat: c.location.coordinates[1], lng: c.location.coordinates[0] }, payState: c.payState, name: c.name?.bn ?? '', outstandingPoisha: c.totals?.outstandingPoisha ?? 0 })) };
}

// ---------- edit, close, transfer, assignee, phones, pin
const EDITABLE = ['name', 'fatherName', 'motherName', 'phone', 'address', 'guarantor', 'memberNo', 'note'] as const;
const NEEDS_REASON = new Set(['name', 'fatherName', 'nid']);

export async function patchCustomer(actor: MfActor, id: string, b: Record<string, any>, ifMatch: number | null) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const c = await scopedCustomer(actor, id);
  if (ifMatch !== null && ifMatch !== c.version) throw new AppError('PRECONDITION_FAILED');
  if (c.status === 'closed') throw new AppError('INVALID_STATE', { reason: 'CUSTOMER_CLOSED' });
  const changes: { field: string; before: unknown; after: unknown }[] = [];
  const set = (field: string, after: unknown) => {
    const before = c[field];
    if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) {
      changes.push({ field, before: field === 'nid' ? '[hidden]' : before, after: field === 'nid' ? '[hidden]' : after });
      c[field] = after;
    }
  };
  for (const k of EDITABLE) {
    if (b[k] === undefined) continue;
    if (k === 'phone') {
      const p = normalizeMobile(b.phone);
      if (!p) throw bad('phone', 'invalid BD mobile number');
      set('phone', p);
    } else if (k === 'guarantor') {
      const gIn = (b.guarantor ?? {}) as { name?: string; phone?: string; address?: string; relation?: string };
      const g = gIn.phone ? normalizeMobile(gIn.phone) : '';
      if (gIn.phone && !g) throw bad('guarantor.phone', 'invalid BD mobile number');
      set('guarantor', { name: gIn.name ?? '', phone: g || '', address: gIn.address ?? '', ...(gIn.relation ? { relation: gIn.relation } : {}) });
    } else if (k === 'address') {
      set('address', { ...(b.address ?? {}), line: b.address?.line ?? '' });
    } else set(k, b[k]);
  }
  let samityMove: { before: string | null; after: string | null } | null = null;
  if (b.samityId !== undefined && (c.samityId ?? null) !== (b.samityId ?? null)) {
    if (b.samityId) await assertMemberSamity(actor, b.samityId, c.branchId);
    else if (isSamityRestricted(actor)) throw bad('samityId', 'a user limited to some samities cannot take a member out of all samities');
    else if ((await settingValue<boolean>('mf.customers.samityRequired', null)) === true && (await branchHasActiveSamity(c.branchId))) throw bad('samityId', 'required');
    samityMove = { before: c.samityId ?? null, after: b.samityId ?? null };
    changes.push({ field: 'samityId', before: samityMove.before, after: samityMove.after });
    c.samityId = samityMove.after;
  }
  if (b.nid !== undefined) {
    const n = normalizeNid(b.nid);
    if (!n) throw bad('nid', 'must be 10, 13 or 17 digits');
    const h = nidHash(n, pepper());
    if (await MfCustomer().exists({ nidHash: h, _id: { $ne: id } })) throw new AppError('NID_DUPLICATE');
    if (c.nidHash !== h) {
      changes.push({ field: 'nid', before: '[hidden]', after: '[hidden]' });
      Object.assign(c, { nid: n, nidLast4: nidLast4(n), nidHash: h });
    }
  }
  if (c.guarantor?.phone && c.guarantor.phone === c.phone) throw bad('guarantor.phone', 'must differ from the customer mobile');
  if (!changes.length) return customerDetail(actor, c.toObject(), false);
  if (changes.some((x) => NEEDS_REASON.has(x.field)) && (!b.reason || String(b.reason).trim().length < 5)) throw bad('reason', 'required for name, father name and NID changes');
  const now = ctx().clock.now();
  await MfCustomerHistory().insertMany(changes.map((x) => ({ customerId: id, ...x, reason: b.reason ?? null, by: actor.id, at: now })));
  c.version = (c.version ?? 1) + 1;
  await c.save();
  let samityAudit: { before?: unknown; after?: unknown } = {};
  if (samityMove) {
    await propagateCustomerSamity(id, c.branchId, samityMove.after);
    const refs = await samityRefs([samityMove.before, samityMove.after]);
    const show = (sid: string | null) => (sid ? { samity: refs.get(sid) ? { code: refs.get(sid)!.code, name: refs.get(sid)!.name } : { id: sid } } : { samity: null });
    samityAudit = { before: show(samityMove.before), after: show(samityMove.after) };
  }
  await refreshCustomer(id);
  await recordAudit({ actorId: actor.id, action: 'mf.customer.updated', entity: 'customer', entityId: id, ...samityAudit, meta: { fields: changes.map((x) => x.field), reason: b.reason ?? null } });
  return customerDetail(actor, (await MfCustomer().findById(id))!.toObject(), false);
}

export async function closeCustomer(actor: MfActor, id: string, b: { reason: string; code: string }) {
  const c = await scopedCustomer(actor, id);
  const loans = await MfLoan().find({ customerId: id, status: { $in: ['active', 'paid_off'] } });
  if (b.code === 'entered_by_mistake') {
    if (loans.some((l) => (l.paidPoisha ?? 0) > 0)) throw new AppError('BUSINESS_RULE', { reason: 'HAS_COLLECTIONS' });
    for (const l of loans) {
      Object.assign(l, { status: 'cancelled', statusReason: b.reason, statusBy: actor.id, statusAt: ctx().clock.now() });
      await l.save();
    }
  } else if (loans.some((l) => l.status === 'active')) throw new AppError('BUSINESS_RULE', { reason: 'ACTIVE_LOANS' });
  c.status = 'closed';
  c.closedReason = b.code;
  c.version = (c.version ?? 1) + 1;
  await c.save();
  await refreshCustomer(id);
  await recordAudit({ actorId: actor.id, action: 'mf.customer.closed', entity: 'customer', entityId: id, after: { code: b.code }, meta: { reason: b.reason } });
  return customerDetail(actor, (await MfCustomer().findById(id))!.toObject(), false);
}
export async function reopenCustomer(actor: MfActor, id: string, reason: string) {
  const c = await scopedCustomer(actor, id);
  if (c.status !== 'closed') throw new AppError('INVALID_STATE', { reason: 'NOT_CLOSED' });
  c.status = 'inactive';
  c.closedReason = undefined;
  c.version = (c.version ?? 1) + 1;
  await c.save();
  await refreshCustomer(id);
  await recordAudit({ actorId: actor.id, action: 'mf.customer.reopened', entity: 'customer', entityId: id, meta: { reason } });
  return customerDetail(actor, (await MfCustomer().findById(id))!.toObject(), false);
}

export async function transferCustomer(actor: MfActor, id: string, b: { toBranchId: string; reason: string }) {
  const c = await scopedCustomer(actor, id);
  if (!hasAllBranches(actor.role) && !actor.branchIds.includes(b.toBranchId)) throw new AppError('FORBIDDEN', { reason: 'BRANCH_OUT_OF_SCOPE' });
  const to = await MfBranch().findById(b.toBranchId).lean();
  if (!to || !to.active) throw bad('toBranchId', 'unknown or inactive branch');
  if (c.branchId === b.toBranchId) throw bad('toBranchId', 'already in this branch');
  const from = c.branchId;
  c.branchId = b.toBranchId;
  c.assigneeId = null;
  const oldSamity = c.samityId ?? null;
  c.samityId = null; // a samity belongs to one branch
  c.version = (c.version ?? 1) + 1;
  await c.save();
  await MfLoan().updateMany({ customerId: id }, { $set: { branchId: b.toBranchId } });
  if (oldSamity) await propagateCustomerSamity(id, b.toBranchId, null);
  await fanoutDelete('customer', id, from);
  for (const l of await MfLoan().find({ customerId: id }, { _id: 1 }).lean()) await fanoutDelete('loan', String(l._id), from);
  await MfCustomerHistory().create({ customerId: id, field: 'branchId', before: from, after: b.toBranchId, reason: b.reason, by: actor.id, at: ctx().clock.now() });
  if (oldSamity) await MfCustomerHistory().create({ customerId: id, field: 'samityId', before: oldSamity, after: null, reason: b.reason, by: actor.id, at: ctx().clock.now() });
  await recordAudit({ actorId: actor.id, action: 'mf.customer.transferred', entity: 'customer', entityId: id, before: { branchId: from }, after: { branchId: b.toBranchId }, meta: { reason: b.reason } });
  return customerDetail(actor, (await MfCustomer().findById(id))!.toObject(), false);
}

export async function setAssignee(actor: MfActor, ids: string[], assigneeId: string | null) {
  if (assigneeId) {
    const u = await MfUser().findOne({ _id: assigneeId, active: true }).lean();
    if (!u) throw bad('assigneeId', 'unknown or inactive user');
    if (u.role !== 'mf_field_staff') throw bad('assigneeId', 'must be a field staff');
  }
  const found = await MfCustomer().find({ _id: { $in: ids }, ...(await scopeFilter(actor)) });
  if (found.length !== new Set(ids).size) throw new AppError('NOT_FOUND');
  for (const c of found) {
    if (assigneeId && !(await MfUser().exists({ _id: assigneeId, branchIds: c.branchId }))) throw bad('assigneeId', 'does not work in the customer branch');
    await MfCustomerHistory().create({ customerId: String(c._id), field: 'assigneeId', before: c.assigneeId, after: assigneeId, by: actor.id, at: ctx().clock.now() });
    c.assigneeId = assigneeId;
    c.version = (c.version ?? 1) + 1;
    await c.save();
  }
  await recordAudit({ actorId: actor.id, action: 'mf.customer.assigned', entity: 'customer', entityId: ids.length === 1 ? ids[0]! : null, after: { assigneeId, count: ids.length } });
}

export async function addPhones(actor: MfActor, id: string, numbers: { number: string; label: string; of: string }[]) {
  const c = await scopedCustomer(actor, id);
  const have = new Set([c.phone, c.guarantor?.phone, ...(c.phones ?? []).map((p: MfDoc) => p.number)]);
  for (const n of numbers) {
    const p = normalizeMobile(n.number);
    if (!p) throw bad('numbers', `invalid number ${n.number.slice(0, 3)}…`);
    if (have.has(p)) continue;
    if ((c.phones ?? []).filter((x: MfDoc) => x.of === n.of).length >= 5) throw bad('numbers', 'at most 5 extra numbers');
    c.phones.push({ number: p, label: n.label, of: n.of, addedBy: actor.id, addedAt: ctx().clock.now() });
    have.add(p);
  }
  await c.save();
  await refreshCustomer(id);
  await recordAudit({ actorId: actor.id, action: 'mf.customer.phones_added', entity: 'customer', entityId: id });
  return { phones: (await getCustomer(actor, id, false)).phones };
}
export async function removePhone(actor: MfActor, id: string, number: string) {
  const c = await scopedCustomer(actor, id);
  const p = normalizeMobile(number);
  const before = c.phones.length;
  c.phones = c.phones.filter((x: MfDoc) => x.number !== p);
  if (c.phones.length === before) throw new AppError('NOT_FOUND');
  await c.save();
  await refreshCustomer(id);
  await recordAudit({ actorId: actor.id, action: 'mf.customer.phone_removed', entity: 'customer', entityId: id });
  return { phones: (await getCustomer(actor, id, false)).phones };
}

export async function setLocation(actor: MfActor, id: string, p: { lat: number; lng: number } | null, reason?: string) {
  const c = await scopedCustomer(actor, id);
  const before = c.locationStatus === 'ok' ? { lat: c.location.coordinates[1], lng: c.location.coordinates[0] } : null;
  if (p) Object.assign(c, { location: { type: 'Point', coordinates: [p.lng, p.lat] }, locationStatus: 'ok', locationSource: 'direct', locationSetAt: ctx().clock.now() });
  else Object.assign(c, { location: undefined, locationStatus: 'missing', locationSource: undefined, locationSetAt: undefined });
  await c.save();
  await MfCustomerHistory().create({ customerId: id, field: 'location', before, after: p, reason: reason ?? null, by: actor.id, at: ctx().clock.now() });
  await recordAudit({ actorId: actor.id, action: p ? 'mf.customer.pin_set' : 'mf.customer.pin_deleted', entity: 'customer', entityId: id, before, after: p, meta: { reason: reason ?? null } });
  await refreshCustomer(id); // the phones learn of the new pin on their feed
  return { location: p };
}

// ---------- timeline and history
export async function customerHistory(actor: MfActor, id: string) {
  await scopedCustomer(actor, id);
  const rows = await MfCustomerHistory().find({ customerId: id }).sort({ at: -1 }).limit(200).lean();
  return { items: rows.map((r) => ({ id: String(r._id), at: iso(r.at), actor: { id: r.by }, action: `field.${r.field}`, entity: 'customer', entityId: id, before: r.before ?? undefined, after: r.after ?? undefined })) };
}
export async function customerTimeline(actor: MfActor, id: string) {
  await scopedCustomer(actor, id);
  const [hist, loans, adj] = await Promise.all([MfCustomerHistory().find({ customerId: id }).lean(), MfLoan().find({ customerId: id }).lean(), MfAdjustmentRow().find({ customerId: id }).lean()]);
  const items = [
    ...hist.map((h) => ({ kind: 'edit' as const, at: iso(h.at) as string, summary: `field.${h.field}`, ref: String(h._id) })),
    ...loans.map((l) => ({ kind: 'loan_event' as const, at: iso(l.createdAt) as string, summary: `loan.created ${l.loanNo}`, ref: String(l._id) })),
    ...adj.map((a) => ({ kind: 'adjustment' as const, at: iso(a.at) as string, summary: `adjustment ${a.amountPoisha}`, ref: String(a._id) })),
  ].sort((a, b) => (a.at < b.at ? 1 : -1));
  return { items, nextCursor: null };
}
