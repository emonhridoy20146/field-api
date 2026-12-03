import { z } from 'zod';
import { defineRoutes, perm, requestMeta, requireUser } from '../../core/http/router.js';
import { parse, parseIfMatch, etag } from '../../core/http/index.js';
import { conditional } from '../../core/http/conditional.js';
import { ROLES, type Role } from '../../core/security/types.js';
import * as s from './service.js';

const listQuery = z.object({
  branchId: z.string().optional(),
  role: z.enum(ROLES as [Role, ...Role[]]).optional(),
  active: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  q: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().optional(),
});
const directoryQuery = z.object({
  branchId: z.string().max(64).optional(),
  since: z.string().datetime({ offset: true }).optional(),
});
const idParam = (req: { params: unknown }) => (req.params as { id: string }).id;

export const userRoutes = defineRoutes((r) => {
  r.get('/users', { access: perm('user.view') }, async (req) => {
    const page = await s.list(requireUser(req), parse(listQuery, req.query));
    return { ...page, items: await s.withHomeBranch(page.items) };
  });
  // 1.61.0 (FR-USER-004): everyone in scope with home branch code, for "Karim · B-03" everywhere. ETag / 304.
  r.get('/users/directory', { access: perm('user.view') }, async (req, reply) => {
    const q = parse(directoryQuery, req.query);
    // The tag ignores updatedAt (a sign-in moves it) and serverTime: only what the directory shows counts.
    return conditional(req, reply, await s.directory(requireUser(req), q), (b) => b.items.map(({ updatedAt: _u, ...rest }) => rest));
  });
  r.post('/users', { access: perm('user.manage') }, async (req, reply) => {
    reply.code(201);
    const out = await s.create(requireUser(req), parse(s.createSchema, req.body), requestMeta(req));
    return { ...out, user: (await s.withHomeBranch([out.user]))[0]! };
  });
  r.get('/users/:id', { access: perm('user.view') }, async (req, reply) => {
    const u = await s.getUserInScope(requireUser(req), idParam(req));
    reply.header('ETag', etag(u.version));
    return (await s.withHomeBranch([u]))[0]!;
  });
  r.patch('/users/:id', { access: perm('user.manage') }, async (req, reply) => {
    const u = await s.update(requireUser(req), idParam(req), parse(s.updateSchema, req.body), parseIfMatch(req.headers['if-match'] as string | undefined), requestMeta(req));
    reply.header('ETag', etag(u.version));
    return (await s.withHomeBranch([u]))[0]!;
  });
  r.post('/users/:id/reset-password', { access: perm('user.manage') }, async (req) => s.resetPassword(requireUser(req), idParam(req), requestMeta(req)));
  r.post('/users/:id/deactivate', { access: perm('user.manage') }, async (req) => {
    const body = parse(z.object({ reason: z.string().min(5) }), req.body ?? {});
    return s.setActive(requireUser(req), idParam(req), false, body.reason, requestMeta(req));
  });
  r.post('/users/:id/activate', { access: perm('user.manage') }, async (req) => s.setActive(requireUser(req), idParam(req), true, null, requestMeta(req)));
});
