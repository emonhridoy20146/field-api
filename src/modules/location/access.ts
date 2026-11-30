/** Shared request checks of the location module (scope, dates, device). */
import { AppError, notFound } from '../../core/errors/index.js';
import { isOid } from '../../core/db/index.js';
import { ctx } from '../../core/context/index.js';
import { businessDate, isIsoDate } from '../../core/time/index.js';
import { canSeeBranch, type AuthUser } from '../../core/security/types.js';
import { getUser, type UserView } from '../users/index.js';

/** The signed-in device (or the tracking token's device) must be the one the data claims to come from. */
export function checkDevice(user: AuthUser, deviceId: string): void {
  if (user.deviceId && deviceId !== user.deviceId) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'deviceId', message: 'does not match the signed-in device' }] });
}

/** A staff member in one of the caller's branches; anyone else is 404 (CLAUDE.md §2.7). */
export async function staffInScope(user: AuthUser, userId: string): Promise<UserView> {
  const u = isOid(userId) ? await getUser(userId) : null;
  if (!u || !u.branchIds.some((b) => canSeeBranch(user, b))) throw notFound('user');
  return u;
}

export function checkDate(date: string): void {
  if (!isIsoDate(date) || date > businessDate(ctx().clock.now())) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'date', message: 'today or earlier (YYYY-MM-DD)' }] });
}
