import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { AppError } from '../../core/errors/index.js';
import { businessDate } from '../../core/time/index.js';
import { canSeeBranch, type AuthUser } from '../../core/security/types.js';
import { isOid } from '../../core/db/index.js';
import { flagsFor } from '../flags/index.js';
import { erpStatus } from '../erp-gateway/index.js';
import { pendingProposalCount } from '../customers/index.js';
import { promiseDayCounts } from '../promises/index.js';
import { attendanceDashboardCounts, attendancePendingLeaveCount } from '../attendance/index.js';
import { cashDashboard } from '../cash/index.js';
import { inboxOpenCounts } from '../inbox/index.js';
import { requestDashboardStats } from '../requests/index.js';
import { devicePendingApprovalCount } from '../devices/index.js';

export const adminSummaryQuery = z.object({ branchId: z.string().max(64).optional() }).strict();

/**
 * 1.63.0 (FR-DSH-004): the counts behind the admin hub in one cheap call: today's attendance, what waits for approval,
 * open exceptions, cash and promises, and the ERP link. Each part is counted by the module that owns it, in the
 * caller's scope; a part whose module is off is null. Nothing here is an ERP balance. Meant to be polled with ETag.
 */
export async function adminSummary(user: AuthUser, q: z.infer<typeof adminSummaryQuery>) {
  if (q.branchId && (!isOid(q.branchId) || !canSeeBranch(user, q.branchId))) throw new AppError('NOT_FOUND', { entity: 'branch' });
  const branchId = q.branchId;
  const today = businessDate(ctx().clock.now());
  const on = await flagsFor(user);
  const [att, leave, pins, devices, cash, inbox, promises, requests, erp] = await Promise.all([
    on['module.attendance'] ? attendanceDashboardCounts(user, branchId) : null,
    on['module.attendance'] ? attendancePendingLeaveCount(user, branchId) : null,
    on['module.customers'] ? pendingProposalCount(user, branchId) : null,
    on['module.devices'] ? devicePendingApprovalCount(user, branchId) : null,
    on['module.cash'] ? cashDashboard(user, branchId) : null,
    on['module.inbox'] ? inboxOpenCounts(user, branchId) : null,
    on['module.promises'] ? promiseDayCounts(user, branchId, today) : null,
    on['module.requests'] ? requestDashboardStats(user, branchId) : null,
    erpStatus(),
  ]);
  const byType = inbox ?? {};
  return {
    date: today,
    branchId: branchId ?? null,
    attendance: att ? { present: att.present, late: att.late, absent: att.absent, onLeave: att.onLeave, halfDay: att.halfDay, onDutyNow: att.onDutyNow } : null,
    approvals: {
      pins,
      leave,
      devices,
      deposits: cash ? cash.pendingDeposits : null,
      requests: requests ? requests.areaManagerQueue + requests.superAdminQueue : null,
    },
    attention: inbox ? { open: Object.values(byType).reduce((t, n) => t + n, 0), byType } : null,
    cash: cash ? { onHandPoisha: cash.onHandPoisha, overLimitStaff: cash.overLimitStaff } : null,
    promises: promises ? { dueToday: promises.dueToday, keptToday: promises.keptToday, brokenYesterday: promises.brokenYesterday } : null,
    erp: { mode: erp.mode, circuit: erp.circuit, lastSuccessAt: erp.lastSuccessAt, lagSec: erp.lagSec },
  };
}
