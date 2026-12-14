import { gunzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { HybridRateLimitStore } from '../core/http/rate-limit-store.js';
import { v7 as uuidv7 } from 'uuid';
import type { Config } from '../core/config/index.js';
import { setContext, type AppContext } from '../core/context/index.js';
import { AppError, toProblem } from '../core/errors/index.js';
import { EventBus } from '../core/events/bus.js';
import { createLogger, type Logger } from '../core/logger/index.js';
import { initJwtKeys, verifyAccessToken } from '../core/security/jwt.js';
import { cloudinary, cloudinaryFromConfig, setCloudinary, setStorage, storage, storageDriver, storageFromConfig } from '../core/storage/index.js';
import { DbStorage, storageRoutes } from '../core/storage/db-storage.js';
import { systemClock, type Clock } from '../core/time/index.js';
import { compareVersions, parseClientHeader } from '../core/http/index.js';
import { topoSort, validateManifests } from '../core/module/validate.js';
import { runMigrations } from '../core/db/migrations.js';
import type { ModuleManifest } from '../core/module/types.js';
import { manifests as allManifests } from './register-modules.js';

export interface BuildOptions {
  config: Config;
  clock?: Clock;
  logger?: Logger;
  manifests?: ModuleManifest[];
  migrate?: boolean;
}

export interface Built {
  app: FastifyInstance;
  ctx: AppContext;
}

/** Shared boot for api and worker: context, keys, manifests, init hooks, optional migrations. */
export async function bootModules(opts: BuildOptions): Promise<AppContext> {
  const logger = opts.logger ?? createLogger(opts.config.LOG_LEVEL);
  const manifests = topoSort(opts.manifests ?? allManifests);
  validateManifests(manifests);
  const ctx: AppContext = { config: opts.config, clock: opts.clock ?? systemClock, logger, bus: new EventBus(logger), ports: {}, manifests };
  setContext(ctx);
  await initJwtKeys(opts.config);
  setStorage(storageFromConfig(opts.config, () => ctx.clock.now()));
  setCloudinary(cloudinaryFromConfig(opts.config, () => ctx.clock.now()));
  if (opts.config.VERCEL && opts.config.STORAGE_DRIVER === 's3' && storageDriver(opts.config) !== 's3') logger.warn('STORAGE_DRIVER=s3 ignored: S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are not both set');
  if (storageDriver(opts.config) === 'cloudinary' && !cloudinary()) logger.warn('STORAGE_DRIVER=cloudinary but CLOUDINARY_CLOUD_NAME/API_KEY/API_SECRET are not all set: photos are kept in MongoDB');
  for (const m of manifests) await m.init?.();
  if (opts.migrate) await runMigrations(manifests.map((m) => ({ module: m.name, migrations: m.migrations ?? [] })), (msg) => logger.info(msg));
  return ctx;
}

// Storage URLs are file transfers, not API calls: an old app must still finish its uploads.
const NO_VERSION_GATE = /^\/api\/v1\/(meta\/|system\/health|storage\/)/;

export async function buildApp(opts: BuildOptions): Promise<Built> {
  const ctx = await bootModules(opts);
  const app: FastifyInstance = Fastify({
    loggerInstance: ctx.logger as unknown as FastifyBaseLogger,
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && /^[\w-]{8,64}$/.test(h) ? h : uuidv7();
    },
    trustProxy: opts.config.TRUST_PROXY,
    bodyLimit: 1024 * 1024,
  });

  // 1.44.0: many HTTP clients send `Content-Type: application/json` on a POST that has no body (the staff app's
  // customer reload, POST /customers/{id}/refresh). Fastify refused those with FST_ERR_CTP_EMPTY_JSON_BODY, which
  // became VALIDATION_FAILED. An empty body is now "no body"; malformed JSON is still a 400, and routes that need a
  // body still validate it with zod.
  const defaultJson = app.getDefaultJsonParser('error', 'error'); // keeps the prototype-poisoning guard
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    // 1.56.0: kept for signature checks (ERP webhook HMAC over the exact text received).
    req.rawBody = text;
    if (text.trim() === '') return done(null, undefined);
    defaultJson(req, text, done);
  });

  app.decorateRequest('user', null);
  app.decorateRequest('authError', null);
  app.decorateRequest('perms', null);
  app.decorateRequest('rawBody', null);

  // admin-web is served from its own origin. @fastify/cors allows only GET, HEAD
  // and POST by default, so list every method the routes use, or the browser's
  // preflight blocks PATCH/PUT/DELETE (e.g. saving settings). Request headers are
  // reflected (default); X-Request-Id is exposed for the error banner.
  await app.register(cors, {
    origin: opts.config.ADMIN_WEB_ORIGIN.split(','),
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // ETag (1.61.0): admin-web may keep a copy and ask with If-None-Match.
    exposedHeaders: ['X-Request-Id', 'X-Server-Time', 'Retry-After', 'ETag', 'Server-Timing', 'X-Total-Count', 'X-Next-Cursor', 'X-Truncated'],
    maxAge: 600,
  });
  await app.register(cookie);
  await app.register(rateLimit, {
    global: true,
    // Shared counters for routes with their own limit (auth, ingest), per instance for the rest.
    store: HybridRateLimitStore as never,
    max: 100,
    timeWindow: '1 minute',
    keyGenerator: (req) => req.user?.id ?? req.ip,
    errorResponseBuilder: (_req, ctxRl) => new AppError('RATE_LIMITED', { retryAfterSec: Math.ceil(ctxRl.ttl / 1000) }),
  });

  // gzip request bodies (required for /location/points, NFR mobile bandwidth).
  app.addHook('preParsing', async (req, _reply, payload) => {
    if (req.headers['content-encoding'] !== 'gzip') return payload;
    const chunks: Buffer[] = [];
    for await (const c of payload) chunks.push(c as Buffer);
    let out: Buffer;
    try {
      out = gunzipSync(Buffer.concat(chunks), { maxOutputLength: 5 * 1024 * 1024 });
    } catch {
      throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'body', message: 'Invalid gzip body' }] });
    }
    delete req.headers['content-encoding'];
    req.headers['content-length'] = String(out.length);
    return Readable.from(out);
  });

  // Authentication: decode token if present; enforcement happens per route (router.guard).
  app.addHook('onRequest', async (req) => {
    req.headers['x-request-id'] = String(req.id);
    const h = req.headers.authorization;
    // /mf/* authenticates its own `aud: mf` tokens (microfinance module); Howlader's pipeline never reads them (ADR-MF-002).
    if (req.url.startsWith('/api/v1/mf/')) {
      // no Howlader user on MF routes
    } else if (h?.startsWith('Bearer ')) {
      try {
        const claims = await verifyAccessToken(h.slice(7), ctx.clock.now());
        const user = await ctx.ports.loadAuthUser?.(claims);
        if (user) req.user = user;
        else req.authError = new AppError('UNAUTHENTICATED');
      } catch (e) {
        req.authError = e instanceof AppError ? e : new AppError('UNAUTHENTICATED');
      }
    } else if (h?.startsWith('Tracking ')) {
      // 1.49.0 (ADR-067): only a route that opted in (POST /location/points) resolves a tracking token; every other
      // route answers 401. Resolved here, before the rate limiter, so the limit is per user as for access tokens.
      const resolveTracking = req.routeOptions.config?.trackingAuth;
      if (!resolveTracking) req.authError = new AppError('UNAUTHENTICATED', { reason: 'TRACKING_TOKEN_NOT_ALLOWED' });
      else
        try {
          req.user = await resolveTracking(h.slice(9).trim());
        } catch (e) {
          req.authError = e instanceof AppError ? e : new AppError('UNAUTHENTICATED');
        }
    }
    // FR-AUTH-009 version gate for the staff app.
    const client = parseClientHeader(req.headers['x-client'] as string | undefined);
    if (client?.app === 'staff-app' && !NO_VERSION_GATE.test(req.url) && ctx.ports.minAppVersion) {
      const min = await ctx.ports.minAppVersion();
      if (compareVersions(client.version, min) < 0) throw new AppError('UPGRADE_REQUIRED', { minVersion: min });
    }
  });

  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Request-Id', String(req.id));
    reply.header('X-Server-Time', ctx.clock.now().toISOString());
    // 1.63.0 (NFR-PERF-005): how long the server worked on the answer, so the apps can tell a slow server from a slow
    // network. Wall time (not the injected clock): it measures the process, not business time.
    reply.header('Server-Timing', `app;dur=${reply.elapsedTime.toFixed(1)}`);
  });

  app.setErrorHandler((err, req, reply) => {
    const lang = String(req.headers['accept-language'] ?? 'bn').startsWith('en') ? 'en' : 'bn';
    let e: AppError;
    if (err instanceof AppError) e = err;
    else if ((err as { statusCode?: number }).statusCode === 413 || (err as { code?: string }).code === 'FST_ERR_CTP_BODY_TOO_LARGE') e = new AppError('PAYLOAD_TOO_LARGE');
    else if ((err as { code?: string }).code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || (err as { code?: string }).code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || err instanceof SyntaxError || (err as { statusCode?: number }).statusCode === 400)
      e = new AppError('VALIDATION_FAILED', { fields: [{ path: 'body', message: (err as Error).message }] });
    else if ((err as { statusCode?: number }).statusCode === 429) e = new AppError('RATE_LIMITED');
    // Audit 2026-12-13 (item 5): a value the database cannot read as its type (a tampered or stale cursor, an id that is
    // not an ObjectId) is the caller's input, so 400, not 500 "unhandled error".
    else if ((err as { name?: string }).name === 'CastError' || (err as { name?: string }).name === 'BSONError')
      e = new AppError('VALIDATION_FAILED', { fields: [{ path: String((err as { path?: string }).path ?? 'cursor'), message: 'not a valid value' }] });
    else {
      req.log.error({ err }, 'unhandled error');
      e = new AppError('INTERNAL');
    }
    if ((e.code === 'RATE_LIMITED' || e.code === 'ACCOUNT_LOCKED') && e.details?.retryAfterSec) reply.header('Retry-After', String(e.details.retryAfterSec));
    reply.status(e.status).type('application/problem+json').send(toProblem(e, lang, String(req.id)));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).type('application/problem+json').send(toProblem(new AppError('NOT_FOUND'), 'en', String(req.id)));
  });

  await app.register(
    async (api) => {
      for (const m of ctx.manifests) {
        if (!m.routes) continue;
        await api.register(m.routes, { moduleName: m.name, ...(m.featureFlag && !m.core ? { featureFlag: m.featureFlag.key } : {}) });
      }
    },
    { prefix: '/api/v1' },
  );
  // Signed upload/download URLs when files live in the database (ADR-039).
  const store = storage();
  if (store instanceof DbStorage) {
    // Resolved per request, so a store swapped later (tests) is the one used; CloudinaryStorage is a DbStorage (ADR-053).
    const current = () => {
      const s = storage();
      return s instanceof DbStorage ? s : store;
    };
    await app.register(storageRoutes(current), { prefix: '/api/v1' });
  }

  return { app, ctx };
}
