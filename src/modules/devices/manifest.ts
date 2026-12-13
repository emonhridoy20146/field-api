import { z } from 'zod';
import type { ModuleManifest } from '../../core/module/types.js';
import { ROLES, type Role } from '../../core/security/types.js';
import { indexMigration } from '../../core/db/migrations.js';
import { registerDeviceRevokedCheck, registerLoginGuard } from '../auth/index.js';
import { deviceRoutes } from './routes.js';
import { deviceRevoked, loginGuard, onPrecisionReported } from './service.js';
import { ctx } from '../../core/context/index.js';

export const manifest: ModuleManifest = {
  name: 'devices',
  version: '1.0.0',
  description: 'Device binding, approval and remote unbind (FR-AUTH-007) [ADDED]',
  featureFlag: { key: 'module.devices', default: false, description: 'One active device per app user, except the roles in devices.multiDeviceRoles (ADR-069)', owner: 'field-api' },
  dependsOn: ['audit', 'users', 'flags', 'settings', 'auth'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'device.bound', entity: 'device', group: 'security', label: { en: 'Phone registered', bn: 'ফোন নিবন্ধন' } },
    { action: 'device.approved', entity: 'device', group: 'security', label: { en: 'Phone approved', bn: 'ফোন অনুমোদন' } },
    { action: 'device.unbound', entity: 'device', group: 'security', label: { en: 'Phone removed', bn: 'ফোন সরানো' } },
  ],
  permissions: [
    { key: 'device.manage', description: { en: 'View devices, revoke sessions, unbind device', bn: 'ডিভাইস ব্যবস্থাপনা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
  ],
  routes: deviceRoutes,
  events: { emits: ['device.bound', 'device.unbound', 'device.approval_requested'], consumes: ['auth.login', 'location.precision_reported'] },
  settings: [
    { key: 'devices.maxPerUser', label: { en: 'Phones per staff', bn: 'প্রতি স্টাফের ফোন' }, help: { en: 'How many phones one staff member may use at the same time.', bn: 'একজন স্টাফ একসাথে কয়টি ফোন ব্যবহার করতে পারবে।' }, group: 'security', unit: 'count', min: 1, type: 'int', default: 1, description: 'OD-10' },
    {
      key: 'devices.multiDeviceRoles', label: { en: 'Roles with several phones', bn: 'একাধিক ফোনের ভূমিকা' }, help: { en: 'These roles may use the staff app on several phones; everyone else is bound to one phone.', bn: 'এই ভূমিকাগুলো একাধিক ফোনে অ্যাপ চালাতে পারে; বাকিরা এক ফোনে আবদ্ধ।' }, group: 'security',
      type: 'json',
      default: ['super_admin'],
      description:
        'FR-AUTH-007 (1.51.0, ADR-069) roles that may use the staff app on several phones at once. Every other role, including roles added later, is device-bound in the app (devices.maxPerUser). Web logins are never bound.',
      schema: z.array(z.enum(ROLES as [Role, ...Role[]])).max(ROLES.length),
    },
    {
      key: 'devices.bindRoles', label: { en: 'Phone-bound roles (old)', bn: 'ফোনে আবদ্ধ ভূমিকা (পুরনো)' }, help: { en: 'No longer used; see Roles with several phones.', bn: 'আর ব্যবহার হয় না; একাধিক ফোনের ভূমিকা দেখুন।' }, group: 'security', deprecated: true,
      type: 'json',
      default: ['field_staff'],
      description: 'Deprecated in 1.51.0 (ADR-069): no longer read. Binding is every role not in devices.multiDeviceRoles. Kept only so old clients can still read it.',
    },
    {
      key: 'devices.reinstallHintIdleDays', label: { en: 'Reinstall hint after', bn: 'রিইনস্টল সংকেত' }, help: { en: 'Mark a new phone as a likely reinstall when the old phone was not seen for this many days. 0 = off.', bn: 'পুরনো ফোন এত দিন দেখা না গেলে নতুন ফোনকে সম্ভাব্য রিইনস্টল দেখানো হবে। ০ = বন্ধ।' }, group: 'security', unit: 'd', min: 0,
      type: 'int',
      default: 0,
      description:
        'FR-AUTH-007 (1.47.0) mark a pending device likelyReinstall when it reports the same model and Android version as the user\'s only active device and that device was not seen for this many days. 0 = off. Only a hint: an admin still approves.',
    },
  ],
  inboxTypes: [{ type: 'device.approval_requested', severity: 'medium', label: { en: 'New phone to approve', bn: 'নতুন ফোন অনুমোদন' } }],
  migrations: [
    indexMigration('20261115-0001-devices-indexes', [
      { collection: 'devices', key: { deviceId: 1 }, options: { unique: true } },
      { collection: 'devices', key: { userId: 1, status: 1 } },
      { collection: 'devices', key: { fcmToken: 1 }, options: { sparse: true } },
    ]),
    {
      // 1.79.0 (ADR-082): phones already unbound get an open revoked span from `unboundAt`. `unboundBy` stays unknown
      // (null), so those phones keep the old behaviour of binding again at the next login.
      id: '20261209-0001-devices-revoked-periods',
      up: async (d) =>
        void (await d.collection('devices').updateMany({ status: 'unbound', revokedPeriods: { $exists: false } }, [{ $set: { revokedPeriods: [{ from: { $ifNull: ['$unboundAt', '$updatedAt'] }, to: null }] } }])),
    },
  ],
  init() {
    registerLoginGuard(loginGuard);
    // 1.79.0 (FR-AUTH-011): a removed phone's token is refused on its next request, not only after a refresh.
    registerDeviceRevokedCheck(deviceRevoked);
    ctx().bus.on('location.precision_reported', onPrecisionReported);
  },
};
