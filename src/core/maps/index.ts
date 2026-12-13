import { z } from 'zod';
import { ctx } from '../context/index.js';
import { AppError } from '../errors/index.js';
import { MAP_KEY_PATTERNS, MAP_PROVIDERS, type MapProviderId } from './schemas.js';

export * from './schemas.js';

/**
 * 1.95.0 (FR-SET-005, ADR-085): which map each client draws. 1.97.0: in core so Howlader (/maps/config) and Ashar Alo
 * (/mf/maps/config) resolve the same owner choice with the same code; MF imports only core (ADR-MF-002). The owner chooses per client in settings (`map.providers`,
 * keys in the sensitive `map.keys`); this resolves the choice into URLs a client can use. OpenStreetMap is always the
 * fallback: when a provider has no key, or a client cannot load it, the client draws OSM.
 */

interface ProviderInfo {
  /** Raster tile template ({z}/{x}/{y}, {key}) or null when the provider only serves vector styles. */
  tile: string | null;
  /** Vector style (MapLibre / Mapbox GL) or null. */
  style: string | null;
  attribution: string;
  maxZoom: number;
  needsKey: boolean;
  /** Whether the provider's terms allow saving areas for offline use (ADR-085). */
  offlineAllowed: boolean;
}

/** 1.101.0: what each provider's terms say about saving maps, shown next to the offline switch. Not legal advice; re-check the terms. */
export const OFFLINE_TERMS: Record<MapProviderId, { en: string; bn: string }> = {
  osm: { en: 'OpenStreetMap public tiles may not be bulk-downloaded or saved for offline use.', bn: 'ওপেনস্ট্রিটম্যাপের পাবলিক টাইল একসাথে নামানো বা অফলাইনে রাখা যাবে না।' },
  barikoi: { en: 'Barikoi serves vector maps; saving them offline needs a plan that allows it.', bn: 'বারিকই ভেক্টর ম্যাপ দেয়; অফলাইনে রাখতে সেই সুবিধাসহ প্ল্যান লাগবে।' },
  google: { en: 'Google Maps terms do not allow saving map tiles for offline use.', bn: 'গুগল ম্যাপের শর্তে টাইল অফলাইনে রাখা যায় না।' },
  maptiler: { en: 'MapTiler allows offline use only on plans that include it.', bn: 'ম্যাপটাইলার শুধু সেই সুবিধাসহ প্ল্যানে অফলাইন ব্যবহার দেয়।' },
  custom: { en: "Your own map server: follow its terms and keep the request rate low.", bn: 'নিজের ম্যাপ সার্ভার: তার শর্ত মানুন এবং কম হারে অনুরোধ পাঠান।' },
};
const OFFLINE_DEFAULTS = { maxTiles: 20_000, maxRequestsPerSecond: 2, refreshDays: 30 };

