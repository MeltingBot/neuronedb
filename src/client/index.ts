// Client du thread principal : proxy RPC vers le Worker de la base. Rien n'est chargé à l'import ;
// le Worker est créé à `open()` et terminé à `close()`.

import { unpackAdjacent, type EdgeInput, type EngineStats, type PackedAdjacent, type TimeWindow } from '../engine';
import { fromShape, NeuroneDBError } from '../errors';
import type { Reply, Request } from '../protocol';

export interface OpenOptions {
  /** Nom de la base (lettres, chiffres, « . », « _ », « - ») : un répertoire OPFS par base. */
  name: string;
  /** Clé brute de 32 octets fournie par l'hôte ; absente : base en clair. NeuroneDB n'en dérive aucune. */
  key?: Uint8Array;
  /** Budget du cache de blocs en clair, en octets (64 Mio par défaut). */
  cacheBytes?: number;
  /** Taille des blocs à la création (64 Kio par défaut). */
  blockBytes?: number;
  /** Attente maximale de fichiers encore pris, en ms (5 000 par défaut). */
  busyTimeoutMs?: number;
  /** Lignes du delta au-delà desquelles il est vidé en segment (50 000 par défaut). */
  deltaMaxRows?: number;
}

class Rpc {
  private next = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(readonly worker: Worker) {
    worker.onmessage = (ev: MessageEvent<Reply>) => {
      const m = ev.data;
      const p = this.pending.get(m.id);
      if (p === undefined) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.result);
      else p.reject(fromShape(m.error));
    };
    worker.onerror = (ev) => {
      ev.preventDefault();
      this.failAll(new NeuroneDBError('CLOSED', `Worker arrêté : ${ev.message}`));
    };
  }

  call<T>(req: Request, transfer: Transferable[] = []): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ id, req }, transfer);
    });
  }

  failAll(err: Error): void {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}

/** Chargement en masse d'une collection d'arêtes, par lots. */
export class BulkLoad {
  constructor(
    private readonly rpc: Rpc,
    private readonly id: number,
  ) {}

  add(batch: EdgeInput[]): Promise<void> {
    return this.rpc.call({ op: 'bulkLoad.add', loader: this.id, batch });
  }

  commit(): Promise<{ nodes: number; edges: number }> {
    return this.rpc.call({ op: 'bulkLoad.commit', loader: this.id });
  }

  abort(): Promise<void> {
    return this.rpc.call({ op: 'bulkLoad.abort', loader: this.id });
  }
}

export class NeuroneDB {
  private closed = false;

  private constructor(private readonly rpc: Rpc) {}

  /** Ouvre (ou crée) une base. Lève une NeuroneDBError typée (WRONG_KEY, BUSY, CORRUPT, FORMAT, INVALID). */
  static async open(opts: OpenOptions): Promise<NeuroneDB> {
    const worker = new Worker(new URL('../worker/index.ts', import.meta.url), { type: 'module', name: `neuronedb:${opts.name}` });
    const rpc = new Rpc(worker);
    // Copie de la clé, transférée au Worker : celle de l'hôte reste à l'hôte.
    const key = opts.key === undefined ? null : new Uint8Array(opts.key);
    try {
      await rpc.call(
        { op: 'open', args: { name: opts.name, key, cacheBytes: opts.cacheBytes, blockBytes: opts.blockBytes, busyTimeoutMs: opts.busyTimeoutMs, deltaMaxRows: opts.deltaMaxRows } },
        key === null ? [] : [key.buffer],
      );
    } catch (err) {
      worker.terminate();
      throw err;
    }
    return new NeuroneDB(rpc);
  }

  private call<T>(req: Request): Promise<T> {
    if (this.closed) return Promise.reject(new NeuroneDBError('CLOSED', 'Base fermée'));
    return this.rpc.call<T>(req);
  }

  /** Commence le chargement en masse d'une collection d'arêtes (une fois par collection pour l'instant). */
  async bulkLoad(collection: string): Promise<BulkLoad> {
    return new BulkLoad(this.rpc, await this.call<number>({ op: 'bulkLoad.begin', collection }));
  }

  /** Paires (nœud demandé, voisin) des arêtes de la fenêtre, dans les deux sens, chaque voisin une fois par nœud. */
  async adjacent(collection: string, ids: string[], opts: { window?: TimeWindow } = {}): Promise<[string, string][]> {
    return unpackAdjacent(ids, await this.call<PackedAdjacent>({ op: 'adjacent', collection, ids, window: opts.window }));
  }

  /**
   * Écrit des arêtes (nouvelles ou retouchées) en une transaction du delta ; dans un lot, le dernier
   * document d'un id l'emporte. Grouper les écritures : une transaction par lot, pas par document.
   */
  putMany(collection: string, docs: EdgeInput[]): Promise<void> {
    return this.call({ op: 'putMany', collection, docs });
  }

  /** Supprime des arêtes par id, en une transaction du delta ; un id inconnu est ignoré. */
  deleteMany(collection: string, ids: string[]): Promise<void> {
    return this.call({ op: 'deleteMany', collection, ids });
  }

  /** Vide le delta en segments (sinon fait automatiquement au-delà de `deltaMaxRows`). */
  flush(): Promise<void> {
    return this.call({ op: 'flush' });
  }

  /** Arête d'id donné, ou null. */
  get(collection: string, id: string): Promise<EdgeInput | null> {
    return this.call({ op: 'get', collection, id });
  }

  /** Nœuds atteints en au plus `depth` sauts (sans le nœud de départ), par ordre de découverte. */
  neighbors(collection: string, id: string, opts: { depth?: number; window?: TimeWindow; limit?: number } = {}): Promise<string[]> {
    return this.call({ op: 'neighbors', collection, id, ...opts });
  }

  stats(): Promise<EngineStats> {
    return this.call({ op: 'stats' });
  }

  /** Ferme la base (handles relâchés, cache effacé), puis termine le Worker. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.rpc.call({ op: 'close' });
    } finally {
      this.rpc.worker.terminate();
      this.rpc.failAll(new NeuroneDBError('CLOSED', 'Base fermée'));
    }
  }
}
