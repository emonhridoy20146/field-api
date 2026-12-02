/** Public API of the attendance module. */
export { isOnDuty, dutyWindows, onDutyNow, allOnDutyNow, lastEventGeo, recordEvent as recordAttendanceEvent, eventSchema as attendanceEventSchema, myToday as attendanceToday, todayCounts as attendanceCounts, todayDashboardCounts as attendanceDashboardCounts,days as attendanceDays, dayKindsOf, registerDayTrackingSource, type DayTrackingSource, myMonth as attendanceMyMonth, eventsForErp as attendanceEventsForErp, overrideOf as attendanceOverrideOf, registerOverrideErpPort as registerAttendanceOverrideErpPort, type OverrideErpPort as AttendanceOverrideErpPort } from './service.js';
export type { OverrideStatus as AttendanceOverrideStatus, OverrideInput as AttendanceOverrideInput } from './domain/override.js';
export { dutyStateAt, type DutyIntervals, type DutyState } from './domain/day.js';
export { attendanceRequired } from './domain/required.js';
