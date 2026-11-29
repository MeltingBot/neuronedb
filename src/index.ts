// API publique de NeuroneDB. Ce module ne fait rien à l'import (`sideEffects: false`) : le Worker et
// le stockage ne sont créés qu'à `NeuroneDB.open()`.

export { NeuroneDB, BulkLoad, type EmbeddingProvider, type OpenOptions } from './client/index';
export { NeuroneDBError, WrongKeyError, type ConflictInfo, type ErrorCode, type FormatInfo } from './errors';
export { DEFAULT_EDGE_FIELDS, UNDATED } from './shared';
export type { CollectionInfo, CollectionStats, CommitProgress, Contact, ContactSide, Direction, Doc, EdgeCursor, EdgeFields, EdgeInput, EngineStats, Json, LiveQuery, TimeWindow, WriteOp } from './engine';
export type { IndexExpr, IndexSpec, IntervalExpr } from './indexes/specs';
export type { Cast, ValuePick, ValueSpec } from './planner/values';
export type { QueryExpr, QueryLeaf, QueryOp, QueryFold } from './planner/query';
export type { Condition, Scalar } from './indexes/fields';
export type { Rect } from './storage/points';
