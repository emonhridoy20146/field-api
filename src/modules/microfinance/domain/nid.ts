import { createHmac } from 'node:crypto';

const BN = '০১২৩৪৫৬৭৮৯';
/** Bangla digits and spaces/dashes → Latin digits only (FR-MF-303 search, FR-MF-040 entry). */
export const normalizeDigits = (s: string): string => s.replace(/[০-৯]/g, (d) => String(BN.indexOf(d))).replace(/[\s-]/g, '');

export function normalizeNid(raw: string): string | null {
  const n = normalizeDigits(raw);
  return /^(\d{10}|\d{13}|\d{17})$/.test(n) ? n : null;
}
/** Uniqueness and lookup key; the pepper keeps the hash from being a plain sha256 of a 10-17 digit number. */
export const nidHash = (nid: string, pepper: string): string => `hmac:${createHmac('sha256', pepper).update(nid).digest('hex')}`;
export const nidLast4 = (nid: string): string => nid.slice(-4);

/** `+8801…` for a BD mobile written with Bangla digits or spaces; null when it is not one. */
export function normalizeMobile(raw: string): string | null {
  const d = normalizeDigits(raw).replace(/^\+/, '');
  const m = /^(?:880|0)?(1[3-9]\d{8})$/.exec(d);
  return m ? `+880${m[1]}` : null;
}
