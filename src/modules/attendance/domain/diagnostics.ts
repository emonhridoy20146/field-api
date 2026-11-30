/**
 * FR-ATT-016 (1.57.0, ADR-075): why an attendance event has no photo or no location, as the admin sees it.
 * Pure functions over the stored event so the rules are unit-tested without a database.
 */

export type SelfieState = 'none_required' | 'attached' | 'pending_on_phone' | 'missing' | 'deleted';
export type GeoReason = 'permission_denied' | 'location_off' | 'timeout' | 'no_fix' | 'not_reported';

export interface StoredEventFacts {
  source?: string | null;
  geo?: unknown;
  geoUnavailableReason?: string | null;
  selfieMediaId?: string | null;
  selfieDeleted?: unknown;
  selfiePendingSince?: Date | null;
  flags?: string[] | null;
}

const isApp = (e: StoredEventFacts) => (e.source ?? 'app') === 'app';

/**
 * The photo of one event. Order matters: a photo that is here or was deleted by an admin wins over everything; system
 * (auto-close) and correction events never carry a photo, so nothing is required of them; a photo the phone announced
 * (`selfiePending`) is pending until linked; otherwise `no_selfie` (set at receipt from attendance.selfieEvents) is missing.
 */
export function selfieStateOf(e: StoredEventFacts): SelfieState {
  if (e.selfieDeleted) return 'deleted';
  if (e.selfieMediaId) return 'attached';
  if (!isApp(e)) return 'none_required';
  if (e.selfiePendingSince) return 'pending_on_phone';
  if ((e.flags ?? []).includes('no_selfie')) return 'missing';
  return 'none_required';
}

/**
 * Why there is no location. null when there is one or the event is not from the app (system / correction events never
 * have one by design). An app event without a stored reason was sent by an app that does not report one.
 */
export function geoReasonOf(e: StoredEventFacts): GeoReason | null {
  if (e.geo || !isApp(e)) return null;
  const r = e.geoUnavailableReason;
  return r === 'permission_denied' || r === 'location_off' || r === 'timeout' || r === 'no_fix' ? r : 'not_reported';
}

/** Has an announced photo waited long enough to alert the office? `hours` ≤ 0 never alerts. */
export function isSelfieUploadStuck(pendingSince: Date | null | undefined, now: Date, hours: number): boolean {
  if (!pendingSince || !(hours > 0)) return false;
  return now.getTime() - pendingSince.getTime() >= hours * 3_600_000;
}
