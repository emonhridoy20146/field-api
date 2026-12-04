import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { storage, URL_TTL_SEC } from '../../core/storage/index.js';
import type { MfActor } from './auth.js';
import { MfMedia } from './models.js';
import { hasAllBranches } from './rbac.js';

/** FR-MF-103: camera photos only (kinds below), presigned PUT under the `mf/` prefix, one row per owner + file. */
export const MF_MEDIA_KINDS = ['visit_photo', 'collection_photo', 'location_proof', 'refund_proof', 'selfie'] as const;
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const b64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64');
const bad = (path: string, message: string) => new AppError('VALIDATION_FAILED', { fields: [{ path, message }] });
const isOid = (id: string) => /^[0-9a-f]{24}$/i.test(id);

export async function mfUploadUrl(actor: MfActor, b: { kind: string; contentType: string; sizeBytes: number; sha256: string; capturedAt: string }, origin?: string) {
  if (!(MF_MEDIA_KINDS as readonly string[]).includes(b.kind)) throw bad('kind', 'unknown kind');
  if (!EXT[b.contentType]) throw bad('contentType', 'image/jpeg or image/webp');
  if (!Number.isInteger(b.sizeBytes) || b.sizeBytes < 1 || b.sizeBytes > 1_048_576) throw bad('sizeBytes', '1 byte to 1 MB');
  if (!/^[a-f0-9]{64}$/i.test(b.sha256)) throw bad('sha256', 'hex sha256');
  const captured = new Date(b.capturedAt);
  if (Number.isNaN(captured.getTime())) throw bad('capturedAt', 'ISO-8601 date-time');
  const sha = b.sha256.toLowerCase();
  const now = ctx().clock.now();
  const existing = await MfMedia().findOne({ ownerId: actor.id, sha256: sha, kind: b.kind });
  const doc =
    existing ??
    (await MfMedia().create({ ownerId: actor.id, branchId: actor.branchIds[0] ?? null, kind: b.kind, contentType: b.contentType, sizeBytes: b.sizeBytes, sha256: sha, key: `mf/${b.kind}/${actor.id}/${sha}.${EXT[b.contentType]}`, capturedAt: captured, createdAt: now }));
  const signed = await storage().presignPut(doc.key, doc.contentType, doc.sizeBytes, b64(sha), origin);
  return { mediaId: String(doc._id), url: doc.status === 'uploaded' ? '' : signed.url, headers: signed.headers ?? {}, expiresAt: new Date(now.getTime() + URL_TTL_SEC * 1000).toISOString() };
}

export async function mfConfirm(actor: MfActor, id: string) {
  if (!isOid(id)) throw new AppError('NOT_FOUND');
  const m = await MfMedia().findOne({ _id: id, ownerId: actor.id });
  if (!m) throw new AppError('NOT_FOUND');
  if (m.status === 'uploaded') return { id, status: 'uploaded' };
  const direct = (await storage().cloudUpload?.(m.key)) ?? null;
  if (!direct && !(await storage().exists(m.key))) throw new AppError('BUSINESS_RULE', { reason: 'NOT_UPLOADED' });
  m.status = 'uploaded';
  m.confirmedAt = ctx().clock.now();
  await m.save();
  if (direct) await storage().forgetCloudUpload?.(m.key).catch(() => undefined);
  return { id, status: 'uploaded' };
}

/** The owner, or anyone who is not field staff in the media's branch; anything else is 404. */
export async function mfSignedUrl(actor: MfActor, id: string, origin?: string) {
  if (!isOid(id)) throw new AppError('NOT_FOUND');
  const m = await MfMedia().findById(id).lean();
  const visible = m && (m.ownerId === actor.id || (actor.role !== 'mf_field_staff' && (hasAllBranches(actor.role) || actor.branchIds.includes(m.branchId as string))));
  if (!m || !visible || m.status !== 'uploaded') throw new AppError('NOT_FOUND');
  return { url: await storage().presignGet(m.key, origin), expiresAt: new Date(ctx().clock.now().getTime() + URL_TTL_SEC * 1000).toISOString() };
}

/** A media id the actor uploaded (used before a visit, a collection or a pin names it). */
export async function ownsMedia(actor: MfActor, id?: string): Promise<boolean> {
  return !id || (isOid(id) && !!(await MfMedia().exists({ _id: id, ownerId: actor.id })));
}
