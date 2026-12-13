import { Types } from 'mongoose';
import type { FastifyReply } from 'fastify';
import { AppError } from '../errors/index.js';
import { decodeCursor, encodeCursor } from './index.js';

/**
 * Audit 2026-12-13 (item 8): newest-first keyset paging for lists whose body is a bare array (it cannot take a
 * `nextCursor` field without breaking old clients). The next page and the "there is more" signal travel in headers:
 * `X-Next-Cursor` and `X-Truncated: true`. A client that sends nothing gets the first page as before, now with a signal.
 */
export function keysetFilter(field: string, cursor: string | undefined): Record<string, unknown> {
  const c = decodeCursor<{ at?: unknown; id?: unknown }>(cursor);
  if (!c) return {};
  if (typeof c.at !== 'string' || typeof c.id !== 'string' || Number.isNaN(Date.parse(c.at)) || !Types.ObjectId.isValid(c.id))
    throw new AppError('VALIDATION_FAILED', { fields: [{ path: 'cursor', message: 'Invalid cursor' }] });
  const at = new Date(c.at);
  return { $or: [{ [field]: { $lt: at } }, { [field]: at, _id: { $lt: new Types.ObjectId(c.id) } }] };
}

/** Rows fetched with limit + 1: the page, and the cursor of the next one (null when this was the last). */
export function keysetPage<T extends { _id: { toHexString(): string } }>(rows: T[], limit: number, field: keyof T): { page: T[]; next: string | null } {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const next = rows.length > limit && last ? encodeCursor({ at: (last[field] as unknown as Date).toISOString(), id: last._id.toHexString() }) : null;
  return { page, next };
}

export function pageHeaders(reply: FastifyReply, next: string | null): void {
  if (!next) return;
  reply.header('X-Next-Cursor', next);
  reply.header('X-Truncated', 'true');
}