export const PROVIDERS: Record<MapProviderId, ProviderInfo> = {
  // Public OSM tiles: light use, attribution, no bulk or offline download (OSMF tile usage policy).
  osm: { tile: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', style: null, attribution: '© OpenStreetMap contributors', maxZoom: 19, needsKey: false, offlineAllowed: false },
  // Barikoi serves vector styles for Bangladesh; restrict the key to your origins in its dashboard.
  barikoi: { tile: null, style: 'https://map.barikoi.com/styles/osm-liberty/style.json?key={key}', attribution: '© Barikoi © OpenStreetMap contributors', maxZoom: 20, needsKey: true, offlineAllowed: false },
  // Google 2D tiles outside Google SDKs need the Map Tiles API and a session token; no offline use or caching.
  google: { tile: 'https://tile.googleapis.com/v1/2dtiles/{z}/{x}/{y}?session={session}&key={key}', style: null, attribution: 'Map data © Google', maxZoom: 22, needsKey: true, offlineAllowed: false },
  maptiler: { tile: 'https://api.maptiler.com/maps/streets-v2/256/{z}/{x}/{y}.png?key={key}', style: 'https://api.maptiler.com/maps/streets-v2/style.json?key={key}', attribution: '© MapTiler © OpenStreetMap contributors', maxZoom: 20, needsKey: true, offlineAllowed: false },
  // The owner's own server or another provider; offline only when the owner says its terms allow it (map.offline).
  custom: { tile: null, style: null, attribution: '', maxZoom: 19, needsKey: false, offlineAllowed: true },
};

type ClientChoice = { provider: MapProviderId; url?: string; attribution?: string; minZoom?: number; maxZoom?: number };
type FetchLike = (url: string, init: { method: string; signal?: AbortSignal; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json?: () => Promise<unknown> }>;

let fetcher: FetchLike = (url, init) => globalThis.fetch(url, init) as unknown as ReturnType<FetchLike>;
/** Tests replace the network. */
export function setMapFetch(f: FetchLike): void {
  fetcher = f;
}

const TIMEOUT_MS = 5_000;
const fill = (t: string, key: string, session = '') => t.replaceAll('{key}', encodeURIComponent(key)).replaceAll('{session}', encodeURIComponent(session));
const osmFallback = () => ({ provider: 'osm' as const, tileUrl: PROVIDERS.osm.tile, styleUrl: null, attribution: PROVIDERS.osm.attribution, minZoom: 0, maxZoom: PROVIDERS.osm.maxZoom });

// Google needs a session token for 2D tiles (one per process, about two weeks of validity; renewed after 12 h).
let googleSession: { key: string; token: string; until: number } | null = null;
async function googleSessionFor(key: string): Promise<string | null> {
  const t = performance.now();
  if (googleSession && googleSession.key === key && googleSession.until > t) return googleSession.token;
  try {
    const r = await fetcher(`https://tile.googleapis.com/v1/createSession?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify({ mapType: 'roadmap', language: 'en-US', region: 'BD' }),
    });
    if (!r.ok || !r.json) return null;
    const token = ((await r.json()) as { session?: unknown }).session;
    if (typeof token !== 'string') return null;
    googleSession = { key, token, until: t + 12 * 3_600_000 };
    return token;
  } catch {
    return null;
  }
}

/** Tests: forget the cached Google session. */
export function resetMapCaches(): void {
  googleSession = null;
}

export const mapConfigQuery = z.object({ client: z.enum(['web', 'app']) });

/** The owner's map settings (`map.providers`, `map.keys`, `map.offline`). */
export interface MapSettings {
  choices: { admin: ClientChoice; app: ClientChoice };
  keys: Record<string, string>;
  offline: { allowed: boolean; maxAreaKm2: number; maxZoom: number; maxTiles?: number; maxRequestsPerSecond?: number; refreshDays?: number };
}
const DEFAULT_SETTINGS: MapSettings = { choices: { admin: { provider: 'osm' }, app: { provider: 'osm' } }, keys: {}, offline: { allowed: false, maxAreaKm2: 100, maxZoom: 16 } };

// The settings module registers where the owner's choice is stored (core never imports a business module). Without a
// source (e.g. a test app without it) every client gets OpenStreetMap.
let source: () => Promise<Partial<MapSettings>> = async () => ({});
export function registerMapSettingsSource(fn: () => Promise<Partial<MapSettings>>): void {
  source = fn;
}
async function mapSettings(): Promise<MapSettings> {
  const s = await source();
  return { choices: s.choices ?? DEFAULT_SETTINGS.choices, keys: s.keys ?? DEFAULT_SETTINGS.keys, offline: s.offline ?? DEFAULT_SETTINGS.offline };
}

/** GET /maps/config and GET /mf/maps/config: the map one client should draw, its fallback and the offline rules. */
export async function mapConfig(client: 'web' | 'app') {
  const { choices, keys, offline } = await mapSettings();
  const c = client === 'web' ? choices.admin : choices.app;
  const info = PROVIDERS[c.provider] ?? PROVIDERS.osm;
  const key = keys[c.provider] ?? '';
  let problem: null | 'KEY_MISSING' | 'PROVIDER_UNAVAILABLE' = null;
  let resolved: { provider: MapProviderId; tileUrl: string | null; styleUrl: string | null; attribution: string; minZoom: number; maxZoom: number } = osmFallback();
  if (c.provider !== 'osm') {
    if (info.needsKey && !key) problem = 'KEY_MISSING';
    else {
      const custom = c.url ?? null;
      let tile = custom && !custom.includes('style.json') ? custom : info.tile;
      const style = custom && custom.includes('style.json') ? custom : custom ? null : info.style;
      let session = '';
      if (c.provider === 'google' && tile?.includes('{session}')) {
        session = (await googleSessionFor(key)) ?? '';
        if (!session) {
          problem = 'PROVIDER_UNAVAILABLE';
          tile = null;
        }
      }
      if (!problem && (tile || style))
        resolved = {
          provider: c.provider,
          tileUrl: tile ? fill(tile, key, session) : null,
          styleUrl: style ? fill(style, key) : null,
          attribution: c.attribution || info.attribution,
          minZoom: c.minZoom ?? 0,
          maxZoom: c.maxZoom ?? info.maxZoom,
        };
      else if (!problem) problem = 'PROVIDER_UNAVAILABLE';
    }
  } else resolved = { ...resolved, ...(c.url ? { tileUrl: c.url } : {}), ...(c.attribution ? { attribution: c.attribution } : {}), minZoom: c.minZoom ?? 0, maxZoom: c.maxZoom ?? PROVIDERS.osm.maxZoom };
  const offlineOk = offline.allowed && resolved.provider !== 'osm' && PROVIDERS[resolved.provider].offlineAllowed;
  return {
    client,
    configuredProvider: c.provider,
    ...resolved,
    problem,
    offline: {
      allowed: offlineOk,
      maxAreaKm2: offline.maxAreaKm2,
      maxZoom: Math.min(offline.maxZoom, resolved.maxZoom),
      // 1.101.0: the only URL that may be saved in bulk (the raster tile template), or null when saving is not allowed
      downloadUrl: offlineOk ? resolved.tileUrl : null,
      maxTiles: offline.maxTiles ?? OFFLINE_DEFAULTS.maxTiles,
      maxRequestsPerSecond: offline.maxRequestsPerSecond ?? OFFLINE_DEFAULTS.maxRequestsPerSecond,
      refreshDays: offline.refreshDays ?? OFFLINE_DEFAULTS.refreshDays,
      termsNote: OFFLINE_TERMS[resolved.provider],
    },
    fallback: osmFallback(),
  };
}

export const testKeySchema = z.object({ provider: z.enum(MAP_PROVIDERS), key: z.string().trim().max(200).optional(), url: z.string().trim().max(500).optional() }).strict();

/** Dhaka at zoom 12, the tile a test loads (x 3076, y 1768). */
const TEST_TILE = { z: 12, x: 3076, y: 1768 };

/**
 * POST /maps/test-key: loads one tile (or the style) of a provider server-side with a 5 s timeout, with the key given
 * or the stored one. The key is never echoed back or logged. Some providers restrict keys to browser origins; a
 * refusal here can then still work in the browser (the message says so).
 */
export async function testKey(input: z.infer<typeof testKeySchema>) {
  const { keys } = await mapSettings();
  const info = PROVIDERS[input.provider];
  const key = input.key ?? keys[input.provider] ?? '';
  if (input.provider !== 'osm' && input.provider !== 'custom' && key && !MAP_KEY_PATTERNS[input.provider].test(key)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'key', message: `not a ${input.provider} key` }] });
  if (info.needsKey && !key) return { ok: false, httpStatus: null, message: 'KEY_MISSING' };
  let url = input.url ?? (info.tile ?? info.style ?? '');
  if (input.provider === 'custom' && !input.url) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'url', message: 'custom needs url' }] });
  if (!/^https:\/\//.test(url)) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'url', message: 'https URL' }] });
  let session = '';
  if (url.includes('{session}')) {
    session = (await googleSessionFor(key)) ?? '';
    if (!session) return { ok: false, httpStatus: null, message: 'SESSION_REFUSED' };
  }
  url = fill(url, key, session).replace('{z}', String(TEST_TILE.z)).replace('{x}', String(TEST_TILE.x)).replace('{y}', String(TEST_TILE.y));
  try {
    const r = await fetcher(url, { method: 'GET', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'User-Agent': 'field-api map key check' } });
    return { ok: r.ok, httpStatus: r.status, message: r.ok ? 'OK' : r.status === 401 || r.status === 403 ? 'KEY_REFUSED' : 'PROVIDER_ERROR' };
  } catch (err) {
    ctx().logger.warn({ provider: input.provider, err: (err as Error).name }, 'map key test failed');
    return { ok: false, httpStatus: null, message: 'UNREACHABLE' };
  }
}
