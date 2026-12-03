/**
 * A customer's secondary address (FR-CUS-025, ADR-081). The ERP owns `address`; FOS keeps one more text address
 * typed by staff or the office in the overlay (`fos.secondaryAddress`). Staff add it once while there is none; a
 * change or removal by staff is a request (with a reason) decided by an approver; the office changes it directly.
 * Pure rules, no I/O.
 */

export const ADDRESS_MAX = 500;
export const REASON_MIN = 5;
export const REASON_MAX = 500;

/** Stored reason of a request made from an offline add that met an address another user added first. */
export const OFFLINE_CONFLICT_REASON = 'Added offline while another address existed';

export type AddressSource = 'field' | 'office';
export type AddressRequestKind = 'set' | 'edit' | 'remove';
export type AddressRequestStatus = 'applied' | 'pending' | 'approved' | 'rejected' | 'superseded';
/** How a history entry came about: staff added it (no address yet), staff asked, or the office changed it directly. */
export type AddressChangeMode = 'add' | 'request' | 'direct';

/** As stored in the overlay. */
export interface StoredSecondaryAddress {
  text: string;
  addedBy: string;
  addedByName?: string | null;
  addedAt: Date;
  updatedBy?: string | null;
  updatedByName?: string | null;
  updatedAt?: Date | null;
  source: AddressSource;
}

export interface StoredAddressPending {
  requestId: string;
  kind: 'edit' | 'remove';
  text: string | null;
  reason: string;
  requestedBy: string;
  requestedByName?: string | null;
  requestedAt: Date;
  offlineConflict?: boolean;
}

/** One line: surrounding blanks removed, any run of spaces, tabs or line breaks becomes one space. */
export function normalizeAddress(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

export const sameAddress = (a: string | null | undefined, b: string | null | undefined) =>
  normalizeAddress(a ?? '').toLocaleLowerCase() === normalizeAddress(b ?? '').toLocaleLowerCase();

/**
 * What a staff add does: `add` when the customer has no secondary address, `unchanged` when the same text is already
 * there, otherwise `convert` (another user got there first: never drop the typed text, turn it into an edit request).
 */
export function planStaffAdd(current: { text: string } | null | undefined, text: string): 'add' | 'unchanged' | 'convert' {
  if (!current) return 'add';
  return sameAddress(current.text, text) ? 'unchanged' : 'convert';
}

/**
 * What a staff change request does. `add` = an edit while there is no address (staff may add once), `unchanged` =
 * nothing to change, `request` = a pending request.
 */
export function planChange(current: { text: string } | null | undefined, kind: 'edit' | 'remove', text: string | null): 'add' | 'unchanged' | 'request' {
  if (kind === 'remove') return current ? 'request' : 'unchanged';
  if (!current) return 'add';
  return sameAddress(current.text, text) ? 'unchanged' : 'request';
}

/**
 * One pending request per customer: a new one replaces the caller's own pending request; someone else's blocks it
 * (409) until it is decided.
 */
export function pendingRule(pending: { requestedBy: string } | null | undefined, userId: string): 'none' | 'replace' | 'blocked' {
  if (!pending) return 'none';
  return pending.requestedBy === userId ? 'replace' : 'blocked';
}

/** The overlay value after a change of `text` by `by`: keeps who added it first, records who changed it last. */
export function nextAddress(
  current: StoredSecondaryAddress | null | undefined,
  text: string,
  by: { id: string; name: string },
  at: Date,
  source: AddressSource,
): StoredSecondaryAddress {
  if (!current) return { text, addedBy: by.id, addedByName: by.name, addedAt: at, updatedBy: null, updatedByName: null, updatedAt: null, source };
  return { ...current, text, updatedBy: by.id, updatedByName: by.name, updatedAt: at, source };
}

/** `PersonRef` of the contract: display name and home branch code, read when listed. */
export interface PersonRef {
  id: string;
  name: string;
  branchCode: string | null;
}
export type PersonOf = (id: string, storedName?: string | null) => PersonRef;

const iso = (v: Date | string) => (v instanceof Date ? v.toISOString() : v);

/** `CustomerListItem.secondaryAddress`. */
export function addressView(a: StoredSecondaryAddress | null | undefined, person: PersonOf) {
  if (!a?.text) return null;
  return {
    text: a.text,
    addedBy: person(a.addedBy, a.addedByName),
    addedAt: iso(a.addedAt),
    updatedBy: a.updatedBy ? person(a.updatedBy, a.updatedByName) : null,
    updatedAt: a.updatedAt ? iso(a.updatedAt) : null,
    source: a.source ?? 'field',
  };
}

/** `CustomerListItem.secondaryAddressPending`. */
export function pendingView(p: StoredAddressPending | null | undefined, person: PersonOf) {
  if (!p?.requestId) return null;
  return {
    requestId: p.requestId,
    kind: p.kind,
    text: p.text ?? null,
    reason: p.reason,
    requestedBy: person(p.requestedBy, p.requestedByName),
    requestedAt: iso(p.requestedAt),
    offlineConflict: !!p.offlineConflict,
  };
}

/** User ids an overlay value names (to look names and branch codes up in one go). */
export function addressPeople(a: StoredSecondaryAddress | null | undefined, p: StoredAddressPending | null | undefined): string[] {
  return [a?.addedBy, a?.updatedBy, p?.requestedBy].filter((x): x is string => !!x);
}
