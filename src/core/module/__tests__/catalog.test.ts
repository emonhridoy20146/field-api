import { describe, expect, it } from 'vitest';
import { AUDIT_GROUPS, SETTING_GROUPS, formatSettingValue, humanizeCode } from '../catalog.js';

describe('formatSettingValue (FR-SET-004)', () => {
  it('bool, enum with option labels, missing values', () => {
    expect(formatSettingValue({ type: 'bool' }, true)).toEqual({ en: 'On', bn: 'চালু' });
    expect(formatSettingValue({ type: 'bool' }, false)).toEqual({ en: 'Off', bn: 'বন্ধ' });
    expect(formatSettingValue({ type: 'enum', optionLabels: { warn: { en: 'Warn', bn: 'সতর্ক' } } }, 'warn')).toEqual({ en: 'Warn', bn: 'সতর্ক' });
    expect(formatSettingValue({ type: 'enum' }, 'block')).toEqual({ en: 'block', bn: 'block' });
    expect(formatSettingValue({ type: 'string' }, '')).toEqual({ en: '—', bn: '—' });
    expect(formatSettingValue({ type: 'int' }, null)).toEqual({ en: '—', bn: '—' });
  });

  it('numbers with units; money in taka with Bangla digits', () => {
    expect(formatSettingValue({ type: 'int', unit: 'poisha' }, 5000000)).toEqual({ en: '৳50,000', bn: '৳৫০,০০০' });
    expect(formatSettingValue({ type: 'int', unit: 'min' }, 30)).toEqual({ en: '30 min', bn: '৩০ মিনিট' });
    expect(formatSettingValue({ type: 'int', unit: 'count' }, 3)).toEqual({ en: '3', bn: '৩' });
    expect(formatSettingValue({ type: 'number', unit: 'km' }, 2.5)).toEqual({ en: '2.5 km', bn: '২.৫ কিমি' });
  });

  it('known JSON shapes in words, other JSON compact and never too long', () => {
    expect(formatSettingValue({ type: 'json' }, { start: '09:00', end: '21:00', weeklyOff: [5], lateGraceMin: 15 }).en).toBe('09:00–21:00, weekly off: Fri');
    expect(formatSettingValue({ type: 'json' }, { start: '09:00', end: '21:00', weeklyOff: [] }).bn).toBe('০৯:০০–২১:০০, সাপ্তাহিক ছুটি: নেই');
    expect(formatSettingValue({ type: 'json' }, { start: '21:00', end: '08:00' })).toEqual({ en: '21:00–08:00', bn: '২১:০০–০৮:০০' });
    expect(formatSettingValue({ type: 'json' }, ['work_in', 'work_out']).en).toBe('work_in, work_out');
    expect(formatSettingValue({ type: 'json' }, {}).en).toBe('Default');
    expect(formatSettingValue({ type: 'json' }, { a: 'x'.repeat(300) }).en.length).toBeLessThanOrEqual(120);
  });

  it('humanizes codes nobody labelled; groups have both languages', () => {
    expect(humanizeCode('collection.resolved.refund')).toBe('Collection resolved refund');
    expect(humanizeCode('a_b')).toBe('A b');
    for (const g of [...SETTING_GROUPS, ...AUDIT_GROUPS]) expect(g.label.en && g.label.bn).toBeTruthy();
  });
});
