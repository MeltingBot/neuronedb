// Messages entre le client (thread principal) et le Worker.

import type { Doc, EdgeFields, TimeWindow } from './engine';
import type { Condition } from './indexes/fields';
import type { ErrorShape } from './errors';

export interface OpenArgs {
  name: string;
  key: Uint8Array | null;
  cacheBytes?: number;
  blockBytes?: number;
  busyTimeoutMs?: number;
  deltaMaxRows?: number;
  bulkChunkDocs?: number;
  maxSegments?: number;
}

export type Request =
  | { op: 'open'; args: OpenArgs }
  | { op: 'ensureCollection'; collection: string; edges: EdgeFields | null }
  | { op: 'bulkLoad.begin'; collection: string; edges: EdgeFields | null }
  | { op: 'bulkLoad.add'; loader: number; batch: Doc[] }
  | { op: 'bulkLoad.commit'; loader: number }
  | { op: 'bulkLoad.abort'; loader: number }
  | { op: 'adjacent'; collection: string; ids: string[]; window?: TimeWindow }
  | { op: 'get'; collection: string; id: string }
  | { op: 'getMany'; collection: string; ids: string[] }
  | { op: 'putMany'; collection: string; docs: Doc[] }
  | { op: 'deleteMany'; collection: string; ids: string[] }
  | { op: 'flush' }
  | { op: 'compact'; collection: string }
  | { op: 'ensureIndex'; collection: string; path: string; fold?: boolean }
  | { op: 'find'; collection: string; where: Record<string, Condition>; limit?: number; after?: string | null }
  | { op: 'neighbors'; collection: string; id: string; depth?: number; window?: TimeWindow; limit?: number }
  | { op: 'stats' }
  | { op: 'close' };

export type Reply = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: ErrorShape };
