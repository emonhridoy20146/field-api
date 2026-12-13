import { z } from 'zod';

/** 1.95.0 (FR-SET-005, ADR-085): map provider settings. Shapes only. Moved to core in 1.97.0 so Ashar Alo (MF) can use them. */
export const MAP_PROVIDERS = ['osm', 'barikoi', 'google', 'maptiler', 'custom'] as const;
export type MapProviderId = (typeof MAP_PROVIDERS)[number];

const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .refine((u) => /^https:\/\/[^\s]+$/.test(u), 'https URL');

export const MAP_CLIENT_SCHEMA = z
  .object({
    provider: z.enum(MAP_PROVIDERS),
    /** Raster tile template with {z} {x} {y}, or a style.json URL; may contain {key}. Required for `custom`. */
    url: httpsUrl.optional(),
    attribution: z.string().trim().max(200).optional(),
    minZoom: z.number().int().min(0).max(22).optional(),
    maxZoom: z.number().int().min(1).max(22).optional(),
  })
  .strict()
  .refine((c) => c.provider !== 'custom' || !!c.url, { message: 'custom needs url', path: ['url'] })
  .refine((c) => !c.url || c.url.includes('style.json') || (c.url.includes('{z}') && c.url.includes('{x}') && c.url.includes('{y}')), { message: 'url must be a {z}/{x}/{y} tile template or a style.json URL', path: ['url'] })
  .refine((c) => c.minZoom === undefined || c.maxZoom === undefined || c.minZoom <= c.maxZoom, { message: 'minZoom above maxZoom', path: ['minZoom'] });

export const MAP_PROVIDERS_SCHEMA = z.object({ admin: MAP_CLIENT_SCHEMA, app: MAP_CLIENT_SCHEMA }).strict();

/** Key formats as the providers issue them (checked so a pasted wrong value is refused at once). */
export const MAP_KEY_PATTERNS: Record<Exclude<MapProviderId, 'osm'>, RegExp> = {
  google: /^AIza[0-9A-Za-z_-]{35}$/,
  maptiler: /^[A-Za-z0-9]{16,64}$/,
  barikoi: /^[A-Za-z0-9._:-]{8,128}$/,
  custom: /^[\x21-\x7e]{1,200}$/,
};

export const MAP_KEYS_SCHEMA = z
  .object({
    google: z.string().regex(MAP_KEY_PATTERNS.google, 'not a Google API key (AIza…)').optional(),
    maptiler: z.string().regex(MAP_KEY_PATTERNS.maptiler, 'not a MapTiler key').optional(),
    barikoi: z.string().regex(MAP_KEY_PATTERNS.barikoi, 'not a Barikoi key').optional(),
    custom: z.string().regex(MAP_KEY_PATTERNS.custom, 'printable, at most 200 characters').optional(),
  })
  .strict();

export const MAP_OFFLINE_SCHEMA = z
  .object({
    allowed: z.boolean(),
    maxAreaKm2: z.number().int().min(1).max(5000),
    maxZoom: z.number().int().min(10).max(18),
    // 1.101.0 (optional, defaults in core/maps): how much one saved area may hold, how fast it may be fetched, when to refresh it.
    maxTiles: z.number().int().min(100).max(200_000).optional(),
    maxRequestsPerSecond: z.number().int().min(1).max(20).optional(),
    refreshDays: z.number().int().min(1).max(365).optional(),
  })
  .strict();
