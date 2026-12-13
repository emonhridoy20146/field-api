import mongoose from 'mongoose';
import { ctx } from '../../core/context/index.js';
import { defineRoutes, perm } from '../../core/http/router.js';
import { schedulerHealth } from '../../core/jobs/health.js';
import { parse } from '../../core/http/index.js';
import { mapConfig, mapConfigQuery, testKey, testKeySchema } from './maps.js';
import { reverseGeocode, reverseQuery } from './geocode.js';
import { getMany } from '../settings/index.js';
import { erpClient, webhookInfo } from '../erp-gateway/index.js';
import pkg from '../../../package.json' with { type: 'json' };
import { cloudinary, storageDriver } from '../../core/storage/index.js';
import { CONTRACT_VERSION } from '../../core/http/contract.js';

export const systemRoutes = defineRoutes((r) => {
  // Liveness/readiness for the load balancer. Never does ERP-heavy work.
  r.get('/system/health', { access: 'public' }, async () => {
    const mongoOk = mongoose.connection.readyState === 1;
    let erp: string;
    try {
      erp = (await Promise.race([erpClient().health(), new Promise<{ ok: boolean }>((res) => setTimeout(() => res({ ok: false }), 1500))])).ok ? 'ok' : 'down';
    } catch {
      erp = 'down';
    }
    // `contract` tells which build is deployed (1.20.1): the owner deploys by hand, so check it here after a deploy.
    // storage: where photos go (s3, db = MongoDB, memory = this instance only: uploads from phones fail), ADR-039
    // cloudStorage (1.37.0, ADR-050): cloudinary when its three settings are present, so the owner can check them after a deploy
    return { status: mongoOk ? 'ok' : 'degraded', version: pkg.version, contract: CONTRACT_VERSION, mongo: mongoOk ? 'ok' : 'down', erp, storage: storageDriver(ctx().config), cloudStorage: cloudinary() ? 'cloudinary' : 'none', push: ctx().ports.pushProvider?.() ?? 'log', erpWebhook: await webhookInfo().catch(() => ({ enabled: !!ctx().config.ERP_WEBHOOK_SECRET, lastReceivedAt: null })) };
  });
  // D1 (1.88.0): are the scheduled jobs and the outbox moving? Microfinance has its own (/mf/system/health).
  r.get('/system/jobs', { access: perm('settings.manage') }, async () =>
    schedulerHealth(
      ctx().manifests.filter((m) => m.name !== 'microfinance').flatMap((m) => (m.jobs ?? []).map((j) => ({ ...j, module: m.name }))),
      (type) => !type.startsWith('mf.'),
    ),
  );
  // 1.95.0 (FR-SET-005, ADR-085): the map a client draws; any signed-in user. OSM is the fallback.
  r.get('/maps/config', { access: 'self' }, async (req) => mapConfig(parse(mapConfigQuery, req.query).client));
  // 1.97.0 (FR-SET-006, ADR-088): what is at a point, for pin suggestions; the key stays on the server.
  r.get('/geocode/reverse', { access: perm('customer.location.propose'), rateLimit: { max: 30, timeWindow: '1 minute' } }, async (req) => reverseGeocode(parse(reverseQuery, req.query)));
  r.post('/maps/test-key', { access: perm('settings.manage') }, async (req) => testKey(parse(testKeySchema, req.body ?? {})));
  r.get('/meta/app-config', { access: 'public' }, async () => {
    const s = await getMany(['app.minVersion', 'app.latestVersion', 'app.storeUrl', 'app.killSwitch', 'map.tileProvider', 'privacy.noticeVersion']);
    return {
      minAppVersion: s['app.minVersion'],
      latestAppVersion: s['app.latestVersion'],
      storeUrl: s['app.storeUrl'],
      killSwitch: s['app.killSwitch'],
      tileProvider: s['map.tileProvider'],
      privacyNoticeVersion: s['privacy.noticeVersion'],
      serverTime: ctx().clock.now().toISOString(),
    };
  });
});
