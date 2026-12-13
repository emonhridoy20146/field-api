/**
 * 1.96.0: one explicit answer to "was this recorded at the customer's pin?", for collections and visits.
 * - no_location: the record has no point (no fix, permission off, off duty);
 * - no_pin: the customer had no pin to measure against;
 * - near: within the geofence AND the fix is accurate enough to say so;
 * - far: even the most favourable reading of the fix (distance minus accuracy) is outside the geofence;
 * - uncertain: the fix is too rough to tell.
 * Before, clients read "no far_from_pin flag" as near, which said "near" for a customer without a pin and for a fix
 * that was ±800 m. The far_from_pin flag itself is unchanged (it is the plain distance check of the moment).
 */
export type PinCheck = 'no_location' | 'no_pin' | 'near' | 'far' | 'uncertain';

export function pinCheck(hasPoint: boolean, distanceM: number | null | undefined, accuracyM: number | null | undefined, geofenceM: number): PinCheck {
  if (!hasPoint) return 'no_location';
  if (distanceM === null || distanceM === undefined || !Number.isFinite(distanceM)) return 'no_pin';
  const acc = typeof accuracyM === 'number' && Number.isFinite(accuracyM) && accuracyM >= 0 ? accuracyM : Infinity;
  if (distanceM - acc > geofenceM) return 'far';
  if (distanceM <= geofenceM && acc <= geofenceM) return 'near';
  return 'uncertain';
}
