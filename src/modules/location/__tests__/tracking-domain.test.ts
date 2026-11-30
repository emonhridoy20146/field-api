import { describe, expect, it } from 'vitest';
import { gapIntervals, nextOffMarkers, trackedSpans, trackingState, versionBelow, type StatusInput } from '../domain/tracking.js';

/** FR-LOC-015/016 (1.58.0, ADR-076): pure tracking rules. Times are UTC; Dhaka = UTC+6. */
const z = (hhmm: string, day = '2026-11-30') => new Date(`${day}T${hhmm}:00Z`);

describe('trackedSpans', () => {
  it('removes breaks unless they are tracked, and cuts to the window', () => {
    const duty = [{ start: z('03:00'), end: z('12:00') }];
    const breaks = [{ start: z('07:00'), end: z('08:00') }];
    expect(trackedSpans(duty, breaks, z('00:00'), z('10:00'), false)).toEqual([
      { start: z('03:00'), end: z('07:00') },
      { start: z('08:00'), end: z('10:00') },
    ]);
    expect(trackedSpans(duty, breaks, z('00:00'), z('10:00'), true)).toEqual([{ start: z('03:00'), end: z('10:00') }]);
  });

  it('never yields time outside duty (CLAUDE.md §2.12)', () => {
    expect(trackedSpans([], [], z('00:00'), z('23:00'), false)).toEqual([]);
    expect(trackedSpans([{ start: z('03:00'), end: z('04:00') }], [], z('05:00'), z('06:00'), false)).toEqual([]);
  });
});

describe('gapIntervals', () => {
  const base = { silentMin: 15, live: false };
  const every10min = Array.from({ length: 19 }, (_, i) => new Date(z('03:00').getTime() + i * 600_000));

  it('GPS off until gps_on, cut to duty; a point also ends it', () => {
    const r = gapIntervals({
      ...base,
      spans: [{ start: z('03:00'), end: z('06:00') }],
      points: [z('03:01'), z('04:30')],
      signals: every10min, // heartbeats keep coming while GPS is off
      marks: [
        { at: z('03:10'), gpsOn: false },
        { at: z('03:40'), gpsOn: true },
        { at: z('04:00'), gpsOn: false },
      ],
      until: z('06:00'),
    });
    expect(r.intervals.filter((i) => i.kind === 'gps_off')).toEqual([
      { kind: 'gps_off', from: z('03:10'), to: z('03:40'), minutes: 30, open: false, reason: 'gps_off' },
      { kind: 'gps_off', from: z('04:00'), to: z('04:30'), minutes: 30, open: false, reason: 'gps_off' },
    ]);
    expect(r.gpsOffMin).toBe(60);
    expect(r.silentMin).toBe(0);
  });

  it('permission denied counts as location unavailable with its own reason', () => {
    const r = gapIntervals({ ...base, spans: [{ start: z('03:00'), end: z('04:00') }], points: [], signals: [z('03:05'), z('03:20'), z('03:35'), z('03:50')], marks: [{ at: z('03:05'), permission: 'denied' }, { at: z('03:35'), permission: 'always' }], until: z('04:00') });
    expect(r.intervals).toEqual([{ kind: 'gps_off', from: z('03:05'), to: z('03:35'), minutes: 30, open: false, reason: 'permission_denied' }]);
  });

  it('silent stretches longer than silentMin, counted from the start of each tracked span', () => {
    const r = gapIntervals({ ...base, spans: [{ start: z('03:00'), end: z('05:00') }, { start: z('06:00'), end: z('07:00') }], points: [z('03:05'), z('03:40'), z('06:10')], signals: [z('03:05'), z('03:40'), z('06:10')], marks: [], until: z('07:00') });
    expect(r.intervals).toEqual([
      { kind: 'silent', from: z('03:05'), to: z('03:40'), minutes: 35, open: false, reason: null },
      { kind: 'silent', from: z('03:40'), to: z('05:00'), minutes: 80, open: false, reason: null },
      { kind: 'silent', from: z('06:10'), to: z('07:00'), minutes: 50, open: false, reason: null },
    ]);
    expect(r.silentMin).toBe(165);
  });

  it('exactly silentMin is not a gap', () => {
    const r = gapIntervals({ ...base, spans: [{ start: z('03:00'), end: z('03:30') }], points: [z('03:15')], signals: [z('03:15'), z('03:30')], marks: [], until: z('03:30') });
    expect(r.intervals).toEqual([]);
  });

  it('today: a stretch still running at now is open', () => {
    const r = gapIntervals({ silentMin: 15, live: true, spans: [{ start: z('03:00'), end: z('04:00') }], points: [], signals: [z('03:00'), z('03:10')], marks: [{ at: z('03:10'), gpsOn: false }], until: z('04:00') });
    expect(r.intervals).toEqual([
      { kind: 'gps_off', from: z('03:10'), to: z('04:00'), minutes: 50, open: true, reason: 'gps_off' },
      { kind: 'silent', from: z('03:10'), to: z('04:00'), minutes: 50, open: true, reason: null },
    ]);
  });

  it('nothing counts while off duty, even with GPS off all night', () => {
    const r = gapIntervals({ ...base, spans: [], points: [], signals: [], marks: [{ at: z('00:00'), gpsOn: false }], until: z('17:59') });
    expect(r).toEqual({ intervals: [], gpsOffMin: 0, silentMin: 0 });
  });
});

