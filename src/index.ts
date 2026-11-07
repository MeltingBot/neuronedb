// API publique de NeuroneDB. Ce module ne fait rien à l'import (`sideEffects: false`) : le Worker et
// le stockage ne sont créés qu'à `NeuroneDB.open()`.

export { NeuroneDB, BulkLoad, type OpenOptions } from './client/index';
export { NeuroneDBError, WrongKeyError, type ErrorCode } from './errors';
export type { EdgeInput, EngineStats, TimeWindow } from './engine';
