import type { ModuleManifest } from '../../core/module/types.js';
import { indexMigration } from '../../core/db/migrations.js';
import { userRoutes } from './routes.js';
import { registerAuditActors, registerAuditTargets } from '../audit/index.js';
import { branchCodesOf, getUsers } from './service.js';

export const manifest: ModuleManifest = {
  name: 'users',
  version: '1.0.0',
  core: true,
  description: 'FOS users (FR-USER-*)',
  dependsOn: ['audit', 'branches'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'user.created', entity: 'user', group: 'users', label: { en: 'Staff added', bn: 'স্টাফ যোগ' } },
    { action: 'user.updated', entity: 'user', group: 'users', label: { en: 'Staff changed', bn: 'স্টাফ পরিবর্তন' } },
    { action: 'user.password_reset', entity: 'user', group: 'users', label: { en: 'Password reset', bn: 'পাসওয়ার্ড রিসেট' } },
    { action: 'user.activated', entity: 'user', group: 'users', label: { en: 'Staff activated', bn: 'স্টাফ সক্রিয়' } },
    { action: 'user.deactivated', entity: 'user', group: 'users', label: { en: 'Staff deactivated', bn: 'স্টাফ নিষ্ক্রিয়' } },
  ],
  permissions: [
    { key: 'user.view', description: { en: 'List/view users in scope', bn: 'ব্যবহারকারী দেখা' }, defaults: { super_admin: true, area_manager: true, branch_manager: true, viewer: true } },
    { key: 'user.manage', description: { en: 'Create/edit/deactivate users, reset password', bn: 'ব্যবহারকারী তৈরি/সম্পাদনা/নিষ্ক্রিয়' }, defaults: { super_admin: true }, neverFor: ['area_manager'] },
  ],
  routes: userRoutes,
  events: { emits: ['user.created', 'user.updated', 'user.deactivated', 'user.activated', 'user.password_reset'], consumes: [] },
  init() {
    // 1.61.0 (FR-AUD-005, FR-USER-004): audit entries name the user and show the actor's branch code.
    registerAuditTargets('user', async (ids) => {
      const users = await getUsers(ids);
      return new Map([...users].map(([id, u]) => [id, { name: u.name, code: u.employeeCode }]));
    });
    registerAuditActors(async (ids) => new Map([...(await branchCodesOf(ids))].map(([id, code]) => [id, { branchCode: code }])));
  },
  migrations: [
    indexMigration('20261115-0001-users-indexes', [
      { collection: 'users', key: { phone: 1 }, options: { unique: true } },
      { collection: 'users', key: { username: 1 }, options: { unique: true, sparse: true } },
      { collection: 'users', key: { employeeCode: 1 }, options: { unique: true } },
      { collection: 'users', key: { branchIds: 1, role: 1, active: 1 } },
    ]),
    {
      // 1.79.0 (ADR-082): users already deactivated get an open inactive span from their last change (best known time).
      id: '20261209-0001-users-inactive-periods',
      up: async (d) =>
        void (await d.collection('users').updateMany({ active: false, inactivePeriods: { $exists: false } }, [{ $set: { inactivePeriods: [{ from: { $ifNull: ['$updatedAt', '$$NOW'] }, to: null }] } }])),
    },
  ],
};
