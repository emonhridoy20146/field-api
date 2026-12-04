import { AppError } from '../../core/errors/index.js';
import { ctx } from '../../core/context/index.js';
import { MF_FLAGS, MF_SETTINGS, type MfSettingDef } from './catalog.js';
import { recordAudit } from './audit.js';
import { MfCounter, MfFlagRow, MfSettingRow } from './models.js';

const def = (key: string) => MF_SETTINGS.find((s) => s.key === key);

export function validateValue(d: MfSettingDef, v: unknown): unknown {
  const bad = () => new AppError('VALIDATION_FAILED', { fields: [{ path: d.key, message: `expected ${d.type}` }] });
  switch (d.type) {
    case 'string': if (typeof v !== 'string') throw bad(); return v;
    case 'bool': if (typeof v !== 'boolean') throw bad(); return v;
    case 'int': if (!Number.isInteger(v) || (v as number) < 0) throw bad(); return v;
    case 'enum': if (typeof v !== 'string' || !d.enum?.includes(v)) throw bad(); return v;
    case 'list': if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw bad(); return v;
    default: if (v === null || typeof v !== 'object') throw bad(); return v;
  }
}

/** Effective value: branch override (if the key allows it and `branchId` is given) over org value over default. */
export async function settingValue<T>(key: string, branchId: string | null): Promise<T | undefined> {
  const d = def(key);
  if (!d) return undefined;
  const rows = await MfSettingRow().find({ key, branchId: { $in: [null, branchId] } }).lean();
  const b = d.branchOverridable && branchId ? rows.find((r) => r.branchId === branchId) : undefined;
  const o = rows.find((r) => r.branchId === null || r.branchId === undefined);
  return (b ? b.value : o ? o.value : d.default) as T;
}

export async function getSettings(opts: { appOnly: boolean }) {
  const rows = await MfSettingRow().find({}).lean();
  const values: Record<string, unknown> = {};
  for (const d of MF_SETTINGS) {
    if (opts.appOnly && !d.exposeToApp) continue;
    const r = rows.find((x) => x.key === d.key && (x.branchId ?? null) === null);
    values[d.key] = r ? r.value : d.default;
  }
  const branchOverrides = rows.filter((r) => r.branchId && (!opts.appOnly || def(r.key as string)?.exposeToApp)).map((r) => ({ branchId: r.branchId as string, key: r.key as string, value: r.value }));
  const v = await MfCounter().findById('settings_version').lean();
  return { values, branchOverrides, version: v?.value ?? 0 };
}

export async function patchSettings(actorId: string, b: { values?: Record<string, unknown>; branchOverrides?: { branchId: string; key: string; value: unknown }[]; reason?: string }, ifMatch: number | null) {
  const cur = await MfCounter().findById('settings_version').lean();
  if (ifMatch !== null && ifMatch !== (cur?.value ?? 0)) throw new AppError('PRECONDITION_FAILED');
  const S = MfSettingRow();
  const now = ctx().clock.now();
  const changes: { key: string; branchId: string | null; before: unknown; after: unknown }[] = [];
  const apply = async (key: string, branchId: string | null, raw: unknown) => {
    const d = def(key);
    if (!d) throw new AppError('VALIDATION_FAILED', { fields: [{ path: key, message: 'unknown setting' }] });
    if (branchId && !d.branchOverridable) throw new AppError('VALIDATION_FAILED', { fields: [{ path: key, message: 'not overridable per branch' }] });
    const value = validateValue(d, raw);
    const before = await settingValue(key, branchId);
    await S.updateOne({ key, branchId }, { $set: { value, updatedAt: now, updatedBy: actorId } }, { upsert: true });
    changes.push({ key, branchId, before, after: value });
  };
  for (const [k, v] of Object.entries(b.values ?? {})) await apply(k, null, v);
  for (const o of b.branchOverrides ?? []) await apply(o.key, o.branchId, o.value);
  if (changes.length) {
    await MfCounter().updateOne({ _id: 'settings_version' }, { $inc: { value: 1 } }, { upsert: true });
    await recordAudit({ actorId, action: 'mf.settings.updated', entity: 'settings', before: changes.map((c) => ({ key: c.key, branchId: c.branchId, value: c.before })), after: changes.map((c) => ({ key: c.key, branchId: c.branchId, value: c.after })), meta: { reason: b.reason ?? null } });
  }
  return getSettings({ appOnly: false });
}

/** Flag values for a branch: sub-flags default OFF; a global row, then the branch row, override. */
export async function flagsFor(branchId: string | null): Promise<Record<string, boolean>> {
  const rows = await MfFlagRow().find({ branchId: { $in: [null, branchId] } }).lean();
  const out: Record<string, boolean> = {};
  for (const k of MF_FLAGS) {
    const g = rows.find((r) => r.key === k && (r.branchId ?? null) === null);
    const b = branchId ? rows.find((r) => r.key === k && r.branchId === branchId) : undefined;
    out[k] = b ? !!b.enabled : g ? !!g.enabled : false;
  }
  return out;
}
export async function listFlags() {
  const rows = await MfFlagRow().find({}).lean();
  return { items: [...rows.map((r) => ({ key: r.key as string, enabled: !!r.enabled, branchId: (r.branchId ?? null) as string | null, updatedAt: r.updatedAt })), ...MF_FLAGS.filter((k) => !rows.some((r) => r.key === k && !r.branchId)).map((k) => ({ key: k as string, enabled: false, branchId: null, updatedAt: undefined }))] };
}
export async function setFlag(actorId: string, key: string, b: { enabled: boolean; branchId?: string; reason: string }) {
  if (!(MF_FLAGS as readonly string[]).includes(key)) throw new AppError('NOT_FOUND');
  const F = MfFlagRow();
  const branchId = b.branchId ?? null;
  const before = (await F.findOne({ key, branchId }).lean())?.enabled ?? false;
  await F.updateOne({ key, branchId }, { $set: { enabled: b.enabled, updatedAt: ctx().clock.now(), updatedBy: actorId } }, { upsert: true });
  await recordAudit({ actorId, action: 'mf.flag.set', entity: 'flag', entityId: key, before: { enabled: before, branchId }, after: { enabled: b.enabled, branchId }, meta: { reason: b.reason } });
  return { key, enabled: b.enabled, branchId, updatedAt: ctx().clock.now() };
}
