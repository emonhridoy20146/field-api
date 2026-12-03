import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * 1.61.0 (NFR-PERF-005): a weak ETag over the answer. A client that sends the same tag in `If-None-Match` gets 304 with
 * no body (the route returns `undefined`). `basis` picks the part of the body that matters, so values that move on
 * every call (`serverTime`, `generatedAt`) do not defeat the tag. `Cache-Control: private, no-cache`: browsers and
 * phones keep the copy but always ask first; no shared cache keeps it (the answer depends on the caller's scope).
 */
export function conditional<T>(req: FastifyRequest, reply: FastifyReply, body: T, basis: (b: T) => unknown = (b) => b): T | undefined {
  const tag = `W/"${createHash('sha1').update(JSON.stringify(basis(body)) ?? '').digest('base64url').slice(0, 27)}"`;
  reply.header('ETag', tag);
  reply.header('Cache-Control', 'private, no-cache');
  const sent = req.headers['if-none-match'];
  if (typeof sent === 'string' && sent.split(',').some((t) => t.trim() === tag || t.trim() === '*')) {
    reply.code(304);
    return undefined;
  }
  return body;
}
