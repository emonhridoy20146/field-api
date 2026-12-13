import { z } from 'zod';
import { defineRoutes, perm, requestMeta, requireUser } from '../../core/http/router.js';
import { requestOrigin } from '../../core/http/origin.js';
import { parse } from '../../core/http/index.js';
import * as s from './service.js';
import * as t from './trends.js';
import * as x from './exports.js';
import * as i from './insights.js';
import * as a from './activity.js';
import * as m from './admin-summary.js';
import { conditional } from '../../core/http/conditional.js';
import { moneyDayQuery, moneyDayReport } from './money-day.js';
import { stuckItems, stuckQuery } from './stuck-items.js';

export const reportRoutes = defineRoutes((r) => {
  // 1.63.0 (NFR-PERF-005): the admin screens re-ask often; an unchanged answer is a 304 with no body.
  r.get('/dashboard/overview', { access: perm('report.view') }, async (req, reply) =>
    conditional(req, reply, await s.overview(requireUser(req), parse(z.object({ branchId: z.string().max(64).optional(), date: z.string().max(10).optional(), from: z.string().max(10).optional(), to: z.string().max(10).optional() }), req.query))),
  );
  r.get('/admin/summary', { access: perm('report.view') }, async (req, reply) => conditional(req, reply, await m.adminSummary(requireUser(req), parse(m.adminSummaryQuery, req.query))));
  r.get('/reports/staff-performance', { access: perm('report.view') }, async (req, reply) => conditional(req, reply, await t.staffPerformance(requireUser(req), parse(t.performanceQuery, req.query))));
  r.get('/reports/branch-trends', { access: perm('report.view') }, async (req, reply) => conditional(req, reply, await t.branchTrends(requireUser(req), parse(t.trendsQuery, req.query))));
  r.get('/reports/reconciliation', { access: perm('report.view') }, async (req, reply) => conditional(req, reply, await t.reconciliation(requireUser(req), parse(t.reconciliationQuery, req.query))));
  // D3 (1.90.0, FR-REP-013): where the day's money is now, per branch and collector
  r.get('/reports/money-day', { access: perm('report.view') }, async (req, reply) => conditional(req, reply, await moneyDayReport(requireUser(req), parse(moneyDayQuery, req.query))));
  // D4 (1.91.0, FR-REP-014): everything that waits for a person, oldest first
  r.get('/reports/stuck-items', { access: perm('report.view') }, async (req) => stuckItems(requireUser(req), parse(stuckQuery, req.query)));
  r.get('/reports/me/performance', { access: 'self' }, async (req) => i.myPerformance(requireUser(req), parse(i.mineQuery, req.query)));
  // Managers need report.view; field staff are let in only when the leaderboard is switched on for them (checked inside).
  r.get('/reports/leaderboard', { access: 'self' }, async (req) => i.leaderboard(requireUser(req), parse(i.leaderboardQuery, req.query)));
  // Same gate as the leaderboard; who is on it and which branches it covers is decided inside (FR-REP-007).
  r.get('/reports/collection-board', { access: 'self' }, async (req) => i.collectionBoard(requireUser(req), parse(i.collectionBoardQuery, req.query)));
  // 1.62.0 (FR-PRM-008, FR-REP-012).
  r.get('/reports/broken-promises', { access: perm('report.view') }, async (req, reply) => conditional(req, reply, await a.brokenPromises(requireUser(req), parse(a.brokenPromisesQuery, req.query))));
  r.get('/reports/staff-activity', { access: perm('report.view') }, async (req, reply) => conditional(req, reply, await a.staffActivity(requireUser(req), parse(a.staffActivityQuery, req.query))));
  r.get('/reports/staff-activity/items', { access: perm('report.view') }, async (req, reply) => conditional(req, reply, await a.staffActivityItems(requireUser(req), parse(a.staffActivityItemsQuery, req.query))));
  // `generatedAt` moves on every call: the tag covers the rest.
  r.get('/reports/data-quality', { access: perm('report.view') }, async (req, reply) => conditional(req, reply, await i.dataQuality(requireUser(req), parse(i.qualityQuery, req.query)), ({ generatedAt: _g, ...rest }) => rest));
  r.get('/reports/data-quality/items', { access: perm('report.view') }, async (req, reply) => conditional(req, reply, await i.dataQualityItems(requireUser(req), parse(i.qualityItemsQuery, req.query))));
  r.post('/reports/exports', { access: perm('report.export') }, async (req, reply) => {
    reply.code(202);
    return x.createExport(requireUser(req), parse(x.exportSchema, req.body), requestMeta(req));
  });
  r.get('/reports/exports/:id', { access: perm('report.export') }, async (req) => x.getExport(requireUser(req), (req.params as { id: string }).id, requestOrigin(req)));
});
