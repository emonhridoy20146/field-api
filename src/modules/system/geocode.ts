import { Schema, model } from 'mongoose';
import { z } from 'zod';
import { ctx } from '../../core/context/index.js';
import { AppError } from '../../core/errors/index.js';
import { inBangladesh } from '../../core/geo/index.js';
import { getSetting } from '../settings/index.js';

/**
 * 1.97.0 (FR-SET-006, ADR-088): reverse geocoding for pin suggestions. The phone or the admin panel asks "what is at
 * this point?" and the server asks Barikoi (strong on Bangladesh addresses) with the owner's key, which never leaves
 * the server. Off without a Barikoi key or when the owner turns `map.reverseGeocode` off: the answer then says
 * `available: false` and clients simply show no suggestion. Answers are cached by the point rounded to ~11 m for 30
 * days, so walking around one customer's house costs one call.
 */

const cacheSchema = new Schema(
  { _id: String, address: { type: Schema.Types.Mixed, default: null }, createdAt: { type: Date, required: true } },
  { collection: 'geocode_cache', versionKey: false },
);
export const GeocodeCacheModel = model('GeocodeCache', cacheSchema);

export const reverseQuery = z
  .object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) })
  .strict();

type FetchLike = (url: string, init: { method: string; signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
let fetcher: FetchLike = (url, init) => globalThis.fetch(url, init) as unknown as ReturnType<FetchLike>;
/** Tests replace the network. */
export function setGeocodeFetch(f: FetchLike): void {
  fetcher = f;
}

const TIMEOUT_MS = 5_000;
const CACHE_DAYS = 30;
const REVERSE_URL = 'https://barikoi.xyz/v2/api/search/reverse/geocode';

export interface Address {
  line: string | null;
  lineBn: string | null;
  area: string | null;
  city: string | null;
  district: string | null;
  postCode: string | null;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : typeof v === 'number' ? String(v) : null);

/** Barikoi's `place` → our shape. ASSUMPTION (field names per Barikoi's public docs): address, address_bn, area, city, district, postCode. */
export function addressOf(body: unknown): Address | null {
  const place = body && typeof body === 'object' ? (body as { place?: unknown }).place : null;
  if (!place || typeof place !== 'object') return null;
  const p = place as Record<string, unknown>;
  const a: Address = { line: text(p.address), lineBn: text(p.address_bn), area: text(p.area), city: text(p.city), district: text(p.district), postCode: text(p.postCode ?? p.post_code) };
  return Object.values(a).some((v) => v !== null) ? a : null;
}

const cacheKey = (lat: number, lng: number) => `r:${lat.toFixed(4)},${lng.toFixed(4)}`;

/** GET /geocode/reverse?lat&lng */
export async function reverseGeocode(q: z.infer<typeof reverseQuery>) {
  if (!inBangladesh({ lat: q.lat, lng: q.lng })) throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'lat', message: 'outside Bangladesh' }], rule: 'OUTSIDE_BANGLADESH' });
  const enabled = (await getSetting<boolean>('map.reverseGeocode')) ?? true;
  const key = ((await getSetting<Record<string, string>>('map.keys')) ?? {}).barikoi ?? '';
  if (!enabled || !key) return { available: false, provider: null, address: null, cached: false, problem: enabled ? 'KEY_MISSING' : 'TURNED_OFF' };

  const id = cacheKey(q.lat, q.lng);
  const hit = (await GeocodeCacheModel.findById(id).lean()) as { address: Address | null; createdAt: Date } | null;
  const now = ctx().clock.now();
  if (hit && now.getTime() - hit.createdAt.getTime() < CACHE_DAYS * 86_400_000) return { available: true, provider: 'barikoi', address: hit.address, cached: true, problem: null };

  const url = `${REVERSE_URL}?api_key=${encodeURIComponent(key)}&longitude=${q.lng}&latitude=${q.lat}&district=true&post_code=true&address=true&area=true&bangla=true`;
  try {
    const r = await fetcher(url, { method: 'GET', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'application/json' } });
    if (!r.ok) {
      // Never log the URL: it carries the key.
      ctx().logger.warn({ status: r.status }, 'reverse geocode refused');
      return { available: true, provider: 'barikoi', address: null, cached: false, problem: r.status === 401 || r.status === 403 ? 'KEY_REFUSED' : 'PROVIDER_ERROR' };
    }
    const address = addressOf(await r.json());
    await GeocodeCacheModel.updateOne({ _id: id }, { $set: { address, createdAt: now } }, { upsert: true });
    return { available: true, provider: 'barikoi', address, cached: false, problem: null };
  } catch (err) {
    ctx().logger.warn({ err: (err as Error).name }, 'reverse geocode failed');
    return { available: true, provider: 'barikoi', address: null, cached: false, problem: 'UNREACHABLE' };
  }
}
