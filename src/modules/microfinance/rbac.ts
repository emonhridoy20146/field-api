import { MF_ALL_BRANCH_ROLES, MF_PERMISSIONS, type MfRole } from './catalog.js';
import { MfOverride } from './models.js';

export type PermSource = 'role' | 'branch' | 'user' | 'neverFor';
export interface Effective {
  key: string;
  allowed: boolean;
  source: PermSource;
}
export interface OverrideRow {
  scope: 'branch' | 'user';
  scopeId: string;
  role?: string | null;
  key: string;
  effect: 'allow' | 'deny' | 'inherit';
}

/**
 * Effective MF permissions (FR-MF-024). Order: `neverFor` always denies; a user override beats a branch override
 * (of one of the user's branches, optionally limited to a role) beats the role default.
 */
export function computeEffective(role: MfRole, userId: string, branchIds: string[], overrides: OverrideRow[]): Effective[] {
  return MF_PERMISSIONS.map((p) => {
    if (p.neverFor.includes(role)) return { key: p.key, allowed: false, source: 'neverFor' as const };
    const mine = overrides.filter((o) => o.key === p.key && o.effect !== 'inherit');
    const u = mine.find((o) => o.scope === 'user' && o.scopeId === userId);
    if (u) return { key: p.key, allowed: u.effect === 'allow', source: 'user' as const };
    const bs = mine.filter((o) => o.scope === 'branch' && branchIds.includes(o.scopeId) && (!o.role || o.role === role));
    if (bs.length) return { key: p.key, allowed: bs.some((o) => o.effect === 'allow') && !bs.some((o) => o.effect === 'deny'), source: 'branch' as const };
    return { key: p.key, allowed: p.defaults[role] === true, source: 'role' as const };
  });
}

export const hasAllBranches = (role: MfRole) => MF_ALL_BRANCH_ROLES.includes(role);

export async function effectiveFor(user: { id: string; role: MfRole; branchIds: string[] }): Promise<Effective[]> {
  const rows = (await MfOverride().find({ $or: [{ scope: 'user', scopeId: user.id }, { scope: 'branch', scopeId: { $in: user.branchIds } }] }).lean()) as unknown as OverrideRow[];
  return computeEffective(user.role, user.id, user.branchIds, rows);
}
export const permissionSet = async (user: { id: string; role: MfRole; branchIds: string[] }) => new Set((await effectiveFor(user)).filter((e) => e.allowed).map((e) => e.key));
