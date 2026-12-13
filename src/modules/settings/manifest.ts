import type { ModuleManifest } from '../../core/module/types.js';
import { indexMigration } from '../../core/db/migrations.js';
import { settingsRoutes } from './routes.js';
import { defaultShiftSchema } from './domain/shift.js';
import { registerAuditSummary, registerAuditTargets } from '../audit/index.js';
import { definitions, describe, summarizeChange } from './service.js';

export const manifest: ModuleManifest = {
  name: 'settings',
  version: '1.0.0',
  core: true,
  description: 'Typed org/branch settings, holidays and shifts (FR-SET-*)',
  dependsOn: ['audit'],
  // 1.61.0 (FR-AUD-005): every audit action this module records, with what admins read.
  auditActions: [
    { action: 'settings.changed', entity: 'setting', group: 'system', label: { en: 'Setting changed', bn: 'সেটিং পরিবর্তন' } },
    { action: 'holiday.created', entity: 'holiday', group: 'attendance', label: { en: 'Holiday added', bn: 'ছুটি যোগ' } },
    { action: 'holiday.deleted', entity: 'holiday', group: 'attendance', label: { en: 'Holiday removed', bn: 'ছুটি মুছে ফেলা' } },
    { action: 'shift.created', entity: 'shift', group: 'attendance', label: { en: 'Shift added', bn: 'শিফট যোগ' } },
    { action: 'shift.updated', entity: 'shift', group: 'attendance', label: { en: 'Shift changed', bn: 'শিফট পরিবর্তন' } },
  ],
  permissions: [
    { key: 'settings.manage', description: { en: 'Org settings, duty hours, thresholds, holidays', bn: 'সেটিংস, ডিউটি সময়, ছুটি' }, defaults: { super_admin: true }, neverFor: ['area_manager'] },
  ],
  routes: settingsRoutes,
  events: { emits: ['settings.changed', 'holiday.changed'], consumes: [] },
  settings: [
    { key: 'app.minVersion', label: { en: 'Minimum app version', bn: 'সর্বনিম্ন অ্যাপ সংস্করণ' }, help: { en: 'Phones with an older staff app must update before they can sign in.', bn: 'এর চেয়ে পুরনো অ্যাপে লগইন করা যাবে না; আপডেট করতে হবে।' }, group: 'app', type: 'string', default: '1.0.0', description: 'FR-AUTH-009 version gate' },
    { key: 'app.latestVersion', label: { en: 'Latest app version', bn: 'সর্বশেষ অ্যাপ সংস্করণ' }, help: { en: 'The newest staff app; older phones are asked (not forced) to update.', bn: 'নতুন অ্যাপ সংস্করণ; পুরনো ফোনকে আপডেট করতে বলা হয় (বাধ্য নয়)।' }, group: 'app', type: 'string', default: '1.0.0' },
    { key: 'app.storeUrl', label: { en: 'App download link', bn: 'অ্যাপ ডাউনলোড লিংক' }, help: { en: 'Where the update button sends staff. Empty = no link.', bn: 'আপডেট বোতাম চাপলে এই লিংকে যাবে। খালি = লিংক নেই।' }, group: 'app', type: 'string', default: '' },
    { key: 'app.killSwitch', label: { en: 'Stop the staff app', bn: 'স্টাফ অ্যাপ বন্ধ' }, help: { en: 'On: every staff app stops working until it is turned off again. Emergency only.', bn: 'চালু থাকলে সব স্টাফ অ্যাপ বন্ধ থাকবে। শুধু জরুরি অবস্থায়।' }, group: 'app', type: 'bool', default: false },
    { key: 'privacy.noticeVersion', label: { en: 'Privacy notice version', bn: 'গোপনীয়তা নোটিশ সংস্করণ' }, help: { en: 'A new version asks every staff member to read and accept the privacy notice again.', bn: 'নতুন সংস্করণ দিলে সবাইকে আবার গোপনীয়তা নোটিশ মেনে নিতে হবে।' }, group: 'app', type: 'string', default: '2026-11-v1', exposeToApp: true },
    {
      key: 'map.tileProvider', label: { en: 'Map tiles', bn: 'ম্যাপ টাইল' }, help: { en: 'Which map service draws the maps in the app and admin panel.', bn: 'অ্যাপ ও অ্যাডমিন প্যানেলের ম্যাপ কোন সার্ভিস থেকে আসবে।' }, group: 'map',
      type: 'json',
      default: { id: 'osm-dev', urlTemplate: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '© OpenStreetMap contributors', maxZoom: 19, subdomains: [] },
      description: 'ADR-014 swappable tile provider; public OSM tiles are for development only',
      exposeToApp: true,
    },
    // Background location plugin choice (decision 2026-11-15: free now, paid switchable later from admin settings).
    // The paid plugin's licence key is bound to the app id and ships in the app build, never in this DB.
    { key: 'location.trackingProvider', label: { en: 'Location plugin', bn: 'লোকেশন প্লাগইন' }, help: { en: 'Which background location engine the staff app uses.', bn: 'স্টাফ অ্যাপ কোন ব্যাকগ্রাউন্ড লোকেশন ইঞ্জিন ব্যবহার করবে।' }, group: 'location', optionLabels: { free: { en: 'Free', bn: 'ফ্রি' }, paid: { en: 'Paid', bn: 'পেইড' } }, type: 'enum', enum: ['free', 'paid'], default: 'free', exposeToApp: true, description: 'Which background-location plugin the staff app uses' },
    { key: 'location.providerConfig', label: { en: 'Location plugin tuning', bn: 'লোকেশন প্লাগইন টিউনিং' }, help: { en: 'Advanced settings passed to the location plugin.', bn: 'লোকেশন প্লাগইনের উন্নত সেটিংস।' }, group: 'location', type: 'json', default: {}, exposeToApp: true, description: 'Non-secret provider tuning (distanceFilterM, intervalSec, …) passed to the app' },
    { key: 'attendance.defaultShift', label: { en: 'Default duty hours', bn: 'ডিফল্ট ডিউটি সময়' }, help: { en: 'Start, end, weekly off days, late grace and break limit for everyone without a named shift.', bn: 'যাদের আলাদা শিফট নেই তাদের শুরু, শেষ, সাপ্তাহিক ছুটি, দেরির ছাড় ও বিরতির সীমা।' }, group: 'attendance', type: 'json', default: { start: '09:00', end: '21:00', weeklyOff: [5], lateGraceMin: 15, maxBreakMin: 60, breakWindows: [] }, schema: defaultShiftSchema, branchOverridable: true, exposeToApp: true, description: 'FR-SET-003 duty hours of everyone without a named shift, org-wide or per branch: start, end, weekly off days (may be empty), late grace, break limit and weekly break windows (FR-ATT-010)' },
    { key: 'locale.default', label: { en: 'Default language', bn: 'ডিফল্ট ভাষা' }, help: { en: 'Language of the staff app before someone chooses their own.', bn: 'কেউ ভাষা না বাছলে অ্যাপ এই ভাষায় চলবে।' }, group: 'app', optionLabels: { bn: { en: 'Bangla', bn: 'বাংলা' }, en: { en: 'English', bn: 'ইংরেজি' } }, type: 'enum', enum: ['bn', 'en'], default: 'bn', exposeToApp: true },
  ],
  init() {
    // 1.61.0 (FR-AUD-005): audit entries name the setting and say what changed.
    registerAuditTargets('setting', async (ids) => {
      const defs = new Map(definitions().map((d) => [d.key, d]));
      return new Map(ids.flatMap((id) => (defs.get(id) ? [[id, { name: describe(defs.get(id)!).label, code: id }] as const] : [])));
    });
    registerAuditSummary('settings.changed', (e) => summarizeChange(e.entityId, e.before, e.after));
  },
  migrations: [
    indexMigration('20261115-0001-settings-indexes', [
      { collection: 'settings', key: { key: 1, scope: 1, branchId: 1 }, options: { unique: true } },
      { collection: 'holidays', key: { date: 1 } },
    ]),
  ],
};
