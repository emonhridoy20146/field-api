import { defineRoutes, perm, requestMeta, requireUser } from '../../core/http/router.js';
import { parse } from '../../core/http/index.js';
import { ctx } from '../../core/context/index.js';
import { businessDate } from '../../core/time/index.js';
import { conditional } from '../../core/http/conditional.js';
import * as s from './service.js';
import * as q from './schemas.js';

const idOf = (req: { params: unknown }) => (req.params as { id: string }).id;

/** 1.59.0 (FR-HR-001..006, ADR-077). Routes that need the ERP answer 403 FEATURE_DISABLED while erp.hrSync is off. */
export const hrRoutes = defineRoutes((r) => {
  // ---- staff (own data) ----
  r.get('/hr/me/attendance', { access: perm('attendance.record') }, async (req) => s.myAttendance(requireUser(req), parse(q.monthQuery, req.query).month));
  r.get('/hr/me/schedule', { access: perm('attendance.record') }, async (req) => s.mySchedule(requireUser(req), parse(q.monthQuery, req.query).month));
  r.get('/hr/me/off-day-plans', { access: perm('attendance.record') }, async (req) => s.myOffDayPlans(requireUser(req), parse(q.monthQuery, req.query).month));
  r.put('/hr/me/off-day-plans/:date', { access: perm('attendance.record') }, async (req) =>
    s.setMyOffDayPlan(requireUser(req), (req.params as { date: string }).date, parse(q.offDayPlanBody, req.body), requestMeta(req)),
  );
  // Own payslip and own target: self-service, every signed-in user (only their own ERP employee is asked).
  r.get('/me/payslips', { access: 'self' }, async (req) => s.myPayslips(requireUser(req), parse(q.monthQuery, req.query).month));
  r.get('/hr/me/performance', { access: 'self' }, async (req) => s.myPerformance(requireUser(req), parse(q.monthQuery, req.query).month));

  // ---- admin (scope-checked, out of scope → 404) ----
  r.get('/hr/users/:id/attendance', { access: perm('attendance.view') }, async (req) => s.userAttendance(requireUser(req), idOf(req), parse(q.monthQuery, req.query).month));
  r.get('/hr/settings', { access: perm('attendance.manage') }, async (req) =>
    s.hrSettings(parse(q.yearQuery, req.query).year ?? Number(businessDate(ctx().clock.now()).slice(0, 4))),
  );
  r.get('/hr/users/:id/rules', { access: perm('attendance.manage') }, async (req) => s.userRules(requireUser(req), idOf(req)));
  r.put('/hr/users/:id/rules', { access: perm('attendance.manage') }, async (req) => s.setUserRules(requireUser(req), idOf(req), parse(q.rulesBody, req.body), requestMeta(req)));
  r.get('/users/:id/payslips', { access: perm('payroll.view') }, async (req) => s.userPayslips(requireUser(req), idOf(req), parse(q.monthQuery, req.query).month));
  r.get('/hr/users/:id/performance', { access: perm('target.view') }, async (req) => s.userPerformance(requireUser(req), idOf(req), parse(q.monthQuery, req.query).month));
  r.put('/hr/users/:id/target', { access: perm('target.manage') }, async (req) => s.setUserTarget(requireUser(req), idOf(req), parse(q.targetBody, req.body), requestMeta(req)));
  // 1.62.0 (FR-HR-012): the whole team in one ERP call; bulk targets in one ERP transaction.
  // 1.99.0 (FR-HR-013): everyone's payslips of a month in one call (one cached ERP read per person).
  r.get('/hr/payroll', { access: perm('payroll.view') }, async (req, reply) => conditional(req, reply, await s.teamPayroll(requireUser(req), parse(q.teamPerformanceQuery, req.query))));
  r.get('/hr/performance', { access: perm('target.view') }, async (req, reply) => conditional(req, reply, await s.teamPerformance(requireUser(req), parse(q.teamPerformanceQuery, req.query))));
  r.put('/hr/targets', { access: perm('target.manage') }, async (req) => s.setTargets(requireUser(req), parse(q.targetsBulkBody, req.body), requestMeta(req)));
  r.get('/hr/data-quality', { access: perm('report.view') }, async (req) => s.dataQuality(requireUser(req), parse(q.branchQuery, req.query)));
});
