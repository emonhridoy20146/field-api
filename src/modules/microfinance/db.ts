import mongoose, { type Model, type Schema } from 'mongoose';
import { ctx } from '../../core/context/index.js';

/**
 * The MF database (ADR-MF-003): a separate database (`MF_DB_NAME`) on the same cluster, reached through its own
 * mongoose connection object, so no MF model is ever bound to the Howlader connection and no query joins across them.
 */
export const mfConn = () => mongoose.connection.useDb(ctx().config.MF_DB_NAME, { useCache: true });

/** Registers (once) and returns a model on the MF connection. */
// MF documents are loosely typed on purpose: schemas are small and the services validate input with zod, so the
// inferred mongoose types add noise (union results from `lean()`) without catching real bugs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type MfDoc = Record<string, any>;
export function mfModel(name: string, schema: Schema): Model<MfDoc> {
  const c = mfConn();
  return (c.models[name] as Model<MfDoc> | undefined) ?? c.model<MfDoc>(name, schema);
}
