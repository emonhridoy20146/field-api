import { AppError } from '../../core/errors/index.js';
import { listUsers } from './admin.js';
import type { MfActor } from './auth.js';
import { collectionDto } from './collections.js';
import { listCustomers } from './customers.js';
import { MfCollection } from './models.js';
import { hasAllBranches, permissionSet } from './rbac.js';
import { samityLimit } from './samity-scope.js';

/**
 * FR-MF-207: one box for customers, staff and receipts, each part only when the caller holds that part's view key
 * and always inside the caller's branches. Fewer than 2 characters is a validation error (no full scans).
 */
export async function search(actor: MfActor, q: { q?: string }) {
  const text = (q.q ?? '').trim();
  if (text.length < 2) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'q', message: 'at least 2 characters' }] });
  const perms = await permissionSet(actor);
  const customers = perms.has('mf.customer.view') ? (await listCustomers(actor, { q: text }, 10)).items : [];
  const staff = perms.has('mf.user.view') ? (await listUsers(actor, { q: text, limit: 10 })).items : [];
  const receipts = perms.has('mf.collection.view')
    ? await Promise.all((await MfCollection().find({ ...(hasAllBranches(actor.role) ? {} : { branchId: { $in: actor.branchIds }, ...samityLimit(actor) }), $or: [{ receiptNo: text }, { physicalReceiptNo: text }] }).limit(10).lean()).map((c) => collectionDto(c)))
    : [];
  return { customers, staff, receipts };
}
