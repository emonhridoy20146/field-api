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
export { MAP_PROVIDERS, MAP_KEY_PATTERNS, type MapProviderId } from './map-schemas.js';
