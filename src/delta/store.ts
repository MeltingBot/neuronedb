// Delta (DESIGN §5, option D1) : une petite base SQLite3MultipleCiphers qui reçoit les écritures
// courantes (ajouts, retouches, suppressions) entre deux vidages en segment. Elle ne sert qu'à la
// durabilité : les lectures passent par le miroir en mémoire du moteur, reconstruit à l'ouverture.
//
// Chaque ligne porte le numéro `seq` de la transaction qui l'a écrite. Un vidage publie le manifeste
// avec `flushedSeq`, puis supprime les lignes de seq <= flushedSeq ; l'ouverture rejoue cette
// suppression (crash entre les deux). Le compteur ne redescend jamais sous `flushedSeq`.

import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { NeuroneDBError } from '../errors';

export const DELTA_SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE docs (
  coll TEXT NOT NULL,
  id TEXT NOT NULL,
  body TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (coll, id)
) WITHOUT ROWID;
CREATE TABLE masks (
  coll TEXT NOT NULL,
  seg TEXT NOT NULL,
  id TEXT NOT NULL,
  u INTEGER NOT NULL,
  v INTEGER NOT NULL,
  at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (coll, seg, id)
) WITHOUT ROWID;
PRAGMA user_version = ${DELTA_SCHEMA_VERSION};
`;

/** Document du delta : son corps JSON complet (id compris), en texte. */
export interface DeltaDoc {
  coll: string;
  id: string;
  body: string;
}

/**
 * Masque : la version d'un document rangée dans un segment plus ancien est cachée (retouchée ou
 * supprimée depuis). `u`, `v` : ids denses de ses extrémités dans ce segment ; `at` : son horodatage.
 */
export interface DeltaMask {
  coll: string;
  seg: string;
  id: string;
  u: number;
  v: number;
  at: number;
}

/** Écritures d'une transaction : documents écrits, documents du delta supprimés, masques ajoutés. */
export interface DeltaBatch {
  puts: DeltaDoc[];
  deletes: { coll: string; id: string }[];
  masks: DeltaMask[];
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export class DeltaStore {
  private constructor(
    private readonly db: Database,
    /** Dernier seq attribué. */
    private seq: number,
    readonly deltaId: string,
  ) {}

  /**
   * Ouvre (ou crée) le delta. `key` : sous-clé brute de 32 octets (mise à zéro par l'appelant) ; null :
   * en clair. `expectedId` : l'id rangé dans le manifeste ; null pour une base neuve (le delta est
   * alors vidé de tout reste d'une création interrompue, et reçoit un nouvel id).
   */
  static open(sqlite3: Sqlite3Static, vfs: string, filename: string, key: Uint8Array | null, expectedId: string | null, floorSeq: number): DeltaStore {
    let db: Database;
    try {
      db = new sqlite3.oo1.DB({ filename, flags: 'c', vfs });
    } catch (err) {
      throw new NeuroneDBError('CORRUPT', `Delta illisible : ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      // La chaîne du pragma ne peut pas être effacée de la mémoire (écart noté au DESIGN).
      if (key !== null) db.exec(`PRAGMA cipher = 'chacha20'; PRAGMA key = 'raw:${hex(key)}';`);
      let version: number;
      try {
        // PRAGMA key répond toujours : seule une lecture révèle une mauvaise clé. La clé maîtresse ayant
        // déjà été validée par le manifeste, un refus ici est une corruption (ou un delta étranger).
        version = db.selectValue('PRAGMA user_version') as number;
      } catch (err) {
        throw new NeuroneDBError('CORRUPT', `Delta illisible (clé ou contenu) : ${err instanceof Error ? err.message : String(err)}`);
      }
      db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;');
      if (version > DELTA_SCHEMA_VERSION) throw new NeuroneDBError('FORMAT', `Delta au schéma ${version}, plus récent que ${DELTA_SCHEMA_VERSION}`);
      if (version !== 0 && version < DELTA_SCHEMA_VERSION) throw new NeuroneDBError('FORMAT', `Delta au schéma ${version}, sans migration vers ${DELTA_SCHEMA_VERSION} (base d'avant les documents JSON : à recréer)`);
      if (version === 0) {
        if (expectedId !== null) throw new NeuroneDBError('CORRUPT', 'Delta manquant : la base en attend un');
        db.exec(SCHEMA);
      }
      const meta = new Map(db.selectArrays('SELECT k, v FROM meta').map((r) => [String(r[0]), String(r[1])]));
      let id = meta.get('deltaId') ?? null;
      if (expectedId === null) {
        // Base neuve : tout reste d'une création interrompue est effacé.
        id = crypto.randomUUID();
        db.exec('BEGIN IMMEDIATE');
        db.exec('DELETE FROM docs; DELETE FROM masks; DELETE FROM meta;');
        db.exec({ sql: "INSERT INTO meta (k, v) VALUES ('deltaId', ?), ('seq', ?)", bind: [id, String(floorSeq)] });
        db.exec('COMMIT');
      } else if (id !== expectedId) {
        throw new NeuroneDBError('CORRUPT', "Delta d'une autre base");
      }
      const seq = Math.max(Number(meta.get('seq') ?? '0'), floorSeq);
      return new DeltaStore(db, seq, id!);
    } catch (err) {
      if (db.isOpen()) db.close();
      throw err;
    }
  }

  /** Toutes les lignes, pour reconstruire le miroir en mémoire. */
  load(): { docs: DeltaDoc[]; masks: DeltaMask[] } {
    const docs = this.db.selectArrays('SELECT coll, id, body FROM docs').map((r) => ({ coll: String(r[0]), id: String(r[1]), body: String(r[2]) }));
    const masks = this.db.selectArrays('SELECT coll, seg, id, u, v, at FROM masks').map((r) => ({
      coll: String(r[0]),
      seg: String(r[1]),
      id: String(r[2]),
      u: Number(r[3]),
      v: Number(r[4]),
      at: Number(r[5]),
    }));
    return { docs, masks };
  }

  /** Applique un lot en une transaction ; rend son seq. En cas d'échec, rien n'est écrit. */
  apply(batch: DeltaBatch): number {
    const seq = this.seq + 1;
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const del = db.prepare('DELETE FROM docs WHERE coll = ? AND id = ?');
      const put = db.prepare('INSERT OR REPLACE INTO docs (coll, id, body, seq) VALUES (?, ?, ?, ?)');
      const mask = db.prepare('INSERT OR REPLACE INTO masks (coll, seg, id, u, v, at, seq) VALUES (?, ?, ?, ?, ?, ?, ?)');
      try {
        for (const d of batch.deletes) del.bind([d.coll, d.id]).stepReset();
        for (const d of batch.puts) put.bind([d.coll, d.id, d.body, seq]).stepReset();
        for (const m of batch.masks) mask.bind([m.coll, m.seg, m.id, m.u, m.v, m.at, seq]).stepReset();
      } finally {
        del.finalize();
        put.finalize();
        mask.finalize();
      }
      db.exec({ sql: "UPDATE meta SET v = ? WHERE k = 'seq'", bind: [String(seq)] });
      db.exec('COMMIT');
    } catch (err) {
      if (db.isOpen()) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // La transaction est déjà annulée.
        }
      }
      throw err;
    }
    this.seq = seq;
    return seq;
  }

  /** Dernier seq attribué : c'est le `flushedSeq` d'un vidage de tout le delta. */
  get lastSeq(): number {
    return this.seq;
  }

  /** Supprime les lignes déjà vidées en segment (seq <= flushedSeq). Idempotent. */
  purge(flushedSeq: number): void {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec({ sql: 'DELETE FROM docs WHERE seq <= ?', bind: [flushedSeq] });
      db.exec({ sql: 'DELETE FROM masks WHERE seq <= ?', bind: [flushedSeq] });
      db.exec('COMMIT');
    } catch (err) {
      if (db.isOpen()) db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    if (this.db.isOpen()) this.db.close();
  }
}
