import { afterEach, describe, expect, it } from 'vitest';
import { mapConfig, registerMapSettingsSource, resetMapCaches } from '../index.js';

// 1.97.0: core/maps resolves the owner's map choice for Howlader and Ashar Alo alike, from a registered source.
afterEach(() => {
  registerMapSettingsSource(async () => ({}));
  resetMapCaches();
});

describe('core/maps mapConfig', () => {
  it('without a settings source every client gets OpenStreetMap', async () => {
    const c = await mapConfig('app');
    expect(c).toMatchObject({ client: 'app', configuredProvider: 'osm', provider: 'osm', problem: null });
    expect(c.tileUrl).toContain('tile.openstreetmap.org');
    expect(c.fallback.provider).toBe('osm');
  });

  it('reads the registered source: per-client choice, key filled in, missing key falls back', async () => {
    registerMapSettingsSource(async () => ({ choices: { admin: { provider: 'maptiler' }, app: { provider: 'barikoi' } }, keys: { maptiler: 'abcdefghijklmnop1234' } }));
    const web = await mapConfig('web');
    expect(web).toMatchObject({ provider: 'maptiler', problem: null });
    expect(web.tileUrl).toContain('key=abcdefghijklmnop1234');
    const app = await mapConfig('app');
    expect(app).toMatchObject({ configuredProvider: 'barikoi', provider: 'osm', problem: 'KEY_MISSING' });
  });
});
