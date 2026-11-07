/// <reference lib="webworker" />
// Banc 6, option D1 (BIGDATA.md §2 et §9) : un delta dans une petite base SQLite3MultipleCiphers sur
// opfs-sahpool. Un Worker = une connexion. La page pilote (delta-main.ts) envoie des commandes
// et peut terminer le Worker à tout moment, y compris au milieu d'une transaction.

import type { Database, SAHPoolUtil, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { opfsInventory, plaintextScan } from './opfs';

const DB_NAME = '/delta.sqlite3';
const MC_VFS = 'multipleciphers-opfs-sahpool';
const SCHEMA_VERSION = 1;

/** Schéma minimal d'un delta : documents JSON, plus les colonnes indexées pour la fusion avec les segments. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS docs (
  id TEXT PRIMARY KEY,
  caller TEXT NOT NULL,
  callee TEXT NOT NULL,
  ts INTEGER NOT NULL,
  body TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS docs_caller_ts ON docs (caller, ts);
CREATE INDEX IF NOT EXISTS docs_callee_ts ON docs (callee, ts);
PRAGMA user_version = ${SCHEMA_VERSION};
`;

export type DeltaCommand =
  | { op: 'open'; key: Uint8Array | null; create: boolean }
  | { op: 'write'; from: number; count: number; perTx: number; tag: string; pad?: number }
  | { op: 'update'; from: number; count: number; perTx: number; tag: string }
  | { op: 'delete'; from: number; count: number }
  | { op: 'get'; n: number }
  | {
      op: 'longTx';
      /** Retouche ces documents déjà validés (leurs anciennes pages partent dans le journal)… */
      updateFrom: number;
      updateCount: number;
      /** … puis insère ceux-ci, en signalant l'avancement toutes les `progressEvery` lignes. */
      insertFrom: number;
      insertCount: number;
      progressEvery: number;
      tag: string;
    }
  | { op: 'check' }
  | { op: 'countTag'; tag: string }
  | { op: 'pragmas' }
  | { op: 'close' }
  | { op: 'inventory' }
  | { op: 'scan'; markers: string[] }
  | { op: 'wipe' }
  | { op: 'waitFree'; timeoutMs: number };

export type DeltaReply = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string; code?: number };
/** `at` : Date.now() dans le Worker, pour comparer à l'heure de réception dans la page. */
export type DeltaEvent = ({ event: 'progress'; done: number } | { event: 'committing' } | { event: 'committed' }) & { at: number };

interface McCapi {
  sqlite3mc_vfs_create(vfs: string, makeDefault: number): number;
  sqlite3mc_version(): string;
}

let sqlite3: Sqlite3Static | null = null;
let db: Database | null = null;
let pool: SAHPoolUtil | null = null;

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const pad = (n: number) => String(n).padStart(8, '0');

/** Document simulé n (déterministe) ; `tag` est le marqueur cherché en clair sur le disque. */
function doc(n: number, tag: string, padBytes = 0) {
  const caller = `+3361${pad((n * 7919) % 99_991)}`;
  const callee = `+3362${pad((n * 104_729) % 99_989)}`;
  const ts = 1_700_000_000_000 + n * 60_000;
  const body = JSON.stringify({
    caller,
    callee,
    ts,
    duration: (n * 37) % 3600,
    cell: `208-01-${(n * 13) % 5000}`,
    text: `${tag} rendez-vous confirmé pour la livraison numéro ${n}${padBytes > 0 ? ' ' + 'z'.repeat(padBytes) : ''}`,
  });
  return { id: `d${pad(n)}`, caller, callee, ts, body };
}

