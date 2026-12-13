import { recordChanges, type ChangeInput, type FeedTarget } from '../../core/changefeed/index.js';
import { withTransaction } from '../../core/db/index.js';
import { MfChange, MfCounter } from './models.js';

/** The MF change feed (`mf_sync_changes`, own counters): the same core helper as Howlader's, pointed at MF models. */
const target = (): FeedTarget => ({ changes: MfChange() as unknown as FeedTarget['changes'], counters: MfCounter() as unknown as FeedTarget['counters'] });

/** Called by every MF write path (ADR-MF-009): one row per changed entity, fanned out by branch. */
export async function recordMfChange(c: Omit<ChangeInput, 'userIds'> & { userIds?: string[] }): Promise<void> {
  await recordMfChanges([c]);
}
export const fanoutUpsert = (entity: string, entityId: string, branchId: string) => recordMfChange({ entity, entityId, op: 'upsert', branchId, fanoutBranchId: branchId });
export const fanoutDelete = (entity: string, entityId: string, branchId: string) => recordMfChange({ entity, entityId, op: 'delete', branchId, fanoutBranchId: branchId, reason: 'scope' });

/** Many changes in one counter step (a scope change touches many rows). */
/**
 * The seq counter and the rows are written in one transaction (the MF database is on the same client, so one session
 * covers it). Written apart, a pull between the two read the new head without its row and moved the phone's cursor
 * past it, so that phone never received the change (the same gap closed for Howlader in PR 125).
 */
export const recordMfChanges = (list: (Omit<ChangeInput, 'userIds'> & { userIds?: string[] })[]) =>
  withTransaction((session) => recordChanges(list.map((c) => ({ userIds: [], ...c })), session, target()));
