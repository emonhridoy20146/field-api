import { describe, expect, it } from 'vitest';
import { pinCheck } from '../pin-check.js';

describe('pinCheck (1.96.0)', () => {
  it('says why there is no answer', () => {
    expect(pinCheck(false, 10, 5, 300)).toBe('no_location');
    expect(pinCheck(true, null, 5, 300)).toBe('no_pin');
    expect(pinCheck(true, undefined, 5, 300)).toBe('no_pin');
    expect(pinCheck(true, Number.NaN, 5, 300)).toBe('no_pin');
  });
  it('near only with a fix good enough to say so', () => {
    expect(pinCheck(true, 120, 20, 300)).toBe('near');
    expect(pinCheck(true, 300, 300, 300)).toBe('near');
    expect(pinCheck(true, 250, 800, 300)).toBe('uncertain'); // close, but the fix is ±800 m
    expect(pinCheck(true, 100, null, 300)).toBe('uncertain'); // no accuracy reported
  });
  it('far only when even the best reading is outside', () => {
    expect(pinCheck(true, 900, 50, 300)).toBe('far');
    expect(pinCheck(true, 400, 150, 300)).toBe('uncertain');
    expect(pinCheck(true, 400, 20, 300)).toBe('far');
  });
});
