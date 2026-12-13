import { Schema, model } from 'mongoose';

/**
 * Raw points live in a time-series collection created by this module's migration (never by
 * autoCreate, which would make a plain collection). Only on-duty points are ever written here.
 */
const pointSchema = new Schema(
  {
    recordedAt: { type: Date, required: true },
    meta: { type: { userId: String, branchId: String, deviceId: String, _id: false }, required: true },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    accuracyM: { type: Number, required: true },
    speedMps: { type: Number, default: null },
    headingDeg: { type: Number, default: null },
    altitudeM: { type: Number, default: null },
    activity: { type: String, default: 'unknown' },
    battery: { type: Number, default: null },
    charging: { type: Boolean, default: null },
    mock: { type: Boolean, default: false },
    /** Worse than `location.maxAccuracyM`: live marker only, not route, stops or distance (ADR-041). Absent = good. */
    lowAccuracy: { type: Boolean },
    receivedAt: { type: Date, required: true },
  },
  { collection: 'location_points', versionKey: false, autoCreate: false, autoIndex: false },
);
export const LocationPointModel = model('LocationPoint', pointSchema);

const latestSchema = new Schema(
  {
    _id: { type: String }, // userId
    branchId: { type: String, default: null },
    point: { type: { type: String, enum: ['Point'] }, coordinates: { type: [Number] } },
    accuracyM: { type: Number, default: null },
    lowAccuracy: { type: Boolean, default: false },
    recordedAt: { type: Date, default: null },
    battery: { type: Number, default: null },
    activity: { type: String, default: 'unknown' },
    mock: { type: Boolean, default: false },
    // From heartbeats (FR-LOC-010): tells "tracking stopped" apart from "not moving".
    heartbeatAt: { type: Date, default: null },
    gpsEnabled: { type: Boolean, default: null },
    permission: { type: String, default: null },
    precise: { type: Boolean, default: null }, // 1.96.0: false = approximate location only
    bgRestricted: { type: Boolean, default: null },
    appVersion: { type: String, default: null },
    trackingProvider: { type: String, default: null },
    trackingProviderFallback: { type: Boolean, default: null },
    // 1.58.0 (FR-LOC-014/015, ADR-076): from state events, heartbeats and the sync deviceState.
    lastStateAt: { type: Date, default: null }, // newest state event received (a sign of life)
    deviceStateAt: { type: Date, default: null }, // when gps / permission / battery were last reported
    batteryOptimized: { type: Boolean, default: null },
    gpsOffSince: { type: Date, default: null },
    permissionDeniedSince: { type: Date, default: null },
  },
  { collection: 'location_latest', versionKey: false },
);
export const LocationLatestModel = model('LocationLatest', latestSchema);

const heartbeatSchema = new Schema(
  {
    userId: { type: String, required: true },
    at: { type: Date, required: true },
    battery: { type: Number, default: null },
    charging: { type: Boolean, default: null },
    gpsEnabled: { type: Boolean, default: null },
    permission: { type: String, default: null },
    bgRestricted: { type: Boolean, default: null },
    appVersion: { type: String, default: null },
    pendingPoints: { type: Number, default: null },
    pendingMutations: { type: Number, default: null },
    trackingProvider: { type: String, default: null },
    trackingProviderFallback: { type: Boolean, default: null },
  },
  { collection: 'location_heartbeats', versionKey: false },
);
export const HeartbeatModel = model('LocationHeartbeat', heartbeatSchema);

const stopSchema = new Schema(
  {
    userId: { type: String, required: true },
    branchId: { type: String, default: null },
    businessDate: { type: String, required: true },
    start: { type: Date, required: true },
    end: { type: Date, required: true },
    dwellMin: { type: Number, required: true },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    customerId: { type: String, default: null },
    customerName: { type: String, default: null },
    distanceToPinM: { type: Number, default: null },
    visitId: { type: String, default: null },
    pointsCount: { type: Number, default: 0 },
  },
  { collection: 'location_stops', versionKey: false },
);
export const StopModel = model('LocationStop', stopSchema);

const summarySchema = new Schema(
  {
    userId: { type: String, required: true },
    branchId: { type: String, default: null },
    businessDate: { type: String, required: true },
    day: { type: Date, required: true }, // start of the business day, for the TTL index
    distanceKm: Number,
    movingMin: Number,
    stoppedMin: Number,
    stopsCount: Number,
    customerStops: Number,
    gapsMin: Number,
    mockPoints: Number,
    firstPointAt: { type: Date, default: null },
    lastPointAt: { type: Date, default: null },
  },
  { collection: 'location_daily_summaries', versionKey: false },
);
export const DailySummaryModel = model('LocationDailySummary', summarySchema);

/** 1.58.0 (FR-LOC-014): device location state events, on duty only. */
const stateEventSchema = new Schema(
  {
    userId: { type: String, required: true },
    branchId: { type: String, default: null },
    deviceId: { type: String, required: true },
    businessDate: { type: String, required: true },
    at: { type: Date, required: true },
    kind: { type: String, required: true },
    permission: { type: String, default: null },
    precise: { type: Boolean, default: null },
    gpsOn: { type: Boolean, default: null },
    batteryOptimized: { type: Boolean, default: null },
    reason: { type: String, default: null },
    receivedAt: { type: Date, required: true },
  },
  { collection: 'location_state_events', versionKey: false },
);
export const StateEventModel = model('LocationStateEvent', stateEventSchema);

/** 1.58.0 (FR-LOC-017): one open incident per user and kind; closed incidents stay for the day timeline. */
const incidentSchema = new Schema(
  {
    userId: { type: String, required: true },
    branchId: { type: String, default: null },
    kind: { type: String, enum: ['tracking_lost', 'gps_off'], required: true },
    reason: { type: String, default: null },
    since: { type: Date, required: true },
    businessDate: { type: String, required: true },
    openedAt: { type: Date, required: true },
    resolvedAt: { type: Date, default: null },
    resolvedBy: { type: String, default: null },
    open: { type: Boolean }, // true while open, removed on resolve (partial unique index: one open per user and kind)
    lastWakeAt: { type: Date, default: null },
    wakes: { type: Number, default: 0 },
  },
  { collection: 'tracking_incidents', versionKey: false },
);
export const IncidentModel = model('TrackingIncident', incidentSchema);

/** 1.58.0 (FR-LOC-016): a closed day's gap minutes and intervals, stored by the nightly summary. */
const gapsSchema = new Schema(
  {
    userId: { type: String, required: true },
    branchId: { type: String, default: null },
    businessDate: { type: String, required: true },
    day: { type: Date, required: true }, // start of the business day, for the TTL index
    gpsOffMin: { type: Number, required: true },
    silentMin: { type: Number, required: true },
    intervals: { type: [{ kind: String, from: Date, to: Date, minutes: Number, reason: String, _id: false }], default: [] },
    computedAt: { type: Date, required: true },
  },
  { collection: 'tracking_gaps', versionKey: false },
);
export const GapsModel = model('TrackingGaps', gapsSchema);
