import { describe, expect, it } from 'vitest';
import { geoReasonOf, isSelfieUploadStuck, selfieStateOf } from '../domain/diagnostics.js';

describe('selfieStateOf (FR-ATT-016)', () => {
  const since = new Date('2026-11-15T04:00:00Z');

  it('a photo that is here or was deleted wins over everything', () => {
    expect(selfieStateOf({ selfieMediaId: 'm1', selfiePendingSince: since, flags: ['no_selfie'] })).toBe('attached');
    expect(selfieStateOf({ selfieDeleted: { at: since }, selfieMediaId: null, selfiePendingSince: since })).toBe('deleted');
    expect(selfieStateOf({ selfieDeleted: { at: since }, source: 'system' })).toBe('deleted');
  });

  it('system and correction events never need a photo', () => {
    expect(selfieStateOf({ source: 'system', flags: ['auto_closed'] })).toBe('none_required');
    expect(selfieStateOf({ source: 'correction', flags: ['no_selfie'] })).toBe('none_required');
  });

  it('announced photo is pending (even with no_selfie), otherwise no_selfie is missing', () => {
    expect(selfieStateOf({ source: 'app', selfiePendingSince: since, flags: ['no_selfie'] })).toBe('pending_on_phone');
    expect(selfieStateOf({ source: 'app', selfiePendingSince: since, flags: ['no_selfie', 'selfie_upload_stuck'] })).toBe('pending_on_phone');
    expect(selfieStateOf({ source: 'app', flags: ['no_selfie'] })).toBe('missing');
    expect(selfieStateOf({ flags: ['no_selfie'] })).toBe('missing'); // events before source existed are app events
  });

  it('no photo and none required (a break by default)', () => {
    expect(selfieStateOf({ source: 'app', flags: [] })).toBe('none_required');
    expect(selfieStateOf({})).toBe('none_required');
  });
});

describe('geoReasonOf (FR-ATT-016)', () => {
  const geo = { lat: 22.7, lng: 90.37, accuracyM: 8 };

  it('null with a location or for system / correction events', () => {
    expect(geoReasonOf({ geo, geoUnavailableReason: 'timeout' })).toBeNull();
    expect(geoReasonOf({ source: 'system', geo: null })).toBeNull();
    expect(geoReasonOf({ source: 'correction', geo: null })).toBeNull();
  });

  it('the reason the app sent, or not_reported when it sent none', () => {
    for (const r of ['permission_denied', 'location_off', 'timeout', 'no_fix'] as const) expect(geoReasonOf({ source: 'app', geo: null, geoUnavailableReason: r })).toBe(r);
    expect(geoReasonOf({ source: 'app', geo: null, geoUnavailableReason: null })).toBe('not_reported');
    expect(geoReasonOf({ geo: null })).toBe('not_reported');
    expect(geoReasonOf({ geo: null, geoUnavailableReason: 'something_else' })).toBe('not_reported');
  });
});

describe('isSelfieUploadStuck (FR-ATT-016)', () => {
  const since = new Date('2026-11-15T17:00:00Z'); // 23:00 Dhaka

  it('alerts from exactly `hours` after the announcement, across Dhaka midnight', () => {
    expect(isSelfieUploadStuck(since, new Date('2026-11-15T22:59:59Z'), 6)).toBe(false);
    expect(isSelfieUploadStuck(since, new Date('2026-11-15T23:00:00Z'), 6)).toBe(true); // 05:00 Dhaka next day
    expect(isSelfieUploadStuck(since, new Date('2026-11-15T18:00:00Z'), 1)).toBe(true); // Dhaka midnight
  });

  it('never without an announcement or when turned off', () => {
    expect(isSelfieUploadStuck(null, new Date('2026-11-20T00:00:00Z'), 6)).toBe(false);
    expect(isSelfieUploadStuck(undefined, new Date('2026-11-20T00:00:00Z'), 6)).toBe(false);
    expect(isSelfieUploadStuck(since, new Date('2026-11-20T00:00:00Z'), 0)).toBe(false);
  });
});
