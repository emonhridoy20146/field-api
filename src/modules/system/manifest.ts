import type { ModuleManifest } from '../../core/module/types.js';
import { ctx } from '../../core/context/index.js';
import { indexMigration } from '../../core/db/migrations.js';
import { getSetting } from '../settings/index.js';
import { systemRoutes } from './routes.js';

export const manifest: ModuleManifest = {
  name: 'system',
  version: '1.0.0',
  core: true,
  description: 'Health, app config and version gate (FR-AUTH-009)',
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
  ],
  init() {
    ctx().ports.minAppVersion = () => getSetting<string>('app.minVersion');
  },
};
