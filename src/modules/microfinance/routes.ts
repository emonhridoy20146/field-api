import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { etag, parse, parseIfMatch } from '../../core/http/index.js';
import { mapConfig, mapConfigQuery } from '../../core/maps/index.js';
import type { FastifyPluginAsync } from 'fastify';
import type { RoutePluginOptions } from '../../core/module/types.js';
import { MF_ROLES } from './catalog.js';
import * as A from './auth.js';
import * as M from './admin.js';
import * as S from './settings.js';
import { MfAuditRow } from './models.js';
import { describeAudit } from './audit.js';
import * as CU from './customers.js';
import * as SM from './samities.js';
import * as LO from './loans.js';
import * as SY from './sync.js';
import * as CO from './collections.js';
import * as VI from './visits.js';
import * as PR from './promises.js';
import * as PL from './places.js';
import * as PN from './pins.js';
import * as MD from './media.js';
import * as AT from './attendance.js';
import * as LC from './location.js';
import * as RP from './reports.js';
import * as NT from './notifications.js';
import * as SE from './search.js';
import * as IB from './inbox.js';
import * as EX from './exports.js';
import { compareVersions, parseClientHeader } from '../../core/http/index.js';

const MASTER_FLAG = 'module.microfinance';
type Access = 'public' | 'self' | { permission: string } | { anyOf: string[] };
type H = (req: FastifyRequest, reply: FastifyReply, a: A.MfActor) => Promise<unknown>;

const nameZ = z.object({ bn: z.string().min(1).max(200), en: z.string().max(200).optional() });
const reasonZ = z.object({ reason: z.string().max(500).optional() }).partial();
const id = (req: FastifyRequest) => (req.params as { id: string }).id;
const q = (req: FastifyRequest) => req.query as Record<string, string | undefined>;
const limitZ = (req: FastifyRequest) => Math.min(100, Math.max(1, Number(q(req).limit ?? 25) || 25));
const limitZ1000 = (req: FastifyRequest) => Math.min(1000, Math.max(1, Number(q(req).limit ?? 25) || 25));
const dateZ = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const ifMatch = (req: FastifyRequest) => parseIfMatch(req.headers['if-match'] as string | undefined);

/**
 * MF routes (ADR-MF-002): every route sits behind the master flag `module.microfinance` and authenticates `aud: mf`
 * tokens only (a Howlader token answers 401 TOKEN_AUDIENCE_MISMATCH). Permission keys are MF keys, never Howlader's.
 */