async function open(key: Uint8Array | null, create: boolean): Promise<unknown> {
  const t0 = performance.now();
  if (sqlite3 === null) {
    sqlite3 = await (await import('../vendor/sqlite3mc-2.6.1-simd128/sqlite3.mjs')).default();
    pool = await sqlite3.installOpfsSAHPoolVfs({ initialCapacity: 6 });
    const rc = (sqlite3.capi as unknown as McCapi).sqlite3mc_vfs_create('opfs-sahpool', 0);
    if (rc !== 0) throw new Error(`sqlite3mc_vfs_create : code ${rc}`);
  }
  const tInit = performance.now();
  const conn = new sqlite3.oo1.DB({ filename: DB_NAME, flags: create ? 'c' : 'w', vfs: MC_VFS });
  try {
    if (key !== null) conn.exec(`PRAGMA cipher = 'chacha20'; PRAGMA key = 'raw:${hex(key)}';`);
    // PRAGMA key répond toujours ok : seule une lecture révèle une mauvaise clé (ou une base chiffrée ouverte sans clé).
    const version = conn.selectValue('PRAGMA user_version') as number;
    if (version > SCHEMA_VERSION) throw new Error(`Schéma ${version} plus récent que ${SCHEMA_VERSION} : ouverture refusée`);
    if (version < SCHEMA_VERSION) conn.exec(SCHEMA);
  } catch (err) {
    conn.close();
    throw err;
  }
  db = conn;
  return {
    initMs: tInit - t0,
    openMs: performance.now() - tInit,
    version: (sqlite3.capi as unknown as McCapi).sqlite3mc_version(),
  };
}

function need(): Database {
  if (db === null) throw new Error('Base non ouverte');
  return db;
}

function inTx(conn: Database, fn: () => void): void {
  conn.exec('BEGIN IMMEDIATE');
  try {
    fn();
    conn.exec('COMMIT');
  } catch (err) {
    if (conn.isOpen()) conn.exec('ROLLBACK');
    throw err;
  }
}

/** Exécute `count` éléments par lots de `perTx`, une transaction par lot ; rend la durée et la latence de chaque validation. */
function batched(count: number, perTx: number, step: (i: number) => void) {
  const conn = need();
  const commits: number[] = [];
  const t0 = performance.now();
  for (let at = 0; at < count; at += perTx) {
    const t = performance.now();
    inTx(conn, () => {
      for (let i = at; i < Math.min(count, at + perTx); i++) step(i);
    });
    commits.push(performance.now() - t);
  }
  return { ms: performance.now() - t0, commits };
}

function write(from: number, count: number, perTx: number, tag: string, padBytes = 0) {
  const st = need().prepare('INSERT OR REPLACE INTO docs (id, caller, callee, ts, body) VALUES (?, ?, ?, ?, ?)');
  try {
    return batched(count, perTx, (i) => {
      const d = doc(from + i, tag, padBytes);
      st.bind([d.id, d.caller, d.callee, d.ts, d.body]).step();
      st.reset(true);
    });
  } finally {
    st.finalize();
  }
}

function update(from: number, count: number, perTx: number, tag: string) {
  const st = need().prepare('UPDATE docs SET body = ? WHERE id = ?');
  try {
    return batched(count, perTx, (i) => {
      const d = doc(from + i, tag);
      st.bind([d.body, d.id]).step();
      st.reset(true);
    });
  } finally {
    st.finalize();
  }
}

function longTx(c: Extract<DeltaCommand, { op: 'longTx' }>): unknown {
  const conn = need();
  const up = conn.prepare('UPDATE docs SET body = ? WHERE id = ?');
  const ins = conn.prepare('INSERT INTO docs (id, caller, callee, ts, body) VALUES (?, ?, ?, ?, ?)');
  try {
    conn.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < c.updateCount; i++) {
      const d = doc(c.updateFrom + i, c.tag);
      up.bind([d.body, d.id]).step();
      up.reset(true);
    }
    for (let i = 0; i < c.insertCount; i++) {
      const d = doc(c.insertFrom + i, c.tag);
      ins.bind([d.id, d.caller, d.callee, d.ts, d.body]).step();
      ins.reset(true);
      if ((i + 1) % c.progressEvery === 0) self.postMessage({ event: 'progress', done: i + 1, at: Date.now() } satisfies DeltaEvent);
    }
    self.postMessage({ event: 'committing', at: Date.now() } satisfies DeltaEvent);
    conn.exec('COMMIT');
    self.postMessage({ event: 'committed', at: Date.now() } satisfies DeltaEvent);
  } finally {
    up.finalize();
    ins.finalize();
  }
  return null;
}

