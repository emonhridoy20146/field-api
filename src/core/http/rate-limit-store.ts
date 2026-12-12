import { Schema, model } from 'mongoose';
import { ctx } from '../context/index.js';

/**
 * Rate-limit counters shared by every instance (NFR-SEC). @fastify/rate-limit counts in the memory of one process by
 * default; on a serverless host every function instance has its own memory and starts empty, so a limit of N per
 * minute was really N times the number of instances, and reset whenever an instance was replaced.
 *
 * Routes that declare their own limit (login, refresh, password change, location ingest, the ERP webhook) count in
 * MongoDB, one atomic update per request. Every other route keeps the per-instance counter of the global limit: a
 * database round trip on every request would cost more than that limit protects.
 */
const counterSchema = new Schema(
  { _id: String, count: { type: Number, default: 0 }, resetAt: { type: Date, required: true } },
  { collection: 'rate_limits', versionKey: false },
);
export const RateLimitModel = model('RateLimit', counterSchema);

type Result = { current: number; ttl: number };
type Callback = (err: Error | null, res: Result) => void;

/** One fixed window per key, counted in MongoDB. Never fails a request: when the database cannot answer, it lets it pass. */
export class MongoRateLimitStore {
  constructor(private readonly prefix: string) {}

  incr(key: string, cb: Callback, timeWindow: number): void {
    const now = ctx().clock.now();
    const fresh = new Date(now.getTime() + timeWindow);
    // A pipeline update: inside the window the count goes up, after it the window starts again. One atomic write.
    RateLimitModel.findOneAndUpdate(
      { _id: `${this.prefix}|${key}` },
      [
        {
          $set: {
            count: { $cond: [{ $gt: ['$resetAt', now] }, { $add: ['$count', 1] }, 1] },
            resetAt: { $cond: [{ $gt: ['$resetAt', now] }, '$resetAt', fresh] },
          },
        },
      ],
      { upsert: true, new: true, updatePipeline: true },
    )
      .lean()
      .then(
        (d) => cb(null, { current: d?.count ?? 1, ttl: Math.max(0, (d?.resetAt ?? fresh).getTime() - now.getTime()) }),
        (err: unknown) => {
          ctx().logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'rate limit store unavailable; request let through');
          cb(null, { current: 1, ttl: timeWindow });
        },
      );
  }

  read(key: string, cb: Callback): void {
    const now = ctx().clock.now().getTime();
    RateLimitModel.findById(`${this.prefix}|${key}`)
      .lean()
      .then(
        (d) => (d && d.resetAt.getTime() > now ? cb(null, { current: d.count, ttl: d.resetAt.getTime() - now }) : cb(null, { current: 0, ttl: 0 })),
        () => cb(null, { current: 0, ttl: 0 }),
      );
  }

  child(route: { routeInfo?: { method?: string | string[]; url?: string } }): MongoRateLimitStore {
    return new MongoRateLimitStore(`${String(route.routeInfo?.method ?? '')} ${route.routeInfo?.url ?? ''}`);
  }
}

/** The global limit: per instance, in memory (as before). Its `child` (a route with its own limit) counts in MongoDB. */
export class HybridRateLimitStore {
  private readonly hits = new Map<string, { current: number; startMs: number }>();

  incr(key: string, cb: Callback, timeWindow: number): void {
    const now = performance.now(); // per-process window: a monotonic clock is enough
    let e = this.hits.get(key);
    if (!e || e.startMs + timeWindow <= now) e = { current: 0, startMs: now };
    e.current += 1;
    // Insertion order is age: drop the oldest when the map is full.
    this.hits.delete(key);
    this.hits.set(key, e);
    if (this.hits.size > 5000) this.hits.delete(this.hits.keys().next().value as string);
    cb(null, { current: e.current, ttl: timeWindow - (now - e.startMs) });
  }

  read(key: string, cb: Callback, timeWindow: number): void {
    const now = performance.now(); // per-process window: a monotonic clock is enough
    const e = this.hits.get(key);
    if (!e || e.startMs + timeWindow <= now) cb(null, { current: 0, ttl: 0 });
    else cb(null, { current: e.current, ttl: timeWindow - (now - e.startMs) });
  }

  child(route: { routeInfo?: { method?: string | string[]; url?: string } }): MongoRateLimitStore {
    return new MongoRateLimitStore(`${String(route.routeInfo?.method ?? '')} ${route.routeInfo?.url ?? ''}`);
  }
}