export function mfRoutes(app: FastifyInstance) {
  const add = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, access: Access, h: H, extra: { rateLimit?: { max: () => number; timeWindow: string }; allowPasswordChange?: boolean; tracking?: boolean; flagOptional?: boolean; subFlag?: string } = {}) => {
    app.route({
      method, url,
      // `self` marks it as an implemented route for `pnpm openapi:lint`; the real guard is below.
      config: { access: 'self', ...(extra.rateLimit ? { rateLimit: extra.rateLimit } : {}) },
      handler: async (req, reply) => {
        if (!extra.flagOptional && !(await ctx().ports.flagEnabled?.(MASTER_FLAG, null))) throw new AppError('FEATURE_DISABLED', { flag: MASTER_FLAG });
        let actor: A.MfActor | undefined;
        if (access !== 'public') {
          actor = extra.tracking ? await LC.authenticateTracking(req) : await A.authenticate(req);
          if (actor.mustChangePassword && !extra.allowPasswordChange) throw new AppError('PASSWORD_CHANGE_REQUIRED');
          if (typeof access === 'object') {
            const keys = 'permission' in access ? [access.permission] : access.anyOf;
            let ok = false;
            for (const k of keys) if (await A.can(req, k)) ok = true;
            if (!ok) throw new AppError('FORBIDDEN', { permission: keys.join('|') });
          }
        }
        if (extra.subFlag && actor && !(await S.flagsFor(actor.branchIds[0] ?? null))[extra.subFlag]) throw new AppError('FEATURE_DISABLED', { flag: extra.subFlag });
        const out = await h(req, reply, actor as A.MfActor);
        if (reply.sent) return reply;
        if (out === undefined) return reply.code(reply.statusCode === 200 ? 204 : reply.statusCode).send();
        return out;
      },
    });
  };
  const perm = (permission: string): Access => ({ permission });
  const cookie = (reply: FastifyReply, token: string, exp: Date) =>
    reply.setCookie(A.COOKIE, token, { httpOnly: true, secure: ctx().config.NODE_ENV !== 'test' && ctx().config.NODE_ENV !== 'development', sameSite: 'strict', path: '/api/v1/mf/auth', expires: exp });
  const authOut = (reply: FastifyReply, o: Awaited<ReturnType<typeof A.login>> | Awaited<ReturnType<typeof A.refresh>>) => {
    const { refreshToken, refreshTokenExpiresAt, client, ...rest } = o as typeof o & { client: string };
    if (client === 'web') {
      cookie(reply, refreshToken, refreshTokenExpiresAt);
      return rest;
    }
    return { ...rest, refreshToken };
  };

  // ---- meta, auth
  add('GET', '/mf/meta/app-config', 'public', async () => {
    const on = !!(await ctx().ports.flagEnabled?.(MASTER_FLAG, null));
    if (!on) return { enabled: false };
    const nameBn = await S.settingValue<string>('mf.org.nameBn', null);
    const nameEn = await S.settingValue<string>('mf.org.nameEn', null);
    return { enabled: true, minVersion: await S.settingValue<string>('mf.app.minVersion', null), org: { nameBn, nameEn } };
  }, { flagOptional: true });
  add('POST', '/mf/auth/login', 'public', async (req, reply) => {
    const b = parse(z.object({ login: z.string().min(1), password: z.string().min(1), deviceId: z.string().optional(), device: z.object({ model: z.string().optional(), os: z.string().optional(), appVersion: z.string().optional() }).optional() }), req.body);
    return authOut(reply, await A.login(b, req.ip));
  }, { rateLimit: { max: () => (ctx().config.NODE_ENV === 'test' ? 1000 : 10), timeWindow: '1 minute' } });
  add('POST', '/mf/auth/refresh', 'public', async (req, reply) => {
    const b = parse(z.object({ refreshToken: z.string().optional() }), req.body ?? {});
    const out = await A.refresh(b.refreshToken ?? req.cookies?.[A.COOKIE]);
    return authOut(reply, b.refreshToken ? { ...out, client: 'app' } : out);
  }, { rateLimit: { max: () => (ctx().config.NODE_ENV === 'test' ? 1000 : 30), timeWindow: '1 minute' } });
  add('POST', '/mf/auth/exchange', 'public', async (req, reply) => {
    const out = await A.exchange(req.headers.authorization);
    cookie(reply, out.refreshToken, out.refreshTokenExpiresAt);
    const { refreshToken: _r, refreshTokenExpiresAt: _e, ...rest } = out;
    void _r; void _e;
    return rest;
  }, { rateLimit: { max: () => (ctx().config.NODE_ENV === 'test' ? 1000 : 30), timeWindow: '1 minute' } });
  add('POST', '/mf/auth/logout', 'self', async (req, reply, a) => {
    await A.logout(a);
    reply.clearCookie(A.COOKIE, { path: '/api/v1/mf/auth' });
    reply.code(204);
  }, { allowPasswordChange: true });
  add('POST', '/mf/auth/password/change', 'self', async (req, reply, a) => {
    const b = parse(z.object({ current: z.string().min(1), next: z.string().min(8).max(200) }), req.body);
    await A.changePassword(a, b.current, b.next);
    reply.code(204);
  }, { allowPasswordChange: true });
  add('GET', '/mf/auth/me', 'self', async (_req, _reply, a) => A.meOf(a), { allowPasswordChange: true });
  add('GET', '/mf/auth/sessions', 'self', async (req, _r, a) => {
    const uid = q(req).userId;
    if (uid && uid !== a.id && !(await A.can(req, 'mf.device.manage'))) throw new AppError('FORBIDDEN', { permission: 'mf.device.manage' });
    return A.listSessions(a, uid ?? a.id);
  });
  add('DELETE', '/mf/auth/sessions/:id', 'self', async (req, reply, a) => {
    await A.revokeSession(a, id(req), await A.can(req, 'mf.device.manage'));
    reply.code(204);
  });

  // ---- users
  const userBody = z.object({ name: nameZ, phone: z.string().min(6), username: z.string().min(3).max(40).optional(), role: z.enum(MF_ROLES), branchIds: z.array(z.string()).min(1), samityIds: z.array(z.string()).max(500).optional(), employeeCode: z.string().min(1).max(40), shiftId: z.string().nullable().optional(), weeklyOffDays: z.array(z.enum(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'])).nullable().optional() });
  add('GET', '/mf/users', perm('mf.user.view'), async (req, _r, a) => M.listUsers(a, { ...q(req), limit: limitZ(req) }));
  add('POST', '/mf/users', perm('mf.user.manage'), async (req, reply, a) => { reply.code(201); return M.createUser(a, parse(userBody, req.body)); });
  add('GET', '/mf/users/:id', perm('mf.user.view'), async (req, reply, a) => { const u = await M.getUser(a, id(req)); return u; });
  add('PATCH', '/mf/users/:id', perm('mf.user.manage'), async (req, reply, a) => {
    const b = parse(userBody.partial().extend({ linkedFosUserId: z.string().nullable().optional() }), req.body);
    return M.patchUser(a, id(req), b, ifMatch(req));
  });
  add('POST', '/mf/users/:id/reset-password', perm('mf.user.manage'), async (req, _r, a) => M.resetPassword(a, id(req), parse(reasonZ, req.body ?? {}).reason));
  add('POST', '/mf/users/:id/deactivate', perm('mf.user.manage'), async (req, reply, a) => { await M.setActive(a, id(req), false, parse(reasonZ, req.body ?? {}).reason); reply.code(204); });
  add('POST', '/mf/users/:id/activate', perm('mf.user.manage'), async (req, reply, a) => { await M.setActive(a, id(req), true, parse(reasonZ, req.body ?? {}).reason); reply.code(204); });

  // ---- rbac
  add('GET', '/mf/rbac/permissions', perm('mf.rbac.view'), async () => M.permissionCatalog());
  add('GET', '/mf/rbac/users/:id/effective', perm('mf.rbac.view'), async (req, _r, a) => M.effectiveOf(a, id(req)));
  const ovZ = z.object({ role: z.enum(MF_ROLES).optional(), key: z.string().min(1), effect: z.enum(['allow', 'deny', 'inherit']), reason: z.string().min(3).max(500) });
  add('GET', '/mf/rbac/overrides/branch', perm('mf.rbac.view'), async (req, _r, a) => M.listBranchOverrides(a, q(req).branchId));
  const bulkZ = z.object({ reason: z.string().min(3).max(500), items: z.array(z.object({ role: z.enum(MF_ROLES).optional(), key: z.string().min(1), effect: z.enum(['allow', 'deny', 'inherit']) })).min(1).max(200) });
  add('PUT', '/mf/rbac/overrides/branch/:id/bulk', perm('mf.rbac.manage'), async (req, _r, a) => M.setOverridesBulk(a, 'branch', id(req), parse(bulkZ, req.body)));
  add('PUT', '/mf/rbac/overrides/user/:id/bulk', perm('mf.rbac.manage'), async (req, _r, a) => M.setOverridesBulk(a, 'user', id(req), parse(bulkZ, req.body)));
  add('PUT', '/mf/rbac/overrides/branch/:id', perm('mf.rbac.manage'), async (req, reply, a) => { await M.setOverride(a, 'branch', id(req), parse(ovZ, req.body)); reply.code(204); });
  add('PUT', '/mf/rbac/overrides/user/:id', perm('mf.rbac.manage'), async (req, reply, a) => { await M.setOverride(a, 'user', id(req), parse(ovZ, req.body)); reply.code(204); });

  // ---- branches
  const branchBody = z.object({ code: z.string().min(2).max(12).regex(/^[A-Za-z0-9-]+$/), name: nameZ, address: z.string().max(300).optional(), phone: z.string().max(30).optional(), district: z.string().max(80).optional(), upazila: z.string().max(80).optional(), defaultShiftId: z.string().optional(), weeklyOffDays: z.array(z.string()).optional() });
  add('GET', '/mf/branches', perm('mf.branch.view'), async (_req, _r, a) => M.listBranches(a));
  add('POST', '/mf/branches', perm('mf.branch.manage'), async (req, reply, a) => { reply.code(201); return M.createBranch(a, parse(branchBody, req.body)); });
  add('GET', '/mf/branches/:id', perm('mf.branch.view'), async (req, reply, a) => { const b = await M.getBranch(a, id(req)); reply.header('ETag', etag(b.version)); return b; });
  add('PATCH', '/mf/branches/:id', perm('mf.branch.manage'), async (req, _r, a) => M.patchBranch(a, id(req), parse(branchBody.partial().extend({ active: z.boolean().optional() }), req.body), ifMatch(req)));
  add('PUT', '/mf/branches/:id/location', perm('mf.branch.manage'), async (req, _r, a) => M.setBranchLocation(a, id(req), parse(z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }), req.body)));

  // ---- samities (clusters of a branch, FR-MF-230)
  const samityBody = z.object({ branchId: z.string().min(1), code: z.string().min(2).max(12).regex(/^[A-Za-z0-9-]+$/), name: nameZ, note: z.string().max(300).optional() });
  add('GET', '/mf/samities', perm('mf.samity.view'), async (req, _r, a) => SM.listSamities(a, q(req), limitZ(req)));
  add('POST', '/mf/samities', perm('mf.samity.manage'), async (req, reply, a) => { const s = await SM.createSamity(a, parse(samityBody, req.body)); reply.code(201); reply.header('ETag', etag(s.version)); return s; });
  add('GET', '/mf/samities/:id', perm('mf.samity.view'), async (req, reply, a) => { const s = await SM.getSamity(a, id(req)); reply.header('ETag', etag(s.version)); return s; });
  add('PATCH', '/mf/samities/:id', perm('mf.samity.manage'), async (req, reply, a) => {
    const s = await SM.patchSamity(a, id(req), parse(z.object({ name: nameZ, note: z.string().max(300).nullable(), active: z.boolean() }).partial().strict(), req.body), ifMatch(req));
    reply.header('ETag', etag(s.version));
    return s;
  });

  // ---- settings, flags
  add('GET', '/mf/maps/config', 'self', async (req) => mapConfig(parse(mapConfigQuery, req.query).client)); // 1.104.0: the owner's one map choice (core/maps), same answer as /maps/config
  add('GET', '/mf/settings', 'self', async (req) => S.getSettings({ appOnly: !(await A.can(req, 'mf.settings.manage')) }));
  add('PATCH', '/mf/settings', perm('mf.settings.manage'), async (req, reply, a) => {
    const b = parse(z.object({ values: z.record(z.unknown()).optional(), branchOverrides: z.array(z.object({ branchId: z.string(), key: z.string(), value: z.unknown().refine((v) => v !== undefined) })).optional(), reason: z.string().max(500).optional() }), req.body);
    const out = await S.patchSettings(a.id, b, ifMatch(req));
    reply.header('ETag', etag(out.version));
    return out;
  });
  add('GET', '/mf/feature-flags', perm('mf.flag.manage'), async () => S.listFlags());
  add('PUT', '/mf/feature-flags/:key', perm('mf.flag.manage'), async (req, _r, a) =>
    S.setFlag(a.id, (req.params as { key: string }).key, parse(z.object({ enabled: z.boolean(), branchId: z.string().optional(), reason: z.string().min(3).max(500) }), req.body)));

  // ---- holidays, shifts
  add('GET', '/mf/holidays', 'self', async () => M.listHolidays());
  add('POST', '/mf/holidays', perm('mf.settings.manage'), async (req, reply, a) => { reply.code(201); return M.addHoliday(a, parse(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), name: nameZ, branchIds: z.array(z.string()).optional() }), req.body)); });
  add('DELETE', '/mf/holidays/:id', perm('mf.settings.manage'), async (req, reply, a) => { await M.deleteHoliday(a, id(req)); reply.code(204); });
  const shiftZ = z.object({ name: nameZ, startTime: z.string().regex(/^\d{2}:\d{2}$/), endTime: z.string().regex(/^\d{2}:\d{2}$/), graceMin: z.number().int().min(0).max(240), breakMin: z.number().int().min(0).max(480), active: z.boolean().optional() });
  add('GET', '/mf/shifts', 'self', async () => M.listShifts());
  add('POST', '/mf/shifts', perm('mf.settings.manage'), async (req, reply, a) => { reply.code(201); return M.upsertShift(a, null, parse(shiftZ, req.body)); });
  add('PATCH', '/mf/shifts/:id', perm('mf.settings.manage'), async (req, _r, a) => M.upsertShift(a, id(req), parse(shiftZ.partial(), req.body)));

  // ---- customers and loans (flag mf.module.customers; MF-2)
  const CF = { subFlag: 'mf.module.customers' };
  const phoneZ = z.string().min(6).max(30);
  const addrZ = z.object({ line: z.string().max(300).optional(), village: z.string().max(100).optional(), union: z.string().max(100).optional(), upazila: z.string().max(100).optional(), district: z.string().max(100).optional() });
  const guarZ = z.object({ name: z.string().max(200).optional(), phone: z.union([phoneZ, z.literal('')]).optional(), address: z.string().max(300).optional(), relation: z.string().max(60).optional() });
  const planZ = z.object({ instalmentAmountPoisha: z.number().int().positive(), frequency: z.enum(['daily', 'weekly', 'monthly']), firstDueDate: dateZ().optional(), weeklyDay: z.enum(['sat', 'sun', 'mon', 'tue', 'wed', 'thu', 'fri']).optional() });
  const loanZ = z.object({ openingReceivablePoisha: z.number().int().positive(), receivableAsOf: dateZ().optional(), takenOn: dateZ(), maturityDate: dateZ(), principalPoisha: z.number().int().positive().optional(), plan: planZ.optional(), bookLoanNo: z.string().max(40).optional(), note: z.string().max(500).optional() });
  const custZ = z.object({ branchId: z.string(), samityId: z.string().nullable().optional(), name: nameZ, fatherName: z.string().max(200).optional(), motherName: z.string().max(200).optional(), phone: phoneZ, address: addrZ.optional(), nid: z.string().max(30).optional(), guarantor: guarZ.optional(), memberNo: z.string().max(40).optional(), note: z.string().max(500).optional(), assigneeId: z.string().optional(), loan: loanZ });
  const idemKey = (req: FastifyRequest) => {
    const k = req.headers['idempotency-key'];
    if (typeof k !== 'string' || k.length < 8) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'Idempotency-Key', message: 'required' }] });
    return k;
  };
  add('GET', '/mf/customers', perm('mf.customer.view'), async (req, _r, a) => CU.listCustomers(a, q(req), limitZ1000(req)), CF);
  add('GET', '/mf/customers/map', perm('mf.customer.view'), async (req, _r, a) => CU.customerMap(a, q(req)), CF);
  add('POST', '/mf/customers/duplicates-check', perm('mf.customer.create'), async (req, _r, a) => CU.checkDuplicates(a, parse(z.object({ nid: z.string().optional(), phone: z.string().optional(), guarantorPhone: z.string().optional() }), req.body)), CF);
  add('POST', '/mf/customers/assign', perm('mf.customer.edit'), async (req, reply, a) => {
    const b = parse(z.object({ customerIds: z.array(z.string()).min(1).max(500), assigneeId: z.string().nullable() }), req.body);
    await CU.setAssignee(a, b.customerIds, b.assigneeId);
    reply.code(204);
  }, CF);
  add('POST', '/mf/customers', perm('mf.customer.create'), async (req, reply, a) => {
    const r = await CU.createCustomer(a, parse(custZ, req.body), idemKey(req));
    if (r.replayed) reply.header('Idempotent-Replayed', 'true');
    reply.code(r.replayed ? 200 : 201);
    return r.body;
  }, CF);
  add('GET', '/mf/customers/:id', perm('mf.customer.view'), async (req, reply, a) => {
    const c = await CU.getCustomer(a, id(req), await A.can(req, 'mf.customer.nid.view'));
    reply.header('ETag', etag(c.version));
    return c;
  }, CF);
  add('PATCH', '/mf/customers/:id', perm('mf.customer.edit'), async (req, _r, a) =>
    CU.patchCustomer(a, id(req), parse(z.object({ samityId: z.string().nullable(), name: nameZ, fatherName: z.string(), motherName: z.string(), phone: phoneZ, address: addrZ, nid: z.string(), guarantor: guarZ, memberNo: z.string(), note: z.string().max(500), reason: z.string().max(500) }).partial(), req.body), ifMatch(req)), CF);
  add('POST', '/mf/customers/:id/close', perm('mf.customer.edit'), async (req, _r, a) => CU.closeCustomer(a, id(req), parse(z.object({ reason: z.string().min(5).max(500), code: z.enum(['entered_by_mistake', 'left_area', 'deceased', 'other']) }), req.body)), CF);
  add('POST', '/mf/customers/:id/reopen', perm('mf.customer.edit'), async (req, _r, a) => CU.reopenCustomer(a, id(req), parse(z.object({ reason: z.string().min(5).max(500) }), req.body).reason), CF);
  add('POST', '/mf/customers/:id/transfer', perm('mf.customer.edit'), async (req, _r, a) => CU.transferCustomer(a, id(req), parse(z.object({ toBranchId: z.string(), reason: z.string().min(5).max(500) }), req.body)), CF);
  add('GET', '/mf/customers/:id/timeline', perm('mf.customer.view'), async (req, _r, a) => CU.customerTimeline(a, id(req)), CF);
  add('GET', '/mf/customers/:id/history', perm('mf.customer.view'), async (req, _r, a) => CU.customerHistory(a, id(req)), CF);
  add('POST', '/mf/customers/:id/phones', perm('mf.customer.phone.manage'), async (req, _r, a) => CU.addPhones(a, id(req), parse(z.object({ numbers: z.array(z.object({ number: phoneZ, label: z.string().max(20), of: z.enum(['customer', 'guarantor']) })).min(1).max(5) }), req.body).numbers), CF);
  add('DELETE', '/mf/customers/:id/phones/:number', perm('mf.customer.phone.manage'), async (req, _r, a) => CU.removePhone(a, id(req), decodeURIComponent((req.params as { number: string }).number)), CF);
  add('PUT', '/mf/customers/:id/assignee', perm('mf.customer.edit'), async (req, _r, a) => {
    await CU.setAssignee(a, [id(req)], parse(z.object({ assigneeId: z.string().nullable() }), req.body).assigneeId);
    return CU.getCustomer(a, id(req), false);
  }, CF);
  add('POST', '/mf/customers/:id/location', perm('mf.pin.approve'), async (req, _r, a) => CU.setLocation(a, id(req), parse(z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }), req.body)), CF);
  add('DELETE', '/mf/customers/:id/location', perm('mf.pin.approve'), async (req, _r, a) => CU.setLocation(a, id(req), null, parse(z.object({ reason: z.string().min(5).max(500) }), req.body ?? { reason: q(req).reason }).reason), CF);

  add('GET', '/mf/loans', perm('mf.loan.view'), async (req, _r, a) => LO.listLoans(a, q(req), limitZ(req)), CF);
  add('POST', '/mf/loans', perm('mf.loan.manage'), async (req, reply, a) => { idemKey(req); reply.code(201); return LO.createLoan(a, parse(loanZ.extend({ customerId: z.string() }), req.body)); }, CF);
  add('GET', '/mf/loans/:id', perm('mf.loan.view'), async (req, _r, a) => LO.getLoan(a, id(req)), CF);
  add('PATCH', '/mf/loans/:id', perm('mf.loan.manage'), async (req, _r, a) => LO.patchLoan(a, id(req), parse(z.object({ maturityDate: dateZ().optional(), plan: planZ.optional(), bookLoanNo: z.string().max(40).optional(), note: z.string().max(500).optional(), reason: z.string().min(5).max(500) }), req.body), ifMatch(req)), CF);
  add('POST', '/mf/loans/:id/adjustments', perm('mf.loan.adjust'), async (req, _r, a) => { idemKey(req); return LO.adjustLoan(a, id(req), parse(z.object({ amountPoisha: z.number().int(), kind: z.enum(['correction', 'charge', 'waiver', 'other']), reason: z.string().min(10).max(500) }), req.body)); }, CF);
  for (const act of ['close', 'write-off', 'cancel', 'reopen'] as const)
    add('POST', `/mf/loans/:id/${act}`, perm('mf.loan.adjust'), async (req, _r, a) => LO.changeLoanStatus(a, id(req), act, parse(z.object({ reason: z.string().min(5).max(500) }), req.body).reason), CF);
  add('GET', '/mf/loans/:id/schedule', perm('mf.loan.view'), async (req, _r, a) => LO.loanSchedule(a, id(req)), CF);

  // ---- sync (ADR-MF-009): feed, snapshot and the idempotent mutation dispatcher
  const gate = async (req: FastifyRequest, a: A.MfActor) => {
    await SY.versionGate(req.headers['x-client'] as string | undefined, compareVersions, parseClientHeader);
    await SY.touchDevice(a, { appVersion: parseClientHeader(req.headers['x-client'] as string | undefined)?.version ?? null });
  };
  add('GET', '/mf/sync/bootstrap', 'self', async (req, _r, a) => { await gate(req, a); return SY.bootstrap(a, q(req).cursor, await A.can(req, 'mf.customer.nid.view')); });
  add('GET', '/mf/sync/pull', 'self', async (req, _r, a) => { await gate(req, a); return SY.pull(a, q(req).cursor, Math.min(500, Math.max(1, Number(q(req).limit ?? 200) || 200)), await A.can(req, 'mf.customer.nid.view')); });
  add('POST', '/mf/sync/push', 'self', async (req, _r, a) => {
    await gate(req, a);
    const b = parse(z.object({ deviceState: z.object({ pending: z.number().int().optional() }).passthrough().optional(), mutations: z.array(z.object({ mutationId: z.string().min(8), entity: z.string(), op: z.string(), payload: z.record(z.unknown()), clientTime: z.string() })).max(50) }), req.body);
    if (b.deviceState?.pending != null) await SY.touchDevice(a, { pending: b.deviceState.pending });
    const keys = new Map<string, boolean>();
    const has = async (k: string) => (keys.has(k) ? keys.get(k)! : (keys.set(k, await A.can(req, k)), keys.get(k)!));
    return SY.push(a, b.mutations, has);
  });

  // ---- collections (flag mf.module.collections; MF-4)
  const COL = { subFlag: 'mf.module.collections' };
  const geoZ = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracyM: z.number().min(0), mock: z.boolean(), at: z.string(), provider: z.enum(['gps', 'network', 'fused']).optional() });
  const collectionZ = z.object({
    clientId: z.string().min(8), customerId: z.string(), loanId: z.string().optional(), amountPoisha: z.number().int(), method: z.string().min(2).max(30), transactionRef: z.string().max(80).optional(),
    payerName: z.string().max(120).optional(), note: z.string().max(500).optional(), receiptNo: z.string().min(4).max(60), physicalReceiptNo: z.string().max(40).optional(), recordedAt: z.string(), deviceTime: z.string(),
    geo: geoZ.optional(), geoUnavailableReason: z.enum(['permission_denied', 'location_off', 'timeout', 'no_fix']).optional(), photoMediaId: z.string().optional(), visitClientId: z.string().optional(),
  });
  add('POST', '/mf/collections', perm('mf.collection.record'), async (req, reply, a) => {
    const r = await CO.recordCollection(a, parse(collectionZ, req.body));
    reply.code(r.replayed ? 200 : 201);
    return CO.collectionDto(r.collection);
  }, COL);
  add('GET', '/mf/collections', perm('mf.collection.view'), async (req, _r, a) => CO.listCollections(a, q(req), limitZ(req)), COL);
  add('GET', '/mf/collections/conflicts', perm('mf.collection.resolve'), async (req, _r, a) => CO.listConflicts(a, limitZ(req), q(req).cursor), COL);
  add('GET', '/mf/collections/:id', perm('mf.collection.view'), async (req, _r, a) => CO.getCollection(a, id(req)), COL);
  add('GET', '/mf/collections/:id/receipt', perm('mf.collection.view'), async (req, _r, a) => CO.receiptOf(a, id(req)), COL);
  add('POST', '/mf/collections/:id/void', { anyOf: ['mf.collection.void', 'mf.collection.record'] }, async (req, _r, a) => CO.voidCollection(a, id(req), parse(z.object({ reason: z.string().min(5).max(500) }), req.body).reason, await A.can(req, 'mf.collection.void')), COL);
  add('POST', '/mf/collections/:id/resolve', perm('mf.collection.resolve'), async (req, _r, a) => CO.resolveCollection(a, id(req), parse(z.object({ action: z.enum(['apply_to_loan', 'apply_anyway', 'refund', 'void']), loanId: z.string().optional(), note: z.string().min(5).max(500), proofMediaId: z.string().optional() }), req.body)), COL);
  add('POST', '/mf/receipt-blocks', perm('mf.collection.record'), async (req, _r, a) => CO.allocateReceiptBlock(a, parse(z.object({ deviceId: z.string().min(3), businessDate: dateZ(), size: z.number().int().min(10).max(500).optional() }), req.body)), COL);
  // the same record through the sync dispatcher (offline-first): a conflict is an answer, not an error
  SY.registerMutation('collection', {
    permission: 'mf.collection.record',
    flag: 'mf.module.collections',
    apply: async (actor, m) => {
      const r = await CO.recordCollection(actor, parse(collectionZ, { ...m.payload, clientId: m.mutationId }));
      return { entityId: String(r.collection._id), ...(r.conflict ? { conflict: { code: r.conflict.code } } : {}), data: { receiptNo: r.collection.receiptNo, outstandingAfterPoisha: r.collection.outstandingAfterPoisha, flags: r.collection.flags } };
    },
  });

  // ---- visits and notes (flag mf.module.visits; MF-5)
  const VIS = { subFlag: 'mf.module.visits' };
  const visitZ = z.object({ clientId: z.string().min(8), customerId: z.string(), outcome: z.string().max(40).optional(), note: z.string().max(1000).optional(), checkInAt: z.string().optional(), checkOutAt: z.string().optional(), geo: geoZ.optional() });
  const noteZ = z.object({ clientId: z.string().min(8), category: z.string().min(1).max(40), text: z.string().min(1).max(1000) });
  add('POST', '/mf/visits', perm('mf.visit.record'), async (req, reply, a) => { const r = await VI.recordVisit(a, parse(visitZ, req.body)); reply.code(r.replayed ? 200 : 201); return VI.visitDto(r.visit); }, VIS);
  add('GET', '/mf/visits/summary', perm('mf.visit.view'), async (req, _r, a) => VI.visitsSummary(a, q(req)), VIS);
  add('GET', '/mf/visits', perm('mf.visit.view'), async (req, _r, a) => VI.listVisits(a, q(req), limitZ(req)), VIS);
  add('GET', '/mf/visits/:id', perm('mf.visit.view'), async (req, _r, a) => VI.getVisit(a, id(req)), VIS);
  add('POST', '/mf/visits/:id/checkout', perm('mf.visit.record'), async (req, _r, a) => VI.checkoutVisit(a, id(req), parse(z.object({ checkOutAt: z.string().optional() }).passthrough(), req.body ?? {}).checkOutAt), VIS);
  add('GET', '/mf/customers/:id/notes', perm('mf.note.view'), async (req, _r, a) => VI.listNotes(a, id(req), 20, q(req).cursor), VIS);
  add('POST', '/mf/customers/:id/notes', perm('mf.note.create'), async (req, reply, a) => { const r = await VI.addNote(a, id(req), parse(noteZ, req.body)); reply.code(r.replayed ? 200 : 201); return VI.noteDto(r.note); }, VIS);
  add('PATCH', '/mf/notes/:id', perm('mf.note.create'), async (req, _r, a) => VI.patchNote(a, id(req), parse(z.object({ category: z.string().max(40).optional(), text: z.string().max(1000).optional() }), req.body)), VIS);
  SY.registerMutation('visit', {
    permission: 'mf.visit.record', flag: 'mf.module.visits',
    apply: async (actor, m) => {
      // op `update` with `photoMediaIds`: the phone links its confirmed photos to a visit it already sent
      if (m.op === 'update') return { entityId: await VI.linkVisitPhotos(actor, String(m.payload.clientId ?? ''), ((m.payload.photoMediaIds as string[] | undefined) ?? []).map(String)) };
      const r = await VI.recordVisit(actor, parse(visitZ, { ...m.payload, clientId: m.mutationId }));
      return { entityId: String(r.visit._id), data: { flags: r.visit.flags } };
    },
  });
  // The phone adds extra numbers offline (FR-MF-045): the same rules as POST /mf/customers/:id/phones.
  SY.registerMutation('customer_phone', {
    permission: 'mf.customer.phone.manage', flag: 'mf.module.customers',
    apply: async (actor, m) => {
      const phones = Array.isArray(m.payload.phones) ? (m.payload.phones as Record<string, unknown>[]) : [];
      const customerId = String(m.payload.customerId ?? '');
      await CU.addPhones(actor, customerId, phones.map((p) => ({ number: String(p.number ?? ''), label: String(p.label ?? 'other').slice(0, 20), of: p.of === 'guarantor' ? 'guarantor' : 'customer' })));
      return { entityId: customerId };
    },
  });
  SY.registerMutation('visit_checkout', {
    permission: 'mf.visit.record', flag: 'mf.module.visits',
    apply: async (actor, m) => { const v = await VI.checkoutVisit(actor, String(m.payload.visitClientId ?? m.payload.visitId ?? ''), typeof m.payload.checkOutAt === 'string' ? m.payload.checkOutAt : undefined); return { entityId: v.id }; },
  });
  SY.registerMutation('note', {
    permission: 'mf.note.create', flag: 'mf.module.visits',
    apply: async (actor, m) => { const r = await VI.addNote(actor, String(m.payload.customerId ?? ''), parse(noteZ, { clientId: m.mutationId, category: m.payload.category ?? 'general', text: m.payload.text ?? m.payload.body })); return { entityId: String(r.note._id) }; },
  });

  SY.registerMutation('notice_ack', {
    apply: async (actor, m) => { const n = await NT.ack(actor, String(m.payload.noticeId ?? '')); return { entityId: n.id }; },
  });

  // ---- places (shop, mosque, market …): every MF user sees them; Howlader's are shown too, read only
  const placeZ = z.object({ clientId: z.string().min(8).optional(), name: z.string().min(1).max(80), note: z.string().max(300).nullable().optional(), icon: z.string(), location: z.object({ lat: z.number(), lng: z.number() }) });
  add('GET', '/mf/places', perm('mf.place.view'), async (req, _r, a) => PL.list(a, { q: q(req).q, bbox: q(req).bbox }));
  add('POST', '/mf/places', perm('mf.place.create'), async (req, reply, a) => { const r = await PL.create(a, parse(placeZ, req.body)); reply.code(r.replayed ? 200 : 201); return r.place; });
  add('PATCH', '/mf/places/:id', perm('mf.place.create'), async (req, _r, a) => PL.edit(a, id(req), parse(placeZ.partial().omit({ clientId: true }), req.body)));
  add('DELETE', '/mf/places/:id', perm('mf.place.manage'), async (req, reply, a) => { await PL.remove(a, id(req), typeof q(req).reason === 'string' ? q(req).reason : undefined); reply.code(204); });
  SY.registerMutation('place', {
    permission: 'mf.place.create',
    apply: async (actor, m) => { const r = await PL.create(actor, parse(placeZ, { ...m.payload, clientId: m.mutationId })); return { entityId: r.place.id }; },
  });
  SY.registerMutation('place_edit', {
    permission: 'mf.place.create',
    apply: async (actor, m) => {
      const { placeId, placeClientId, ...rest } = m.payload as Record<string, unknown>;
      const id = placeId ? String(placeId) : await PL.idByClientId(actor, String(placeClientId ?? ''));
      const p = await PL.edit(actor, id, parse(placeZ.partial().omit({ clientId: true }), rest));
      return { entityId: p.id };
    },
  });

  // ---- promises (flag mf.module.promises; MF-5)
  const PRO = { subFlag: 'mf.module.promises' };
  const promiseZ = z.object({ clientId: z.string().min(8), customerId: z.string(), loanId: z.string().optional(), promisedDate: dateZ(), promisedAmountPoisha: z.number().int(), note: z.string().max(500).optional(), followUpOf: z.string().optional(), geo: geoZ.optional() });
  add('POST', '/mf/promises', perm('mf.promise.create'), async (req, reply, a) => { const r = await PR.createPromise(a, parse(promiseZ, req.body)); reply.code(r.replayed ? 200 : 201); return PR.promiseDto(r.promise); }, PRO);
  add('GET', '/mf/promises', perm('mf.promise.view'), async (req, _r, a) => PR.listPromises(a, q(req), limitZ(req)), PRO);
  // FR-MF-125: counts per status and the KPI numbers behind the admin Promises page (declared before :id)
  add('GET', '/mf/promises/summary', perm('mf.promise.view'), async (req, _r, a) => PR.promisesSummary(a, q(req)), PRO);
  add('GET', '/mf/promises/:id', perm('mf.promise.view'), async (req, _r, a) => PR.getPromise(a, id(req)), PRO);
  add('POST', '/mf/promises/:id/cancel', perm('mf.promise.create'), async (req, _r, a) => { const b = parse(z.object({ reason: z.string().max(500).optional(), reasonCode: z.enum(PR.CANCEL_REASON_CODES).optional() }), req.body ?? {}); return PR.cancelPromise(a, id(req), b.reason, b.reasonCode); }, PRO);
  add('POST', '/mf/promises/:id/resolve', perm('mf.promise.resolve'), async (req, _r, a) => PR.resolvePromise(a, id(req), parse(z.object({ note: z.string().trim().min(5).max(500), reasonCode: z.enum(PR.RESOLVE_REASON_CODES).optional() }), req.body ?? {})), PRO);
  SY.registerMutation('promise', {
    permission: 'mf.promise.create', flag: 'mf.module.promises',
    apply: async (actor, m) => { const r = await PR.createPromise(actor, parse(promiseZ, { ...m.payload, clientId: m.mutationId })); return { entityId: String(r.promise._id) }; },
  });
  SY.registerMutation('promise_cancel', {
    permission: 'mf.promise.create', flag: 'mf.module.promises',
    apply: async (actor, m) => { const p = await PR.cancelPromise(actor, String(m.payload.promiseId ?? ''), typeof m.payload.reason === 'string' ? m.payload.reason : undefined, typeof m.payload.reasonCode === 'string' && (PR.CANCEL_REASON_CODES as readonly string[]).includes(m.payload.reasonCode) ? m.payload.reasonCode : undefined); return { entityId: p.id }; },
  });

  // ---- pin proposals (flag mf.module.customers) and contact attempts (sync only)
  const pinZ = z.object({ clientId: z.string().min(8), method: z.enum(['gps', 'map']), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), mock: z.boolean(), accuracyM: z.number().min(0).optional(), note: z.string().max(300).optional(), photoMediaId: z.string().optional() });
  add('POST', '/mf/customers/:id/pin-proposals', perm('mf.pin.propose'), async (req, reply, a) => {
    const r = await PN.proposePin(a, id(req), parse(pinZ, req.body));
    reply.code(r.replayed ? 200 : 201);
    return { proposal: await PN.pinDto(r.proposal), applied: r.applied, direct: r.direct };
  }, CF);
  add('GET', '/mf/pin-proposals', perm('mf.pin.approve'), async (req, _r, a) => PN.listPins(a, q(req)), CF);
  add('GET', '/mf/pin-proposals/mine', perm('mf.pin.propose'), async (req, _r, a) => PN.listPins(a, q(req), true), CF);
  add('POST', '/mf/pin-proposals/:id/decision', perm('mf.pin.approve'), async (req, _r, a) => PN.decidePin(a, id(req), parse(z.object({ decision: z.enum(['approve', 'reject']), reason: z.string().max(500).optional() }), req.body)), CF);
  SY.registerMutation('pin_proposal', {
    permission: 'mf.pin.propose', flag: 'mf.module.customers',
    apply: async (actor, m) => { const r = await PN.proposePin(actor, String(m.payload.customerId ?? ''), parse(pinZ, { ...m.payload, clientId: m.mutationId })); return { entityId: String(r.proposal._id), data: { applied: r.applied, direct: r.direct } }; },
  });
  SY.registerMutation('contact_attempt', {
    flag: 'mf.module.visits',
    apply: async (actor, m) => { const r = await PN.recordContact(actor, { ...(m.payload as Record<string, never>), clientId: m.mutationId, customerId: String(m.payload.customerId ?? ''), channel: String(m.payload.channel ?? ''), at: String(m.payload.at ?? m.clientTime) }); return { entityId: r.id }; },
  });

  // ---- media (camera photos; MF-5): presigned PUT under the `mf/` prefix
  const origin = (req: FastifyRequest) => (typeof req.headers.origin === 'string' ? req.headers.origin : undefined);
  const mediaUploadZ = z.object({ kind: z.string(), contentType: z.string(), sizeBytes: z.number().int(), sha256: z.string(), capturedAt: z.string() });
  add('POST', '/mf/media/upload-url', 'self', async (req, _r, a) => MD.mfUploadUrl(a, parse(mediaUploadZ, req.body), origin(req)));
  add('POST', '/mf/media/:id/confirm', 'self', async (req, _r, a) => MD.mfConfirm(a, id(req)));
  add('GET', '/mf/media/:id/url', 'self', async (req, _r, a) => MD.mfSignedUrl(a, id(req), origin(req)));

  // ---- location and tracking (flag mf.module.location; MF-6): points need an on-duty user; the native service uses `Tracking` tokens
  const LOC = { subFlag: 'mf.module.location', tracking: true };
  const pointZ = z.object({ t: z.string(), lat: z.number(), lng: z.number(), acc: z.number(), mock: z.boolean(), bat: z.number().optional(), chg: z.boolean().optional(), spd: z.number().optional(), hdg: z.number().optional(), alt: z.number().optional(), act: z.string().optional() });
  add('POST', '/mf/location/tracking-token', perm('mf.attendance.record'), async (_req, _r, a) => LC.issueTrackingToken(a), LOC);
  add('POST', '/mf/location/points', perm('mf.attendance.record'), async (req, _r, a) => LC.ingest(a, parse(z.object({ deviceId: z.string().min(3), points: z.array(pointZ).max(500), states: z.array(z.record(z.unknown())).optional() }), req.body)), LOC);
  add('POST', '/mf/location/state', perm('mf.attendance.record'), async (req, _r, a) => LC.recordStates(a, a.deviceId ?? '', parse(z.object({ states: z.array(z.record(z.unknown())).max(100) }), req.body).states), LOC);
  add('POST', '/mf/location/heartbeat', perm('mf.attendance.record'), async (req, reply, a) => { await LC.heartbeat(a, parse(z.record(z.unknown()), req.body ?? {})); reply.code(204); }, LOC);
  add('GET', '/mf/location/latest', perm('mf.location.view'), async (req, _r, a) => LC.latest(a, q(req).branchId), LOC);
  add('GET', '/mf/location/route', { anyOf: ['mf.location.history.view', 'mf.attendance.record'] }, async (req, _r, a) => LC.route(a, q(req)), LOC);
  add('GET', '/mf/location/history', { anyOf: ['mf.location.history.view', 'mf.attendance.record'] }, async (req, _r, a) => LC.history(a, q(req)), LOC);
  add('GET', '/mf/tracking/status', perm('mf.location.view'), async (req, _r, a) => LC.status(a, q(req).branchId), LOC);
  add('GET', '/mf/tracking/gaps', { anyOf: ['mf.location.history.view', 'mf.attendance.record'] }, async (req, _r, a) => LC.gaps(a, q(req)), LOC);
  // ---- attendance and leave (flag mf.module.attendance; MF-6)
  add('GET', '/mf/notifications', 'self', async (req, _r, a) => NT.list(a, q(req)));
  add('POST', '/mf/notifications/read', 'self', async (req, reply, a) => { await NT.markRead(a, parse(z.object({ ids: z.array(z.string()).max(200).optional(), all: z.boolean().optional() }), req.body)); reply.code(204); });
  add('GET', '/mf/notices', 'self', async (req, _r, a) => NT.mine(a, await A.can(req, 'mf.notice.broadcast')));
  add('POST', '/mf/notices', perm('mf.notice.broadcast'), async (req, reply, a) => { reply.code(201); return NT.create(a, parse(z.object({ title: z.object({ bn: z.string().max(200), en: z.string().max(200).optional() }), body: z.object({ bn: z.string().max(4000), en: z.string().max(4000).optional() }), branchIds: z.array(z.string()).optional(), roles: z.array(z.string()).optional(), userIds: z.array(z.string()).max(500).optional(), requireAck: z.boolean().optional(), priority: z.enum(NT.NOTICE_PRIORITIES).optional(), expiresAt: z.string().max(40).optional() }), req.body)); });
  add('POST', '/mf/notices/:id/ack', 'self', async (req, _r, a) => NT.ack(a, id(req)));
  add('GET', '/mf/notices/:id/recipients', perm('mf.notice.broadcast'), async (req, _r, a) => NT.recipients(a, id(req)));
  const INB = { subFlag: 'mf.module.inbox' };
  add('GET', '/mf/inbox', perm('mf.inbox.view'), async (req, _r, a) => IB.list(a, q(req)), INB);
  add('POST', '/mf/inbox/:id/resolve', perm('mf.inbox.view'), async (req, _r, a) => IB.resolve(a, id(req)), INB);
  add('POST', '/mf/inbox/:id/snooze', perm('mf.inbox.view'), async (req, _r, a) => IB.snooze(a, id(req), parse(z.object({ until: z.string() }), req.body).until), INB);
  add('POST', '/mf/devices/push-token', 'self', async (req, reply, a) => { await NT.registerPushToken(a, parse(z.object({ deviceId: z.string().min(3).max(100), fcmToken: z.string().min(10).max(4096) }), req.body)); reply.code(204); });
  add('GET', '/mf/media/retention-preview', perm('mf.media.delete'), async (req, _r, _a) => MD.retentionPreview(String(q(req).month ?? '')));
  add('POST', '/mf/media/purge', perm('mf.media.delete'), async (req, _r, a) => MD.purgeMonth(a, parse(z.object({ month: z.string(), confirm: z.string() }), req.body)));
  add('POST', '/mf/exports', 'self', async (req, reply, a) => { reply.code(201); return EX.create(a, parse(z.object({ kind: z.string(), params: z.record(z.string()).optional() }), req.body)); });
  add('GET', '/mf/exports/:id', 'self', async (req, _r, a) => EX.get(a, id(req)));
  add('GET', '/mf/search', 'self', async (req, _r, a) => SE.search(a, q(req)));
  add('GET', '/mf/dashboard/overview', perm('mf.report.view'), async (req, _r, a) => RP.overview(a, q(req)));
  add('GET', '/mf/reports/portfolio', perm('mf.report.view'), async (req, _r, a) => ({ ...(await RP.portfolio(a, q(req), { arrears: true })), ageing: (await RP.ageing(a, q(req))).rows }));
  add('GET', '/mf/reports/portfolio-trend', perm('mf.report.view'), async (req, _r, a) => RP.portfolioTrend(a, q(req)));
  add('GET', '/mf/reports/me', 'self', async (req, _r, a) => RP.myMonth(a, q(req)));
  add('GET', '/mf/reports/collection-sheet', perm('mf.report.view'), async (req, _r, a) => RP.collectionSheet(a, q(req)));
  add('GET', '/mf/reports/staff-performance', perm('mf.report.view'), async (req, _r, a) => RP.staffPerformance(a, q(req)));
  add('GET', '/mf/reports/promises', perm('mf.report.view'), async (req, _r, a) => RP.promisesReport(a, q(req)));
  add('GET', '/mf/reports/collections', perm('mf.report.view'), async (req, _r, a) => RP.collectionsReport(a, q(req)));
  const ATT = { subFlag: 'mf.module.attendance' };
  const attZ = z.object({ clientId: z.string().min(8), type: z.string(), at: z.string(), deviceTime: z.string(), mock: z.boolean(), geo: geoZ.optional(), geoUnavailableReason: z.string().optional(), selfiePending: z.boolean().optional(), selfieMediaId: z.string().optional() });
  add('POST', '/mf/attendance/events', perm('mf.attendance.record'), async (req, reply, a) => { const r = await AT.recordEvent(a, parse(attZ, req.body)); reply.code(r.replayed ? 200 : 201); return AT.eventDto(r.event); }, ATT);
  add('GET', '/mf/attendance/events', { anyOf: ['mf.attendance.record', 'mf.attendance.view'] }, async (req, _r, a) => AT.events(a, q(req)), ATT);
  add('GET', '/mf/attendance/me/today', perm('mf.attendance.record'), async (_req, _r, a) => AT.today(a), ATT);
  add('GET', '/mf/attendance/me/month', perm('mf.attendance.record'), async (req, _r, a) => AT.month(a, q(req).month ?? ''), ATT);
  add('GET', '/mf/attendance/me/shift', perm('mf.attendance.record'), async (_req, _r, a) => AT.myShift(a), ATT);
  add('GET', '/mf/attendance/days', perm('mf.attendance.view'), async (req, _r, a) => AT.days(a, { ...q(req), from: q(req).from, to: q(req).to }), ATT);
  add('POST', '/mf/attendance/corrections', perm('mf.attendance.manage'), async (req, reply, a) => { reply.code(201); return AT.correct(a, parse(z.object({ userId: z.string(), date: dateZ(), reason: z.string().max(500), type: z.string().optional(), at: z.string().optional() }), req.body)); }, ATT);
  add('PUT', '/mf/attendance/days/:userId/:date/override', perm('mf.attendance.manage'), async (req, _r, a) => { const p = req.params as { userId: string; date: string }; return AT.override(a, p.userId, p.date, parse(z.object({ status: z.string(), reason: z.string().max(500) }), req.body)); }, ATT);
  add('GET', '/mf/leave-requests', { anyOf: ['mf.leave.request', 'mf.attendance.manage'] }, async (req, _r, a) => AT.listLeave(a, q(req)), ATT);
  add('POST', '/mf/leave-requests', perm('mf.leave.request'), async (req, reply, a) => { reply.code(201); return AT.createLeave(a, parse(z.object({ clientId: z.string().optional(), from: dateZ(), to: dateZ(), reason: z.string().max(500).optional() }), req.body)); }, ATT);
  add('POST', '/mf/leave-requests/:id/decision', perm('mf.attendance.manage'), async (req, _r, a) => AT.decideLeave(a, id(req), parse(z.object({ decision: z.enum(['approve', 'reject']), reason: z.string().max(500).optional() }), req.body)), ATT);
  add('POST', '/mf/leave-requests/:id/cancel', perm('mf.leave.request'), async (req, _r, a) => AT.cancelLeave(a, id(req)), ATT);
  SY.registerMutation('attendance_event', {
    permission: 'mf.attendance.record', flag: 'mf.module.attendance',
    apply: async (actor, m) => { const r = await AT.recordEvent(actor, parse(attZ, { ...m.payload, clientId: m.mutationId })); return { entityId: String(r.event._id), data: { flags: r.event.flags } }; },
  });
  SY.registerMutation('attendance_selfie', {
    permission: 'mf.attendance.record', flag: 'mf.module.attendance',
    apply: async (actor, m) => ({ entityId: await AT.linkSelfie(actor, String(m.payload.eventClientId ?? m.payload.clientId ?? ''), String(m.payload.mediaId ?? m.payload.selfieMediaId ?? m.payload.photoMediaId ?? '')) }),
  });

  // ---- devices, health, audit
  add('GET', '/mf/devices', perm('mf.device.manage'), async (req, _r, a) => M.listDevices(a, q(req).status));
  add('POST', '/mf/devices/:id/approve', perm('mf.device.manage'), async (req, _r, a) => M.decideDevice(a, id(req), 'approved'));
  add('POST', '/mf/devices/:id/unbind', perm('mf.device.manage'), async (req, _r, a) => M.decideDevice(a, id(req), 'unbound'));
  add('GET', '/mf/system/health', perm('mf.settings.manage'), async () => M.health());
  add('GET', '/mf/audit', perm('mf.audit.view'), async (req) => {
    const f = q(req);
    const filter: Record<string, unknown> = {};
    for (const k of ['action', 'entity', 'entityId'] as const) if (f[k]) filter[k] = f[k];
    if (f.actorId) filter.actorId = f.actorId;
    if (f.from || f.to) filter.at = { ...(f.from ? { $gte: new Date(`${f.from}T00:00:00+06:00`) } : {}), ...(f.to ? { $lt: new Date(new Date(`${f.to}T00:00:00+06:00`).getTime() + 86_400_000) } : {}) };
    if (f.cursor) filter.seq = { $lt: Number(f.cursor) };
    const lim = limitZ(req);
    const rows = await MfAuditRow().find(filter).sort({ seq: -1 }).limit(lim + 1).lean();
    const page = rows.slice(0, lim);
    const who = await describeAudit(page as { actorId?: string | null; entity?: string | null; entityId?: string | null }[]);
    const items = page.map((r) => ({ id: String(r._id), at: r.at, actor: who.actor(r.actorId), action: r.action, entity: r.entity, entityId: r.entityId ?? undefined, entityName: who.entityName(r.entity, r.entityId), before: r.before ?? undefined, after: r.after ?? undefined }));
    return { items, nextCursor: rows.length > lim ? String(rows[lim - 1]!.seq) : null };
  });
}

export const microfinanceRoutes: FastifyPluginAsync<RoutePluginOptions> = async (app) => {
  mfRoutes(app);
};
