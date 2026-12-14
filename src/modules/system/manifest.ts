import type { ModuleManifest } from '../../core/module/types.js';
import { ctx } from '../../core/context/index.js';
import { indexMigration } from '../../core/db/migrations.js';
import { getSetting } from '../settings/index.js';
import { systemRoutes } from './routes.js';

export const manifest: ModuleManifest = {
  name: 'system',
  version: '1.0.0',
  core: true,
  description: 'Health, app config and version gate (FR-AUTH-009); scheduled-job health (/system/jobs); map provider config and key test (/maps/*); address suggestions (/geocode/reverse)',
  dependsOn: ['settings', 'erp-gateway'],
  permissions: [],
  routes: systemRoutes,
  migrations: [
    // The outbox had no index: every claim (several per cron call), `hasActive` and the pending counts read the whole
    // collection, finished items included, and those are kept. The code works without these; they only make it fast.
    indexMigration('20261212-0001-outbox-indexes', [
      { collection: 'outbox', key: { status: 1, nextAttemptAt: 1 } },
      { collection: 'outbox', key: { type: 1, status: 1, nextAttemptAt: 1 } },
    ]),
    // Shared rate-limit counters: a counter is useless an hour after its window ended.
    indexMigration('20261212-0002-rate-limits-ttl', [{ collection: 'rate_limits', key: { resetAt: 1 }, options: { expireAfterSeconds: 3600 } }]),
    // 1.97.0 (ADR-088): reverse-geocode answers expire after 30 days (the code also ignores older ones, so it works before this runs).
    indexMigration('20261213-0001-geocode-cache-ttl', [{ collection: 'geocode_cache', key: { createdAt: 1 }, options: { expireAfterSeconds: 30 * 86_400 } }]),
  ],
  init() {
    ctx().ports.minAppVersion = () => getSetting<string>('app.minVersion');
  },
};
