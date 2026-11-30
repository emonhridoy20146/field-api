/**
 * Pure tracking-health rules (FR-LOC-015/016, ADR-076): GPS-off and silent intervals of a day and the live state of
 * one staff member. No I/O; callers pass duty spans already reduced to time that must be tracked.
 */

export interface Span {
  start: Date;
  end: Date;
}

/** Something the phone told us about its location state (state event, heartbeat or sync deviceState). */
export interface StateMark {
  at: Date;
  gpsOn?: boolean | null;
  permission?: 'always' | 'while_in_use' | 'denied' | string | null;
}

export type OffReason = 'gps_off' | 'permission_denied';

export interface TrackingInterval {
  kind: 'gps_off' | 'silent';
  from: Date;
  to: Date;
  minutes: number;
  open: boolean;
  reason: OffReason | null;
}

const ms = (d: Date) => d.getTime();
const minutesOf = (a: Date, b: Date) => Math.round((ms(b) - ms(a)) / 60_000);

/** Duty spans minus breaks, cut to [from, to]. Breaks are tracked only when `trackBreaks` (location.trackDuringBreak). */
export function trackedSpans(duty: Span[], breaks: Span[], from: Date, to: Date, trackBreaks: boolean): Span[] {
  const out: Span[] = [];
  for (const d of duty) {
    let pieces: Span[] = [{ start: new Date(Math.max(ms(d.start), ms(from))), end: new Date(Math.min(ms(d.end), ms(to))) }];
    if (!trackBreaks)
      for (const b of breaks)
        pieces = pieces.flatMap((p) => {
          if (ms(b.end) <= ms(p.start) || ms(b.start) >= ms(p.end)) return [p];
          const left = { start: p.start, end: new Date(Math.max(ms(p.start), ms(b.start))) };
          const right = { start: new Date(Math.min(ms(p.end), ms(b.end))), end: p.end };
          return [left, right];
        });
    out.push(...pieces.filter((p) => ms(p.end) > ms(p.start)));
  }
  return out.sort((a, b) => ms(a.start) - ms(b.start));
}

/**
 * Stretches in which the phone said location was unavailable (GPS off or permission denied), before cutting to duty.
 * A point proves location works and ends both; `gpsOn: true` ends GPS-off; a granted permission ends permission-denied.
 */
function offStretches(marks: StateMark[], points: Date[], until: Date): { from: Date; to: Date; reason: OffReason; open: boolean }[] {
  type E = { at: number; gpsOn?: boolean | null; permission?: string | null; point?: true };
  const events: E[] = [...marks.map((m): E => ({ at: ms(m.at), gpsOn: m.gpsOn ?? null, permission: m.permission ?? null })), ...points.map((p): E => ({ at: ms(p), point: true }))].sort((a, b) => a.at - b.at || (a.point ? 1 : 0) - (b.point ? 1 : 0));
  const out: { from: Date; to: Date; reason: OffReason; open: boolean }[] = [];
  let gpsOff = false;
  let denied = false;
  let since: number | null = null;
  let reason: OffReason = 'gps_off';
  for (const e of events) {
    if (e.at > ms(until)) break;
    if (e.point) {
      gpsOff = false;
      denied = false;
    } else {
      if (e.gpsOn === false) gpsOff = true;
      if (e.gpsOn === true) gpsOff = false;
      if (e.permission === 'denied') denied = true;
      else if (e.permission) denied = false;
    }
    const off = gpsOff || denied;
    if (off && since === null) {
      since = e.at;
      reason = gpsOff ? 'gps_off' : 'permission_denied';
    } else if (!off && since !== null) {
      out.push({ from: new Date(since), to: new Date(e.at), reason, open: false });
      since = null;
    }
  }
  if (since !== null) out.push({ from: new Date(since), to: until, reason, open: true });
  return out;
}

export interface GapInput {
  /** Time that must be tracked (trackedSpans), never off-duty time (CLAUDE.md §2.12). */
  spans: Span[];
  /** Every sign of life: points, heartbeats, state events. */
  signals: Date[];
  /** Points only. */
  points: Date[];
  marks: StateMark[];
  silentMin: number;
  /** End of what is known: now for today, the end of the day for a closed day. */
  until: Date;
  /** Today: an interval still running at `until` is open. */
  live: boolean;
}

