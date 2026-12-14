import { z } from 'zod';
import type { ModuleManifest } from '../../core/module/types.js';
import { indexMigration, type Migration } from '../../core/db/migrations.js';
import { locationRoutes } from './routes.js';
import { DEFAULT_SAMPLING, summarizeNightly, watchdog } from './service.js';
import { onSyncDeviceState, trackingMinutes } from './tracking.js';
import { registerDayTrackingSource } from '../attendance/index.js';
import { ctx } from '../../core/context/index.js';

/** Time-series collection for raw points (06-data-model §5); retention is adjusted nightly from the setting. */
const createPoints: Migration = {
  id: '20261115-0001-location-points-timeseries',
  async up(d) {
    const exists = await d.listCollections({ name: 'location_points' }).hasNext();
    if (!exists) await d.createCollection('location_points', { timeseries: { timeField: 'recordedAt', metaField: 'meta', granularity: 'seconds' }, expireAfterSeconds: 90 * 86_400 });
    await d.collection('location_points').createIndex({ 'meta.userId': 1, recordedAt: 1 });
  },
};

export const manifest: ModuleManifest = {
  name: 'location',
  version: '1.0.0',
  description: 'Duty-hours location: ingest with filters, tracking token, heartbeat, latest map, route history, stops, daily summary, device state events, tracking watchdog and gaps (FR-LOC-001..018)',
  featureFlag: { key: 'module.location', default: false, description: 'Duty-hours location tracking', owner: 'field-api' },
  dependsOn: ['settings', 'users', 'rbac', 'attendance', 'customers', 'visits', 'collections', 'auth', 'devices'],
  permissions: [
    { key: 'location.view', description: { en: 'Latest location map', bn: 'সর্বশেষ অবস্থানের ম্যাপ' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
    { key: 'location.history.view', description: { en: 'Route history and stops', bn: 'রুটের ইতিহাস ও বিরতি' }, defaults: { super_admin: true, area_manager: true, branch_manager: true } },
  ],
  routes: locationRoutes,
  events: { emits: ['location.precision_reported', 'location.mock_detected', 'location.tracking_incident_opened', 'location.tracking_incident_resolved', 'location.tracking_wake'], consumes: ['sync.device_state_reported'] },
  settings: [
    { key: 'location.sampling', label: { en: 'Location sampling', bn: 'লোকেশন নেওয়ার হার' }, help: { en: 'How often the app records a position when moving, slow and still.', bn: 'চলমান, ধীর ও স্থির অবস্থায় অ্যাপ কত ঘন ঘন অবস্থান নেয়।' }, group: 'location', type: 'json', default: DEFAULT_SAMPLING, branchOverridable: true, exposeToApp: true, description: 'FR-LOC-002 sampling intervals sent to the app' },
    { key: 'location.trackDuringBreak', label: { en: 'Track during breaks', bn: 'বিরতিতে ট্র্যাকিং' }, help: { en: 'On: positions are also recorded during breaks.', bn: 'চালু থাকলে বিরতিতেও অবস্থান রেকর্ড হয়।' }, group: 'location', type: 'bool', default: false, branchOverridable: true, exposeToApp: true, description: 'OD-05: accept points during breaks (default paused)' },
    { key: 'location.maxAccuracyM', label: { en: 'Route accuracy limit', bn: 'রুটের নির্ভুলতার সীমা' }, help: { en: 'Positions less accurate than this are shown on the live map only, not on the route.', bn: 'এর চেয়ে কম নির্ভুল অবস্থান শুধু লাইভ ম্যাপে, রুটে নয়।' }, group: 'location', unit: 'm', min: 1, type: 'int', default: 50, exposeToApp: true, description: 'FR-LOC-003 points less accurate than this are kept for the live map only (flagged lowAccuracy), not the route (ADR-041)' },
    { key: 'location.maxSpeedKmh', label: { en: 'Fastest believable speed', bn: 'সর্বোচ্চ বিশ্বাসযোগ্য গতি' }, help: { en: 'Positions implying a faster speed are dropped.', bn: 'এর চেয়ে বেশি গতির অবস্থান বাদ দেওয়া হয়।' }, group: 'location', unit: 'km/h', min: 1, type: 'int', default: 120, description: 'FR-LOC-003 discard points implying more than this speed' },
    { key: 'location.retentionDays', label: { en: 'Keep raw positions for', bn: 'কাঁচা অবস্থান রাখা হয়' }, help: { en: 'Raw location points older than this are deleted.', bn: 'এর চেয়ে পুরনো অবস্থান মুছে ফেলা হয়।' }, group: 'location', unit: 'd', min: 7, max: 730, type: 'int', default: 90, description: 'FR-LOC-009 raw point retention (7–730 days)' },
    { key: 'location.gapMin', label: { en: 'Gap after', bn: 'ফাঁক ধরা হয়' }, help: { en: 'No position for longer than this is shown as a gap in the route.', bn: 'এর বেশি সময় অবস্থান না এলে রুটে ফাঁক দেখানো হয়।' }, group: 'location', unit: 'min', min: 1, type: 'int', default: 10, description: 'No point for longer than this is shown as a gap' },
    { key: 'location.trackingTokenTtlHours', label: { en: 'Tracking sign-in lasts', bn: 'ট্র্যাকিং লগইনের মেয়াদ' }, help: { en: 'How long the background location service stays signed in.', bn: 'ব্যাকগ্রাউন্ড লোকেশন সার্ভিস কতক্ষণ লগইন থাকে।' }, group: 'location', unit: 'h', min: 1, max: 168, type: 'int', default: 24, description: 'FR-LOC-013 (1.49.0, ADR-067) lifetime of the tracking token of the native location service, 1–168 hours' },
    { key: 'location.lostAfterMin', label: { en: 'Lost after (old)', bn: 'হারানো (পুরনো)' }, help: { en: 'No longer used; see Silent tracking alert after.', bn: 'আর ব্যবহার হয় না; নীরব ট্র্যাকিং সতর্কতা দেখুন।' }, group: 'location', unit: 'min', deprecated: true, type: 'int', default: 30, description: 'Deprecated in 1.58.0 (ADR-076): no longer read; the watchdog uses tracking.silentAlertMin. Kept so old clients can still read it.' },
    { key: 'tracking.silentAlertMin', label: { en: 'Silent tracking alert after', bn: 'নীরব ট্র্যাকিং সতর্কতা' }, help: { en: 'On duty and nothing heard from the phone for this long: the office is alerted.', bn: 'ডিউটিতে থাকা অবস্থায় এতক্ষণ ফোন থেকে কিছু না এলে অফিসকে জানানো হয়।' }, group: 'location', unit: 'min', min: 1, type: 'int', default: 15, branchOverridable: true, description: 'FR-LOC-015/017 (1.58.0) on duty, not on a break, and no point, heartbeat or state event for this many minutes → tracking_lost incident', schema: z.number().int().min(5).max(240) },
    { key: 'tracking.gpsOffAlertMin', label: { en: 'GPS off alert after', bn: 'GPS বন্ধ সতর্কতা' }, help: { en: 'GPS off or location permission denied on duty for this long: the office is alerted.', bn: 'ডিউটিতে এতক্ষণ GPS বন্ধ বা অনুমতি না থাকলে অফিসকে জানানো হয়।' }, group: 'location', unit: 'min', min: 1, type: 'int', default: 5, branchOverridable: true, description: 'FR-LOC-015/017 (1.58.0) GPS off or location permission denied for this many minutes on duty → gps_off incident', schema: z.number().int().min(1).max(120) },
    { key: 'tracking.requireLocationForActions', label: { en: 'Location needed for work', bn: 'কাজে লোকেশন লাগবে' }, help: { en: 'On: the app needs GPS before a visit, collection, promise or prospect.', bn: 'চালু থাকলে ভিজিট, কালেকশন, প্রতিশ্রুতি বা প্রসপেক্টের আগে GPS লাগবে।' }, group: 'location', type: 'bool', default: true, branchOverridable: true, exposeToApp: true, description: 'FR-LOC-018 (1.58.0) the staff app requires a location (GPS on, permission granted) before a visit, collection, promise or prospect. The server never refuses one without location (ADR-018); it flags it no_location.' },
    { key: 'tracking.minAppVersion', label: { en: 'Tracking needs app version', bn: 'ট্র্যাকিংয়ের অ্যাপ সংস্করণ' }, help: { en: 'Staff on an older app are shown as old app on the tracking screen. Empty = off.', bn: 'এর চেয়ে পুরনো অ্যাপ ট্র্যাকিং স্ক্রিনে পুরনো অ্যাপ দেখাবে। খালি = বন্ধ।' }, group: 'location', type: 'string', default: '', exposeToApp: true, description: 'FR-LOC-015 (1.58.0) staff on an older app version show tracking state old_app. Empty = off.' },
    { key: 'stops.radiusM', label: { en: 'Stop radius', bn: 'থামার ব্যাসার্ধ' }, help: { en: 'Staying within this distance counts as one stop.', bn: 'এই দূরত্বের মধ্যে থাকলে একটি থামা ধরা হয়।' }, group: 'location', unit: 'm', min: 1, type: 'int', default: 60, branchOverridable: true, exposeToApp: true, description: 'FR-LOC-008 stop radius' },
    { key: 'stops.minDwellMin', label: { en: 'Shortest stop', bn: 'সবচেয়ে ছোট থামা' }, help: { en: 'A stop must last at least this long.', bn: 'একটি থামা অন্তত এতক্ষণ হতে হবে।' }, group: 'location', unit: 'min', min: 1, type: 'int', default: 5, branchOverridable: true, exposeToApp: true, description: 'FR-LOC-008 minimum dwell' },
  ],
  jobs: [
    // C3: every 5 minutes from 01:00 to 06:55 (as late as the old 6-hour catch-up); each call continues the day where the last one stopped
    { name: 'location.summarize', schedule: '*/5 1-6 * * *', catchUpMin: 10, heavy: true, handler: async (opts) => void (await summarizeNightly(opts)) },
    // 1.58.0 (FR-LOC-017): every 3 minutes; stateless, so the serverless cron catch-up (1.45.0) just runs it late.
    { name: 'location.watchdog', schedule: '*/3 * * * *', handler: async () => void (await watchdog()) },
  ],
  inboxTypes: [
    { type: 'location.mock', severity: 'high', label: { en: 'Fake GPS', bn: 'নকল GPS' } },
    { type: 'location.tracking_lost', severity: 'medium', label: { en: 'Tracking stopped', bn: 'ট্র্যাকিং বন্ধ' } }, // before 1.58.0; existing items stay readable
    { type: 'tracking.lost', severity: 'medium', label: { en: 'No location on duty', bn: 'ডিউটিতে লোকেশন নেই' } },
    { type: 'tracking.gps_off', severity: 'medium', label: { en: 'GPS off on duty', bn: 'ডিউটিতে GPS বন্ধ' } },
  ],
  // 1.58.0: the staff member is told on duty even inside quiet hours.
  notificationTypes: [{ type: 'tracking.alert', critical: true }],
  migrations: [
    createPoints,
    indexMigration('20261115-0002-location-indexes', [
      { collection: 'location_latest', key: { branchId: 1 } },
      { collection: 'location_heartbeats', key: { userId: 1, at: -1 } },
      { collection: 'location_heartbeats', key: { at: 1 }, options: { expireAfterSeconds: 30 * 86_400 } },
      { collection: 'location_stops', key: { userId: 1, businessDate: 1 } },
      { collection: 'location_stops', key: { end: 1 }, options: { expireAfterSeconds: 365 * 86_400 } },
      { collection: 'location_daily_summaries', key: { userId: 1, businessDate: 1 }, options: { unique: true } },
      { collection: 'location_daily_summaries', key: { day: 1 }, options: { expireAfterSeconds: 730 * 86_400 } },
    ]),
    indexMigration('20261130-0001-tracking-indexes', [
      { collection: 'location_state_events', key: { userId: 1, at: 1 } },
      { collection: 'location_state_events', key: { at: 1 }, options: { expireAfterSeconds: 90 * 86_400 } },
      { collection: 'tracking_incidents', key: { userId: 1, kind: 1 }, options: { unique: true, partialFilterExpression: { open: true }, name: 'one_open_incident_per_kind' } },
      { collection: 'tracking_incidents', key: { userId: 1, businessDate: 1 } },
      { collection: 'tracking_incidents', key: { openedAt: 1 }, options: { expireAfterSeconds: 365 * 86_400 } },
      { collection: 'tracking_gaps', key: { userId: 1, businessDate: 1 }, options: { unique: true } },
      { collection: 'tracking_gaps', key: { day: 1 }, options: { expireAfterSeconds: 730 * 86_400 } },
    ]),
  ],
  init() {
    // AttendanceDay.gpsOffMin / silentMin (FR-LOC-016) without attendance depending on location.
    registerDayTrackingSource(trackingMinutes);
    ctx().bus.on('sync.device_state_reported', onSyncDeviceState);
  },
};
