// Messages entre le client (thread principal) et le Worker.

import type { EdgeInput, TimeWindow } from './engine';
import type { ErrorShape } from './errors';

export interface OpenArgs {
  name: string;
  key: Uint8Array | null;
  cacheBytes?: number;
  blockBytes?: number;
  busyTimeoutMs?: number;
  deltaMaxRows?: number;
}

export type Request =
  | { op: 'open'; args: OpenArgs }
  | { op: 'bulkLoad.begin'; collection: string }
  | { op: 'bulkLoad.add'; loader: number; batch: EdgeInput[] }
  | { op: 'bulkLoad.commit'; loader: number }
  | { op: 'bulkLoad.abort'; loader: number }
  | { op: 'adjacent'; collection: string; ids: string[]; window?: TimeWindow }
  | { op: 'get'; collection: string; id: string }
  | { op: 'putMany'; collection: string; docs: EdgeInput[] }
  | { op: 'deleteMany'; collection: string; ids: string[] }
  | { op: 'flush' }
  | { op: 'neighbors'; collection: string; id: string; depth?: number; window?: TimeWindow; limit?: number }
  | { op: 'stats' }
  | { op: 'close' };

export type Reply = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: ErrorShape };
