import type { ModuleManifest } from '../../core/module/types.js';
import { ctx } from '../../core/context/index.js';
import { indexMigration } from '../../core/db/migrations.js';
import { registerOutboxHandler } from '../../core/events/outbox.js';
import type { AuthUser } from '../../core/security/types.js';
import { CONSUMED_EVENTS, subscribe } from './events.js';
import { notificationRoutes } from './routes.js';
import { syncMutations } from './sync.js';
import * as s from './service.js';
import { installPushSenderFromConfig, pushProvider } from './push.js';

const loader = (get: (u: AuthUser, id: string) => Promise<Record<string, unknown>>) => async (ids: string[], user: AuthUser) => {
  const out = new Map<string, Record<string, unknown>>();
  for (const id of ids) await get(user, id).then((v) => out.set(id, v), () => undefined);
  return out;
};

export const manifest: ModuleManifest = {
  name: 'notifications',
  version: '1.0.0',
  description: 'Notification center, push with quiet hours, broadcasts (FR-NOT-001..005)',
  featureFlag: { key: 'module.notifications', default: false, description: 'Notifications and announcements', owner: 'field-api' },
  dependsOn: ['audit', 'settings', 'users', 'devices', 'rbac'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'broadcast.sent', entity: 'broadcast', group: 'system', label: { en: 'Notice sent', bn: 'নোটিশ পাঠানো' } },
  ],
  permissions: [{ key: 'notification.broadcast', description: { en: 'Send announcements to staff in scope', bn: 'কর্মীদের ঘোষণা পাঠানো' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } }],
  routes: notificationRoutes,
  events: { emits: [], consumes: CONSUMED_EVENTS },
  settings: [{ key: 'notifications.quietHours', label: { en: 'Quiet hours', bn: 'নীরব সময়' }, help: { en: 'No push messages in this time, except urgent ones.', bn: 'এই সময়ে জরুরি ছাড়া কোনো নোটিফিকেশন যাবে না।' }, group: 'notifications', type: 'json', default: { start: '21:00', end: '08:00' }, exposeToApp: true, description: 'FR-NOT-004 no push in this Dhaka window except critical types' }],
  notificationTypes: [{ type: 'announcement' }, { type: 'tag.review' }, { type: 'location.proposal.decided' }, { type: 'leave.requested' }],
  syncEntities: [
    { entity: 'notification', load: loader(s.get) },
    // 1.93.0: senders in scope load them too, and a fresh phone gets the last 60 days
    { entity: 'broadcast', load: loader(s.getBroadcastFor), snapshot: async (user, cursor, limit) => s.broadcastSnapshot(user, cursor, limit) },
  ],
  syncMutations,
  migrations: [
    indexMigration('20261115-0001-notifications-indexes', [
      { collection: 'notifications', key: { userId: 1, _id: -1 } },
      { collection: 'notifications', key: { userId: 1, readAt: 1 } },
      { collection: 'notifications', key: { createdAt: 1 }, options: { expireAfterSeconds: 90 * 86_400 } },
      { collection: 'broadcasts', key: { recipientIds: 1, _id: -1 } },
    ]),
    // 1.87.0 (C4): a broadcast sent again with the same clientId is the same broadcast (works without it, see createBroadcast)
    indexMigration('20261213-0001-broadcast-client-id', [{ collection: 'broadcasts', key: { createdBy: 1, clientId: 1 }, options: { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } } }]),
  ],
  init() {
    installPushSenderFromConfig();
    // C4: pushes of long lists and pushes that could not be delivered
    registerOutboxHandler(s.OUTBOX_PUSH, s.handlePushJob);
    ctx().ports.pushProvider = pushProvider;
    subscribe();
  },
};
