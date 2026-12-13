import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { createTestApp, type TestApp } from '../helpers/app.js';
import { runMigrations } from '../../src/core/db/migrations.js';
import { manifest as auditManifest } from '../../src/modules/audit/manifest.js';
import { manifest as collectionsManifest } from '../../src/modules/collections/manifest.js';

// Audit 2026-12-13 (item 6): the default list orders of GET /collections and GET /audit have indexes; running twice is a no-op.
let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => t.close());

const keys = async (c: string) => (await mongoose.connection.db!.collection(c).indexes()).map((i) => JSON.stringify(i.key));

describe('list-order indexes (audit item 6)', () => {
  it('are created by the migrations, idempotently', async () => {
    const sets = [
      { module: 'audit', migrations: auditManifest.migrations ?? [] },
      { module: 'collections', migrations: collectionsManifest.migrations ?? [] },
    ];
    await runMigrations(sets);
    await runMigrations(sets);
    expect(await keys('collections')).toEqual(expect.arrayContaining([JSON.stringify({ branchId: 1, recordedAt: -1, _id: -1 }), JSON.stringify({ recordedAt: -1, _id: -1 })]));
    expect(await keys('audit_logs')).toEqual(expect.arrayContaining([JSON.stringify({ branchId: 1, seq: -1 }), JSON.stringify({ actorId: 1, seq: -1 })]));
  });
});
