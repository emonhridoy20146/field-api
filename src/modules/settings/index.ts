/** Public API of the settings module. */
export {
  getSetting,
  getMany,
  appSettings,
  setSystem,
  replaceUntouchedGlobal,
  clearSettingsCache,
  resolveShift,
  isWorkingDay,
  isHoliday,
  listHolidays,
  type ShiftView,
} from './service.js';
