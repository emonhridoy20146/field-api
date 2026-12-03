import { z } from 'zod';
import { defineRoutes, hasPermission, perm, requestMeta, requireUser } from '../../core/http/router.js';
import { parse } from '../../core/http/index.js';
import * as s from './service.js';
import { conditional } from '../../core/http/conditional.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const branchId = z.string().max(64).optional();

export const attendanceRoutes = defineRoutes((r) => {
  r.post('/attendance/events', { access: perm('attendance.record') }, async (req, reply) => {
    const res = await s.recordEvent(requireUser(req), parse(s.eventSchema, req.body), { appVersion: requestMeta(req).appVersion });
    reply.code(res.statusCode);
    return res.body;
  });
  r.get('/attendance/events', { access: perm('attendance.view') }, async (req) => s.eventsOfDay(requireUser(req), parse(z.object({ userId: z.string().max(64), date }), req.query)));
  r.post('/attendance/photos/delete', { access: perm('media.delete') }, async (req) => s.deletePhotosOfDay(requireUser(req), parse(s.deletePhotosSchema, req.body), requestMeta(req)));
  r.get('/attendance/me/today', { access: perm('attendance.record') }, async (req) => s.myToday(requireUser(req)));
  r.get('/attendance/me/month', { access: perm('attendance.record') }, async (req) => s.myMonth(requireUser(req), parse(z.object({ month: z.string().max(7) }), req.query).month));
  r.get('/attendance/me/shift', { access: perm('attendance.record') }, async (req) => s.myShift(requireUser(req)));
  // 1.63.0 (NFR-PERF-005): weak ETag / 304.
  r.get('/attendance/days', { access: perm('attendance.view') }, async (req, reply) =>
    conditional(req, reply, await s.days(requireUser(req), parse(z.object({ branchId, userId: z.string().max(64).optional(), from: date, to: date }), req.query))),
  );
  // 1.63.0 (FR-ATT-018): every override change (FOS and ERP) of staff in scope in a date range.
  r.get('/attendance/overrides', { access: perm('attendance.view') }, async (req, reply) => conditional(req, reply, await s.overrideLog(requireUser(req), parse(s.overridesQuery, req.query))));
  r.get('/attendance/summary', { access: perm('attendance.view') }, async (req) => s.summary(requireUser(req), parse(z.object({ branchId, month: z.string().max(7) }), req.query)));
  r.post('/attendance/corrections', { access: perm('attendance.manage') }, async (req, reply) => {
    reply.code(201);
    return s.correct(requireUser(req), parse(s.correctionSchema, req.body), requestMeta(req));
  });
  // FR-ATT-017 (1.60.0): an admin overrides the status of a staff member's day (today or past); `auto` removes it.
  const dayParams = (req: { params: unknown }) => req.params as { userId: string; date: string };
  r.put('/attendance/days/:userId/:date/override', { access: perm('attendance.override') }, async (req) => {
    const p = dayParams(req);
    return s.setOverride(requireUser(req), p.userId, p.date, parse(s.overrideSchema, req.body), requestMeta(req));
  });
  r.get('/attendance/days/:userId/:date/override', { access: perm('attendance.override') }, async (req) => {
    const p = dayParams(req);
    return s.overrideHistory(requireUser(req), p.userId, p.date);
  });

  // Staff see their own requests; holders of attendance.manage see their branches (service scope).
  r.get('/leave-requests', { access: { anyOf: ['leave.request', 'attendance.manage'] } }, async (req) =>
    s.listLeave(requireUser(req), await hasPermission(req, 'attendance.manage'), parse(s.leaveListSchema, req.query)),
  );
  r.post('/leave-requests', { access: perm('leave.request') }, async (req, reply) => {
    reply.code(201);
    return s.requestLeave(requireUser(req), parse(s.leaveSchema, req.body));
  });
  r.post('/leave-requests/:id/cancel', { access: perm('leave.request') }, async (req) => s.cancelLeave(requireUser(req), (req.params as { id: string }).id));
  r.post('/leave-requests/:id/decision', { access: perm('attendance.manage') }, async (req) =>
    s.decideLeave(requireUser(req), (req.params as { id: string }).id, parse(z.object({ decision: z.enum(['approve', 'reject']), reason: z.string().trim().max(500).optional() }), req.body), requestMeta(req)),
  );
});