/** FR-LOC-016: GPS-off and silent intervals inside tracked time, and their minutes. */
export function gapIntervals(input: GapInput): { intervals: TrackingInterval[]; gpsOffMin: number; silentMin: number } {
  const spans = input.spans.map((s) => ({ start: s.start, end: new Date(Math.min(ms(s.end), ms(input.until))) })).filter((s) => ms(s.end) > ms(s.start));
  const lastEnd = spans.length ? ms(spans[spans.length - 1]!.end) : 0;
  const intervals: TrackingInterval[] = [];

  for (const off of offStretches(input.marks, input.points, input.until))
    for (const s of spans) {
      const from = Math.max(ms(off.from), ms(s.start));
      const to = Math.min(ms(off.to), ms(s.end));
      if (to <= from) continue;
      const open = input.live && off.open && to === lastEnd && to === ms(input.until);
      intervals.push({ kind: 'gps_off', from: new Date(from), to: new Date(to), minutes: minutesOf(new Date(from), new Date(to)), open, reason: off.reason });
    }

  const signals = [...input.signals].map(ms).sort((a, b) => a - b);
  const limit = input.silentMin * 60_000;
  for (const s of spans) {
    // Every tracked stretch (work-in, end of a break) starts its own grace: silence is counted from its start.
    let anchor = ms(s.start);
    for (const t of signals) {
      if (t <= anchor) continue;
      if (t > ms(s.end)) break;
      if (t - anchor > limit) intervals.push({ kind: 'silent', from: new Date(anchor), to: new Date(t), minutes: minutesOf(new Date(anchor), new Date(t)), open: false, reason: null });
      anchor = t;
    }
    if (ms(s.end) - anchor > limit) {
      const open = input.live && ms(s.end) === lastEnd && ms(s.end) === ms(input.until);
      intervals.push({ kind: 'silent', from: new Date(anchor), to: s.end, minutes: minutesOf(new Date(anchor), s.end), open, reason: null });
    }
  }

  intervals.sort((a, b) => ms(a.from) - ms(b.from) || a.kind.localeCompare(b.kind));
  const total = (k: TrackingInterval['kind']) => Math.round(intervals.filter((i) => i.kind === k).reduce((n, i) => n + ms(i.to) - ms(i.from), 0) / 60_000);
  return { intervals, gpsOffMin: total('gps_off'), silentMin: total('silent') };
}

export type TrackingState = 'ok' | 'gps_off' | 'permission_denied' | 'tracking_lost' | 'battery_optimized' | 'old_app';

export interface StatusInput {
  now: Date;
  onBreak: boolean;
  /** Start of the stretch that must be tracked now: work-in, or the end of the last break. */
  trackedSince: Date;
  lastSignalAt: Date | null;
  gpsOffSince: Date | null;
  permissionDeniedSince: Date | null;
  batteryOptimized: boolean | null;
  appVersion: string | null;
  minAppVersion: string;
  silentAlertMin: number;
  gpsOffAlertMin: number;
}

/**
 * FR-LOC-015: first match wins — gps_off, permission_denied, tracking_lost, battery_optimized, old_app, ok. GPS,
 * permission and silence only count when tracking is expected (on duty, not on a break) and after their threshold.
 */
export function trackingState(i: StatusInput): { state: TrackingState; since: Date | null } {
  const now = ms(i.now);
  if (!i.onBreak) {
    if (i.gpsOffSince && now - ms(i.gpsOffSince) >= i.gpsOffAlertMin * 60_000) return { state: 'gps_off', since: i.gpsOffSince };
    if (i.permissionDeniedSince && now - ms(i.permissionDeniedSince) >= i.gpsOffAlertMin * 60_000) return { state: 'permission_denied', since: i.permissionDeniedSince };
    const last = Math.max(ms(i.trackedSince), i.lastSignalAt ? ms(i.lastSignalAt) : 0);
    if (now - last >= i.silentAlertMin * 60_000) return { state: 'tracking_lost', since: new Date(last) };
  }
  if (i.batteryOptimized === true) return { state: 'battery_optimized', since: null };
  if (i.minAppVersion && i.appVersion && versionBelow(i.appVersion, i.minAppVersion)) return { state: 'old_app', since: null };
  return { state: 'ok', since: null };
}

/** "1.9.3" < "1.10.0"; non-numeric parts count as 0. */
export function versionBelow(version: string, min: string): boolean {
  const a = version.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const b = min.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let k = 0; k < Math.max(a.length, b.length); k++) {
    const d = (a[k] ?? 0) - (b[k] ?? 0);
    if (d !== 0) return d < 0;
  }
  return false;
}

/** Applies one report to the stored "since" markers: off since the first report that said off, cleared when on. */
export function nextOffMarkers(cur: { gpsOffSince: Date | null; permissionDeniedSince: Date | null }, m: StateMark): { gpsOffSince: Date | null; permissionDeniedSince: Date | null } {
  let gpsOffSince = cur.gpsOffSince;
  let permissionDeniedSince = cur.permissionDeniedSince;
  if (m.gpsOn === false) gpsOffSince = gpsOffSince ?? m.at;
  if (m.gpsOn === true) gpsOffSince = null;
  if (m.permission === 'denied') permissionDeniedSince = permissionDeniedSince ?? m.at;
  else if (m.permission) permissionDeniedSince = null;
  return { gpsOffSince, permissionDeniedSince };
}
