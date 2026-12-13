import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeAny } from 'zod';
import type { Migration } from '../db/migrations.js';
import type { JobDef } from '../jobs/index.js';
import type { AuthUser, Role } from '../security/types.js';
import type { RequestMeta } from '../http/router.js';

export interface I18n {
  en: string;
  bn: string;
}

export interface PermissionDef {
  key: string;
  description: I18n;
  defaults: Partial<Record<Role, boolean>>;
  reserved?: boolean;
  /** Roles that never hold this key, whatever the overrides say (ADR-065: area managers never manage users, roles, flags or settings). */
  neverFor?: Role[];
}

/** 1.61.0 (FR-SET-004): units a setting value can be shown in (GET /settings/catalog `formatted`). */
export type SettingUnit = 'min' | 'h' | 'd' | 's' | 'm' | 'km' | 'km/h' | 'poisha' | 'count' | 'fraction';

export interface SettingDef {
  key: string; // namespaced, e.g. 'cash.limitMode'
  type: 'int' | 'number' | 'string' | 'bool' | 'enum' | 'json';
  default: unknown;
  enum?: string[];
  /**
   * 1.61.0 (FR-SET-004): what admins read instead of the raw key. `pnpm check:catalog` requires label, help and group
   * (bn + en) on every setting, and an optionLabels entry for every enum value.
   */
  label?: I18n;
  help?: I18n;
  /** One of SETTING_GROUPS (core/module/catalog.ts). */
  group?: string;
  unit?: SettingUnit;
  /** Shown bounds (the zod `schema` stays the validation). */
  min?: number;
  max?: number;
  optionLabels?: Record<string, I18n>;
  /** Value hidden in the catalog from callers without settings.manage. */
  sensitive?: boolean;
  /** No longer read; kept so old clients can still read it. */
  deprecated?: boolean;
  branchOverridable?: boolean;
  /** Included in /sync/pull settings for the mobile app. */
  exposeToApp?: boolean;
  description?: string;
  /**
   * For `json`: the shape every written value must have. Without it any JSON is accepted. For `int` / `number`: an
   * optional narrower schema (e.g. a range) used in place of the plain type check.
   */
  schema?: ZodTypeAny;
}

export interface SyncEntityDef {
  entity: string; // as in openapi SyncChange.entity
  /** Load current representations for ids in this user's scope; missing ids become deletes. */
  load: (ids: string[], user: AuthUser) => Promise<Map<string, Record<string, unknown>>>;
  /** Full snapshot for /sync/bootstrap, paged by opaque cursor. */
  snapshot?: (user: AuthUser, cursor: string | null, limit: number) => Promise<{ items: Record<string, unknown>[]; nextCursor: string | null }>;
}

export interface SyncMutationResult {
  entityId: string;
  /** true when the underlying write already existed (clientId / idempotency key replay). */
  replayed?: boolean;
  status?: string;
  /** Business conflict that is stored, not rejected (e.g. a collection in conflict). */
  /** 1.100.0: `resolutionHint` (stable code the app translates) and `notifiedAt` (when the office was alerted). */
  conflict?: { code: string; message?: I18n; resolutionHint?: string; notifiedAt?: string | null };
  /** Extra fields merged into the per-item push result. */
  extra?: Record<string, unknown>;
}

/**
 * One offline mutation kind accepted by POST /sync/push (FR-SYNC-002). The owning module validates the
 * payload with the same zod schema as its REST route; the sync module checks flag + permission first.
 */
export interface SyncMutationDef {
  entity: string; // as in openapi SyncMutation.entity
  /** Omit only for self-service actions the service itself restricts to the acting user. */
  permission?: string;
  apply: (user: AuthUser, payload: unknown, m: { mutationId: string; meta: RequestMeta }) => Promise<SyncMutationResult>;
}

/** 1.61.0 (FR-AUD-005): one audit action code a module writes, with what admins read (GET /audit/catalog). */
export interface AuditActionDef {
  action: string;
  label: I18n;
  /** One of AUDIT_GROUPS (core/module/catalog.ts). */
  group: string;
  /** The `entity` the entry names (user, customer, collection, …). */
  entity: string;
}

export interface InboxTypeDef {
  type: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  /** 1.62.0 (FR-INB-004): what admins read instead of the code; `pnpm check:catalog` requires it. */
  label?: I18n;
}

export interface NotificationTypeDef {
  type: string;
  critical?: boolean; // bypasses quiet hours (FR-NOT-004)
}

export interface ModuleManifest {
  name: string; // kebab-case, equals folder name
  version: string;
  core?: boolean; // core modules cannot be flagged off
  description: string;
  featureFlag?: { key: `module.${string}`; default: false; description: string; owner: string; reviewBy?: string; lockedReason?: string };
  dependsOn: string[];
  permissions: PermissionDef[];
  /** Fastify plugin mounted under /api/v1; routes declare full paths (a module may own several prefixes). */
  routes?: FastifyPluginAsync<RoutePluginOptions>;
  events?: { emits: string[]; consumes: string[] };
  jobs?: JobDef[];
  migrations?: Migration[];
  settings?: SettingDef[];
  /** 1.61.0 (FR-AUD-005): every audit action code this module records. `pnpm check:catalog` checks the source. */
  auditActions?: AuditActionDef[];
  syncEntities?: SyncEntityDef[];
  syncMutations?: SyncMutationDef[];
  inboxTypes?: InboxTypeDef[];
  notificationTypes?: NotificationTypeDef[];
  /** Called once at boot after all manifests validated: subscribe events, register ports/outbox handlers. */
  init?: () => Promise<void> | void;
}

export interface RoutePluginOptions {
  featureFlag?: string;
  moduleName: string;
}
