import type { ModuleManifest } from '../../core/module/types.js';
import { ctx } from '../../core/context/index.js';
import { indexMigration } from '../../core/db/migrations.js';
import { authRoutes } from './routes.js';
import { resolveAuthUser, revokeAllForUser, wipeEndedGrace } from './service.js';

export const manifest: ModuleManifest = {
  name: 'auth',
  version: '1.0.0',
  core: true,
  description: 'Login, rotating refresh tokens, password change, sessions (FR-AUTH-*)',
  dependsOn: ['audit', 'users', 'rbac', 'flags', 'attendance', 'settings'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'auth.login', entity: 'user', group: 'security', label: { en: 'Signed in', bn: 'লগইন' } },
    { action: 'auth.login_failed', entity: 'user', group: 'security', label: { en: 'Sign-in failed', bn: 'লগইন ব্যর্থ' } },
    { action: 'auth.logout', entity: 'session', group: 'security', label: { en: 'Signed out', bn: 'লগআউট' } },
    { action: 'auth.refresh_reused', entity: 'session', group: 'security', label: { en: 'Old sign-in token reused', bn: 'পুরনো লগইন টোকেন আবার ব্যবহার' } },
    { action: 'auth.session_revoked', entity: 'session', group: 'security', label: { en: 'Session ended by admin', bn: 'অ্যাডমিন সেশন বন্ধ করেছেন' } },
    { action: 'auth.access_denied', entity: 'session', group: 'security', label: { en: 'Disabled account or removed phone tried to sign in again', bn: 'নিষ্ক্রিয় অ্যাকাউন্ট বা সরানো ফোন থেকে আবার লগইনের চেষ্টা' } },
    { action: 'auth.password_changed', entity: 'user', group: 'security', label: { en: 'Password changed', bn: 'পাসওয়ার্ড পরিবর্তন' } },
    { action: 'auth.tracking_token_issued', entity: 'user', group: 'security', label: { en: 'Tracking sign-in started', bn: 'ট্র্যাকিং লগইন শুরু' } },
    { action: 'auth.tracking_token_revoked', entity: 'user', group: 'security', label: { en: 'Tracking sign-in ended', bn: 'ট্র্যাকিং লগইন বন্ধ' } },
  ],
  permissions: [],
  settings: [
    {
      key: 'auth.ipLockFailures', label: { en: 'Failed logins before IP lock', bn: 'IP লকের আগে ভুল লগইন' }, help: { en: 'Failed logins from one network in 15 minutes before it is locked for 15 minutes. 0 = never.', bn: '১৫ মিনিটে এক নেটওয়ার্ক থেকে এতবার ভুল লগইন হলে ১৫ মিনিট লক। ০ = কখনো না।' }, group: 'security', unit: 'count', min: 0,
      type: 'int',
      default: 50,
      description:
        'FR-AUTH-005 failed logins from one IP in 15 min before that IP is locked for 15 min (0 = no IP lock). A known device or browser of the user still logs in (ADR-064). The account lock stays at 5.',
    },
  ],
  routes: authRoutes,
  events: { emits: ['auth.login', 'auth.login_failed', 'auth.session_revoked'], consumes: ['user.deactivated', 'user.password_reset'] },
  migrations: [
    indexMigration('20261115-0001-auth-indexes', [
      { collection: 'sessions', key: { refreshTokenHash: 1 }, options: { unique: true } },
      { collection: 'sessions', key: { previousTokenHashes: 1 } },
      { collection: 'sessions', key: { userId: 1, revokedAt: 1 } },
      { collection: 'sessions', key: { familyId: 1 } },
      { collection: 'sessions', key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } },
      { collection: 'login_attempts', key: { key: 1, at: -1 } },
      { collection: 'login_attempts', key: { at: 1 }, options: { expireAfterSeconds: 86400 } },
    ]),
    // 1.49.0 (ADR-067). Expired rows stay a week so the service can still answer TRACKING_TOKEN_EXPIRED.
    indexMigration('20261126-0001-tracking-tokens', [
      { collection: 'tracking_tokens', key: { tokenHash: 1 }, options: { unique: true } },
      { collection: 'tracking_tokens', key: { userId: 1, deviceId: 1, revokedAt: 1 } },
      { collection: 'tracking_tokens', key: { sessionId: 1 } },
      { collection: 'tracking_tokens', key: { deviceId: 1 } },
      { collection: 'tracking_tokens', key: { expiresAt: 1 }, options: { expireAfterSeconds: 7 * 86400 } },
    ]),
  ],
  // 1.86.0: a sealed successor is kept only for its 60 s grace, then deleted
  jobs: [{ name: 'auth.grace-wipe', schedule: '*/5 * * * *', handler: async () => void (await wipeEndedGrace()) }],
  init() {
    ctx().ports.loadAuthUser = resolveAuthUser;
    // FR-USER-002: deactivation revokes all sessions; an admin reset forces re-login everywhere.
    ctx().bus.on('user.deactivated', async (p) => void (await revokeAllForUser(p.userId as string, 'user_deactivated')));
    ctx().bus.on('user.password_reset', async (p) => void (await revokeAllForUser(p.userId as string, 'password_reset')));
  },
};
