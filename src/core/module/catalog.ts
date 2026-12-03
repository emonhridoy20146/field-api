import { formatBdt, toBanglaDigits } from '../money/index.js';
import type { I18n, SettingDef, SettingUnit } from './types.js';

/**
 * 1.61.0 (FR-SET-004, FR-AUD-005): the groups admins see settings and audit entries under, in display order.
 * Modules name a group key in `SettingDef.group` / `AuditActionDef.group`; `pnpm check:catalog` keeps them in this list.
 */
export const SETTING_GROUPS: { key: string; label: I18n }[] = [
  { key: 'attendance', label: { en: 'Attendance', bn: 'হাজিরা' } },
  { key: 'location', label: { en: 'Location and tracking', bn: 'লোকেশন ও ট্র্যাকিং' } },
  { key: 'collections', label: { en: 'Collections and cash', bn: 'কালেকশন ও নগদ' } },
  { key: 'promises', label: { en: 'Promises', bn: 'প্রতিশ্রুতি' } },
  { key: 'customers', label: { en: 'Customers', bn: 'কাস্টমার' } },
  { key: 'teamwork', label: { en: 'Team work', bn: 'দলগত কাজ' } },
  { key: 'reports', label: { en: 'Reports', bn: 'রিপোর্ট' } },
  { key: 'notifications', label: { en: 'Notifications', bn: 'নোটিফিকেশন' } },
  { key: 'security', label: { en: 'Sign-in and phones', bn: 'লগইন ও ফোন' } },
  { key: 'erp', label: { en: 'ERP link', bn: 'ERP সংযোগ' } },
  { key: 'app', label: { en: 'Staff app', bn: 'স্টাফ অ্যাপ' } },
  { key: 'map', label: { en: 'Map', bn: 'ম্যাপ' } },
  { key: 'reserved', label: { en: 'Reserved', bn: 'সংরক্ষিত' } },
];

export const AUDIT_GROUPS: { key: string; label: I18n }[] = [
  { key: 'money', label: { en: 'Money', bn: 'টাকা' } },
  { key: 'attendance', label: { en: 'Attendance', bn: 'হাজিরা' } },
  { key: 'customers', label: { en: 'Customers', bn: 'কাস্টমার' } },
  { key: 'fieldwork', label: { en: 'Field work', bn: 'মাঠের কাজ' } },
  { key: 'targets', label: { en: 'Targets', bn: 'টার্গেট' } },
  { key: 'users', label: { en: 'Staff', bn: 'স্টাফ' } },
  { key: 'security', label: { en: 'Sign-in and security', bn: 'লগইন ও নিরাপত্তা' } },
  { key: 'system', label: { en: 'Settings and system', bn: 'সেটিংস ও সিস্টেম' } },
  { key: 'other', label: { en: 'Other', bn: 'অন্যান্য' } },
];

const UNIT: Record<SettingUnit, I18n> = {
  min: { en: 'min', bn: 'মিনিট' },
  h: { en: 'h', bn: 'ঘণ্টা' },
  d: { en: 'days', bn: 'দিন' },
  s: { en: 's', bn: 'সেকেন্ড' },
  m: { en: 'm', bn: 'মিটার' },
  km: { en: 'km', bn: 'কিমি' },
  'km/h': { en: 'km/h', bn: 'কিমি/ঘণ্টা' },
  poisha: { en: '', bn: '' },
  count: { en: '', bn: '' },
  fraction: { en: '', bn: '' },
};

const WEEKDAYS: I18n[] = [
  { en: 'Sun', bn: 'রবি' },
  { en: 'Mon', bn: 'সোম' },
  { en: 'Tue', bn: 'মঙ্গল' },
  { en: 'Wed', bn: 'বুধ' },
  { en: 'Thu', bn: 'বৃহঃ' },
  { en: 'Fri', bn: 'শুক্র' },
  { en: 'Sat', bn: 'শনি' },
];

const both = (f: (lang: 'en' | 'bn') => string): I18n => ({ en: f('en'), bn: f('bn') });
const digits = (s: string, lang: 'en' | 'bn') => (lang === 'bn' ? toBanglaDigits(s) : s);
const trim = (s: string) => (s.length > 120 ? `${s.slice(0, 117)}…` : s);

/** Humanize a code nobody labelled yet: `collection.resolved.refund` → "Collection resolved refund". */
export function humanizeCode(code: string): string {
  const words = code.replace(/[._]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : code;
}

/**
 * A setting value as an admin reads it, in both languages: On/Off, the option label, a number with its unit (money as
 * ৳), a list joined with commas, a few known JSON shapes in words, other JSON compact. Never throws.
 */
export function formatSettingValue(d: Pick<SettingDef, 'type' | 'unit' | 'optionLabels'>, v: unknown): I18n {
  if (v === null || v === undefined || v === '') return { en: '—', bn: '—' };
  if (d.type === 'bool' || typeof v === 'boolean') return v ? { en: 'On', bn: 'চালু' } : { en: 'Off', bn: 'বন্ধ' };
  if (d.type === 'enum' && typeof v === 'string') return d.optionLabels?.[v] ?? { en: v, bn: v };
  if (typeof v === 'number') {
    if (d.unit === 'poisha') return both((l) => formatBdt(v, l === 'bn' ? 'bn' : 'latin'));
    const u = d.unit ? UNIT[d.unit] : null;
    return both((l) => digits(`${v}${u && u[l] ? ` ${u[l]}` : ''}`, l));
  }
  if (typeof v === 'string') return { en: v, bn: v };
  if (Array.isArray(v)) return both(() => trim(v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(', ')));
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    // attendance.defaultShift
    if (typeof o.start === 'string' && typeof o.end === 'string' && Array.isArray(o.weeklyOff)) {
      return both((l) => {
        const off = (o.weeklyOff as number[]).map((n) => WEEKDAYS[n]?.[l] ?? String(n)).join(', ') || (l === 'bn' ? 'নেই' : 'none');
        const s = l === 'bn' ? `${o.start}–${o.end}, সাপ্তাহিক ছুটি: ${off}` : `${o.start}–${o.end}, weekly off: ${off}`;
        return digits(s, l);
      });
    }
    // notifications.quietHours
    if (typeof o.start === 'string' && typeof o.end === 'string') return both((l) => digits(`${o.start}–${o.end}`, l));
    // map.tileProvider
    if (typeof o.urlTemplate === 'string') return { en: String(o.id ?? o.urlTemplate), bn: String(o.id ?? o.urlTemplate) };
    const entries = Object.entries(o);
    if (!entries.length) return { en: 'Default', bn: 'ডিফল্ট' };
    return both(() => trim(entries.map(([k, x]) => `${k}: ${typeof x === 'object' ? JSON.stringify(x) : String(x)}`).join(', ')));
  }
  return both(() => trim(String(v)));
}
