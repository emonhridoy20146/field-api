import { describe, expect, it } from 'vitest';
import {
  addressPeople,
  addressView,
  nextAddress,
  normalizeAddress,
  pendingRule,
  pendingView,
  planChange,
  planStaffAdd,
  sameAddress,
  type PersonOf,
  type StoredSecondaryAddress,
} from '../domain/secondary-address.js';

const at = new Date('2026-12-03T04:00:00.000Z');
const later = new Date('2026-12-04T04:00:00.000Z');
const person: PersonOf = (id, stored) => ({ id, name: stored ?? `name-${id}`, branchCode: 'BRL01' });
const addr = (text: string, over: Partial<StoredSecondaryAddress> = {}): StoredSecondaryAddress => ({ text, addedBy: 'u1', addedByName: 'Rakib', addedAt: at, source: 'field', ...over });

describe('secondary address rules (FR-CUS-025)', () => {
  it('keeps one line: trims and folds blanks and line breaks', () => {
    expect(normalizeAddress('  Bazar Road,\n  near the  mosque \t')).toBe('Bazar Road, near the mosque');
    expect(normalizeAddress('   ')).toBe('');
    expect(sameAddress('Bazar  Road', 'bazar road ')).toBe(true);
    expect(sameAddress('Bazar Road', 'Bazar Lane')).toBe(false);
    expect(sameAddress(null, '')).toBe(true);
  });

  it('a staff add applies when there is none, never drops text that met another address', () => {
    expect(planStaffAdd(null, 'House 4')).toBe('add');
    expect(planStaffAdd(undefined, 'House 4')).toBe('add');
    expect(planStaffAdd(addr('House 4'), 'house 4')).toBe('unchanged');
    expect(planStaffAdd(addr('House 4'), 'House 9')).toBe('convert');
  });

  it('a change request: edit without an address is an add; same text or removing nothing changes nothing', () => {
    expect(planChange(null, 'edit', 'House 9')).toBe('add');
    expect(planChange(addr('House 4'), 'edit', 'House 4')).toBe('unchanged');
    expect(planChange(addr('House 4'), 'edit', 'House 9')).toBe('request');
    expect(planChange(null, 'remove', null)).toBe('unchanged');
    expect(planChange(addr('House 4'), 'remove', null)).toBe('request');
  });

  it('one pending request per customer: own is replaced, someone else blocks', () => {
    expect(pendingRule(null, 'u1')).toBe('none');
    expect(pendingRule({ requestedBy: 'u1' }, 'u1')).toBe('replace');
    expect(pendingRule({ requestedBy: 'u2' }, 'u1')).toBe('blocked');
  });

  it('a change keeps who added it and records who changed it', () => {
    const first = nextAddress(null, 'House 4', { id: 'u1', name: 'Rakib' }, at, 'field');
    expect(first).toEqual({ text: 'House 4', addedBy: 'u1', addedByName: 'Rakib', addedAt: at, updatedBy: null, updatedByName: null, updatedAt: null, source: 'field' });
    const changed = nextAddress(first, 'House 9', { id: 'm1', name: 'Manager' }, later, 'office');
    expect(changed).toMatchObject({ text: 'House 9', addedBy: 'u1', addedAt: at, updatedBy: 'm1', updatedByName: 'Manager', updatedAt: later, source: 'office' });
  });

  it('views: PersonRef, ISO times, null when nothing stored', () => {
    expect(addressView(null, person)).toBeNull();
    expect(addressView(addr('House 4'), person)).toEqual({
      text: 'House 4',
      addedBy: { id: 'u1', name: 'Rakib', branchCode: 'BRL01' },
      addedAt: at.toISOString(),
      updatedBy: null,
      updatedAt: null,
      source: 'field',
    });
    expect(addressView(addr('House 4', { updatedBy: 'm1', updatedAt: later, source: 'office' }), person)).toMatchObject({ updatedBy: { id: 'm1', name: 'name-m1' }, updatedAt: later.toISOString(), source: 'office' });
    expect(pendingView(null, person)).toBeNull();
    expect(pendingView({ requestId: 'r1', kind: 'remove', text: null, reason: 'moved away', requestedBy: 'u2', requestedAt: at }, person)).toEqual({
      requestId: 'r1',
      kind: 'remove',
      text: null,
      reason: 'moved away',
      requestedBy: { id: 'u2', name: 'name-u2', branchCode: 'BRL01' },
      requestedAt: at.toISOString(),
      offlineConflict: false,
    });
    expect(addressPeople(addr('x', { updatedBy: 'm1' }), { requestId: 'r', kind: 'edit', text: 'y', reason: 'zzzzz', requestedBy: 'u3', requestedAt: at })).toEqual(['u1', 'm1', 'u3']);
    expect(addressPeople(null, null)).toEqual([]);
  });
});