/** Contrôle d'intégrité, nombre de documents et empreinte FNV-1a de leur contenu (ordre des id). */
function check() {
  const conn = need();
  const integrity = conn.selectArrays('PRAGMA integrity_check').map((r) => String(r[0]));
  let h = 0x811c9dc5;
  let count = 0;
  const st = conn.prepare('SELECT id, body FROM docs ORDER BY id');
  try {
    while (st.step()) {
      const s = `${st.get(0) as string}\u0000${st.get(1) as string}\u0001`;
      for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
      count++;
    }
  } finally {
    st.finalize();
  }
  return { integrity, count, hash: (h >>> 0).toString(16) };
}

function pragmas() {
  const conn = need();
  const one = (p: string) => conn.selectValue(`PRAGMA ${p}`) ?? null;
  return {
    journal_mode: one('journal_mode'),
    synchronous: one('synchronous'),
    page_size: one('page_size'),
    page_count: one('page_count'),
    cache_size: one('cache_size'),
    cipher: one('cipher'),
  };
}

async function wipe(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  for await (const [name] of root as unknown as AsyncIterable<[string, FileSystemHandle]>) {
    await root.removeEntry(name, { recursive: true });
  }
}

/**
 * Attend que tous les fichiers OPFS soient libres : un Worker terminé garde ses handles un moment.
 * Chaque handle de sondage est refermé aussitôt, pour ne rien retenir soi-même.
 */
async function waitFree(timeoutMs: number) {
  const t0 = performance.now();
  const files: FileSystemFileHandle[] = [];
  const walk = async (dir: FileSystemDirectoryHandle): Promise<void> => {
    for await (const [, h] of dir as unknown as AsyncIterable<[string, FileSystemHandle]>) {
      if (h.kind === 'directory') await walk(h as FileSystemDirectoryHandle);
      else files.push(h as FileSystemFileHandle);
    }
  };
  await walk(await navigator.storage.getDirectory());
  for (let probes = 1; ; probes++) {
    let busy = 0;
    for (const f of files) {
      try {
        (await f.createSyncAccessHandle()).close();
      } catch (err) {
        if ((err as Error).name !== 'NoModificationAllowedError') throw err;
        busy++;
      }
    }
    if (busy === 0) return { ms: performance.now() - t0, probes, files: files.length };
    if (performance.now() - t0 > timeoutMs) throw new Error(`${busy} fichiers toujours pris après ${Math.round(performance.now() - t0)} ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function run(c: DeltaCommand): Promise<unknown> {
  switch (c.op) {
    case 'open':
      return open(c.key, c.create);
    case 'write':
      return write(c.from, c.count, c.perTx, c.tag, c.pad);
    case 'update':
      return update(c.from, c.count, c.perTx, c.tag);
    case 'delete': {
      const st = need().prepare('DELETE FROM docs WHERE id = ?');
      try {
        return batched(c.count, c.count, (i) => {
          st.bind([doc(c.from + i, '').id]).step();
          st.reset(true);
        });
      } finally {
        st.finalize();
      }
    }
    case 'get': {
      const t = performance.now();
      const body = need().selectValue('SELECT body FROM docs WHERE id = ?', [doc(c.n, '').id]);
      return { ms: performance.now() - t, found: body !== undefined };
    }
    case 'longTx':
      return longTx(c);
    case 'check':
      return check();
    case 'countTag':
      return need().selectValue('SELECT count(*) FROM docs WHERE instr(body, ?) > 0', [c.tag]);
    case 'pragmas':
      return pragmas();
    case 'close':
      // Fermeture propre : la base, puis les handles du pool, relâchés tout de suite (sans attendre la fin du Worker).
      db?.close();
      db = null;
      pool?.pauseVfs();
      return null;
    case 'inventory':
      return opfsInventory();
    case 'scan':
      return plaintextScan(c.markers);
    case 'wipe':
      return wipe();
    case 'waitFree':
      return waitFree(c.timeoutMs);
  }
}

self.onmessage = async (ev: MessageEvent<{ id: number; cmd: DeltaCommand }>) => {
  const { id, cmd } = ev.data;
  try {
    self.postMessage({ id, ok: true, result: await run(cmd) } satisfies DeltaReply);
  } catch (err) {
    const code = (err as { resultCode?: number }).resultCode;
    self.postMessage({ id, ok: false, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err), code } satisfies DeltaReply);
  }
};
