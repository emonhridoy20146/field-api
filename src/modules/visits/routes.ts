import { z } from 'zod';
import { defineRoutes, perm, requireUser } from '../../core/http/router.js';
import { parse } from '../../core/http/index.js';
import * as s from './service.js';

const idOf = (req: { params: unknown }) => (req.params as { id: string }).id;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const visitRoutes = defineRoutes((r) => {
  r.get('/visits', { access: perm('visit.view') }, async (req) =>
    s.list(requireUser(req), parse(z.object({ branchId: z.string().max(64).optional(), userId: z.string().max(64).optional(), customerId: z.string().max(64).optional(), date: day.optional(), from: day.optional(), to: day.optional(), outcome: z.enum(s.OUTCOMES).optional(), coWork: z.enum(['true', 'false']).optional(), coWorkSessionId: z.string().max(64).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), cursor: z.string().max(200).optional() }), req.query)),
  );
  // 1.84.0: one visit by id (a shared link opens it even when it is not on the first page); out of scope is 404.
  r.get('/visits/:id', { access: perm('visit.view') }, async (req) => s.getDetail(requireUser(req), idOf(req)));
  r.post('/visits', { access: perm('visit.record') }, async (req, reply) => {
    const res = await s.create(requireUser(req), parse(s.createSchema, req.body));
    reply.code(res.statusCode);
    return res.body;
  });
  r.patch('/visits/:id/checkout', { access: perm('visit.record') }, async (req) =>
    s.checkout(requireUser(req), idOf(req), parse(z.object({ checkOutAt: z.string().datetime({ offset: true }), outcome: z.enum(s.OUTCOMES).optional() }), req.body)),
  );
});