describe('trackingState', () => {
  const s = (over: Partial<StatusInput> = {}): StatusInput => ({
    now: z('05:00'),
    onBreak: false,
    trackedSince: z('03:00'),
    lastSignalAt: z('04:58'),
    gpsOffSince: null,
    permissionDeniedSince: null,
    batteryOptimized: null,
    appVersion: '1.9.3',
    minAppVersion: '',
    silentAlertMin: 15,
    gpsOffAlertMin: 5,
    ...over,
  });

  it('ok while signals arrive', () => expect(trackingState(s())).toEqual({ state: 'ok', since: null }));

  it('gps_off only after gpsOffAlertMin (4:59 no, 5:00 yes)', () => {
    expect(trackingState(s({ gpsOffSince: new Date(z('05:00').getTime() - 299_000) })).state).toBe('ok');
    expect(trackingState(s({ gpsOffSince: z('04:55') }))).toEqual({ state: 'gps_off', since: z('04:55') });
  });

  it('gps_off wins over silence; permission_denied next', () => {
    expect(trackingState(s({ gpsOffSince: z('04:00'), permissionDeniedSince: z('04:00'), lastSignalAt: z('04:00') })).state).toBe('gps_off');
    expect(trackingState(s({ permissionDeniedSince: z('04:00'), lastSignalAt: z('04:00') })).state).toBe('permission_denied');
  });

  it('tracking_lost after silentAlertMin since the last signal or the start of tracking, whichever is later', () => {
    expect(trackingState(s({ lastSignalAt: z('04:45') }))).toEqual({ state: 'tracking_lost', since: z('04:45') });
    expect(trackingState(s({ lastSignalAt: z('04:46') })).state).toBe('ok');
    // back from a break at 04:50 with no signal during the break: not lost yet
    expect(trackingState(s({ lastSignalAt: z('04:00'), trackedSince: z('04:50') })).state).toBe('ok');
    expect(trackingState(s({ lastSignalAt: null, trackedSince: z('04:30') }))).toEqual({ state: 'tracking_lost', since: z('04:30') });
  });

  it('on a break neither GPS nor silence count', () => {
    expect(trackingState(s({ onBreak: true, gpsOffSince: z('03:00'), lastSignalAt: z('03:00') })).state).toBe('ok');
  });

  it('battery_optimized, then old_app', () => {
    expect(trackingState(s({ batteryOptimized: true, minAppVersion: '2.0.0' })).state).toBe('battery_optimized');
    expect(trackingState(s({ minAppVersion: '1.10.0' })).state).toBe('old_app');
    expect(trackingState(s({ minAppVersion: '1.9.3' })).state).toBe('ok');
  });
});

describe('versionBelow / nextOffMarkers', () => {
  it('compares numerically', () => {
    expect(versionBelow('1.9.3', '1.10.0')).toBe(true);
    expect(versionBelow('1.10.0', '1.9.3')).toBe(false);
    expect(versionBelow('2.0', '2.0.0')).toBe(false);
  });

  it('keeps the first off time and clears on', () => {
    const a = nextOffMarkers({ gpsOffSince: null, permissionDeniedSince: null }, { at: z('03:00'), gpsOn: false });
    const b = nextOffMarkers(a, { at: z('03:05'), gpsOn: false, permission: 'denied' });
    expect(b).toEqual({ gpsOffSince: z('03:00'), permissionDeniedSince: z('03:05') });
    expect(nextOffMarkers(b, { at: z('03:10'), gpsOn: true, permission: 'while_in_use' })).toEqual({ gpsOffSince: null, permissionDeniedSince: null });
    expect(nextOffMarkers(b, { at: z('03:10') })).toEqual(b);
  });
});
