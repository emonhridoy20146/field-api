/**
 * Samity (cluster) scope, FR-MF-230. A user with a non-empty `samityIds` works only with members of those samities and the
 * data that follows a member (loans, collections, promises, visits, pin proposals, notes). An empty list means no samity limit
 * (every samity of the user's branches). All-branch roles (super admin, area manager) never carry a samity limit.
 * Kept free of imports so every module can use it without cycles.
 */
export interface SamityActor {
  samityIds?: string[];
}
export const isSamityRestricted = (a: SamityActor): boolean => (a.samityIds?.length ?? 0) > 0;
/** Mongo clause for any collection that carries a denormalised `samityId` (members, loans, collections, promises, visits, pins, notes). */
export const samityLimit = (a: SamityActor): Record<string, unknown> => (isSamityRestricted(a) ? { samityId: { $in: a.samityIds } } : {});
/** True when a record of this samity may be seen: no limit, or the samity is one of the user's. A record without a samity is hidden from a limited user. */
export const samityAllows = (a: SamityActor, samityId?: string | null): boolean => !isSamityRestricted(a) || (!!samityId && a.samityIds!.includes(samityId));
