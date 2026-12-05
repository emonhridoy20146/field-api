import { recordChanges, type ChangeInput, type FeedTarget } from '../../core/changefeed/index.js';
import { MfChange, MfCounter } from './models.js';

/** The MF change feed (`mf_sync_changes`, own counters): the same core helper as Howlader's, pointed at MF models. */
const target = (): FeedTarget => ({ changes: MfChange() as unknown as FeedTarget['changes'], counters: MfCounter() as unknown as FeedTarget['counters'] });

/** Called by every MF write path (ADR-MF-009): one row per changed entity, fanned out by branch. */
export async function recordMfChange(c: Omit<ChangeInput, 'userIds'> & { userIds?: string[] }): Promise<void> {
  await recordChanges([{ userIds: [], ...c }], undefined, target());
}
export const fanoutUpsert = (entity: string, entityId: string, branchId: string) => recordMfChange({ entity, entityId, op: 'upsert', branchId, fanoutBranchId: branchId });
export const fanoutDelete = (entity: string, entityId: string, branchId: string) => recordMfChange({ entity, entityId, op: 'delete', branchId, fanoutBranchId: branchId, reason: 'scope' });

/** Many changes in one counter step (a scope change touches many rows). */
export const recordMfChanges = (list: (Omit<ChangeInput, 'userIds'> & { userIds?: string[] })[]) => recordChanges(list.map((c) => ({ userIds: [], ...c })), undefined, target());
