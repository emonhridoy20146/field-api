import type { ModuleManifest } from '../../core/module/types.js';
import type { Migration } from '../../core/db/migrations.js';
import { mfConn } from './db.js';
import { microfinanceRoutes } from './routes.js';

/**
 * Ashar Alo (microfinance), ADR-MF-001..016. Owner approval 2026-12-03 (ADR-MF-015) lifted the reservation.
 * Own database (`MF_DB_NAME`), own identity, tokens `aud: mf`, own RBAC catalog (`catalog.ts`: MF keys are NOT declared
 * here, so they never enter the Howlader catalog). The master flag stays locked until `microfinance.legalApproved`.
 */
const mfIndexes: Migration = {
  id: '20261204-0001-mf-indexes',
  async up() {
    const d = mfConn().db!;
    await d.collection('mf_users').createIndex({ phone: 1 }, { unique: true });
    await d.collection('mf_users').createIndex({ username: 1 }, { unique: true, partialFilterExpression: { username: { $type: 'string' } } });
    await d.collection('mf_users').createIndex({ linkedFosUserId: 1 }, { unique: true, partialFilterExpression: { linkedFosUserId: { $type: 'string' } } });
    await d.collection('mf_users').createIndex({ branchIds: 1 });
    await d.collection('mf_sessions').createIndex({ refreshHash: 1 });
    await d.collection('mf_sessions').createIndex({ userId: 1 });
    await d.collection('mf_branches').createIndex({ code: 1 }, { unique: true });
    await d.collection('mf_devices').createIndex({ userId: 1, deviceId: 1 }, { unique: true });
    await d.collection('mf_settings').createIndex({ key: 1, branchId: 1 }, { unique: true });
    await d.collection('mf_feature_flags').createIndex({ key: 1, branchId: 1 }, { unique: true });
    await d.collection('mf_rbac_overrides').createIndex({ scope: 1, scopeId: 1, role: 1, key: 1 }, { unique: true });
    await d.collection('mf_audit_logs').createIndex({ seq: 1 }, { unique: true });
    await d.collection('mf_sync_changes').createIndex({ seq: 1 }, { unique: true });
  },
};

export const manifest: ModuleManifest = {
  name: 'microfinance',
  version: '0.1.0',
  description: 'Ashar Alo microfinance: separate database, identity (aud mf), RBAC, branches, users, settings, flags (MF-1 skeleton)',
  featureFlag: {
    key: 'module.microfinance',
    default: false,
    description: 'Microfinance (Ashar Alo); blocked until legal approval',
    owner: 'field-api',
    lockedReason: 'Requires legal (MRA) approval: set microfinance.legalApproved first (FR-MF-001)',
  },
  dependsOn: [],
  // Howlader reserved keys stay as they were (no behaviour change); MF keys live in catalog.ts.
  permissions: [
    { key: 'microfinance.view', description: { en: 'RESERVED — not grantable', bn: 'সংরক্ষিত' }, defaults: {}, reserved: true },
    { key: 'microfinance.manage', description: { en: 'RESERVED — not grantable', bn: 'সংরক্ষিত' }, defaults: {}, reserved: true },
  ],
  settings: [
    { key: 'microfinance.legalApproved', type: 'bool', default: false },
    { key: 'microfinance.legalReference', type: 'string', default: '' },
  ],
  routes: microfinanceRoutes,
  // The migration itself creates indexes in the MF database through the MF connection; only its id is recorded in the shared changelog.
  migrations: [mfIndexes],
};
