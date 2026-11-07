// Moteur NeuroneDB (DESIGN §5), indépendant du Worker : il ne voit qu'un répertoire de fichiers
// synchrones (`Dir`). Le Worker (src/worker/) l'instancie sur OPFS ; les tests, sur un répertoire
// en mémoire.
//
// Première tranche de la P1 : collections d'arêtes chargées en masse dans un segment immuable,
// parcours de voisinage, chiffrement par blocs, cache borné, manifeste. Pas encore de delta : une
// collection est chargée une fois.

import { EdgeBuffer } from './indexes/adjacency/csr';
import { DEFAULT_BLOCK_BYTES } from './crypto/blocks';
import { NeuroneDBError } from './errors';
import { BlockCache, type CacheStats } from './storage/cache';
import { FileBusyError, type Dir } from './storage/fs';
import { Manifest } from './storage/manifest';
import { EdgeSegment, FILE_ROLES, NAME_CACHE_ENTRIES, writeEdgeSegment, type SegmentMeta } from './storage/segment';
import { Dictionary } from './storage/columns';

/** Arête chargée en masse : deux identifiants de nœuds et un horodatage en millisecondes. */
export interface EdgeInput {
  from: string;
  to: string;
  /** Millisecondes depuis l'époque Unix (entier ≥ 0, avant 2106). */
  at: number;
}

/** Fenêtre de temps inclusive, en millisecondes. */
export type TimeWindow = readonly [number, number];

export interface EngineOptions {
  /** Clé brute de 32 octets ; absente : base en clair. */
  key?: Uint8Array | null;
  /** Budget du cache de blocs en clair, en octets (64 Mio par défaut). */
  cacheBytes?: number;
  /** Taille des blocs à la création d'une base (64 Kio par défaut) ; ensuite, celle de la base. */
  blockBytes?: number;
  /** Attente maximale de fichiers encore pris (Worker précédent pas encore libéré), en ms. */
  busyTimeoutMs?: number;
  /** Entrées au plus du cache d'identifiants, par collection (65 536 par défaut ; 0 : désactivé). */
  nameCacheEntries?: number;
}

export const DEFAULT_CACHE_BYTES = 64 * 2 ** 20;
export const DEFAULT_SEGMENT_BLOCK_BYTES = 64 * 1024;

interface Body {
  blockBytes: number;
  collections: Record<string, SegmentMeta>;
}

export interface EngineStats {
  cacheBudgetBytes: number;
  /** Mémoire fixe du cache (arène et zone de travail). */
  cacheAllocatedBytes: number;
  /** Structures résidentes hors cache : offsets du CSR, bornes de l'index trié des identifiants. */
  residentBytes: number;
  /** Identifiants en clair gardés par le cache d'identifiants (borné, par segment). */
  cachedNames: number;
  blockBytes: number;
  encrypted: boolean;
  generation: number;
  collections: Record<string, { nodes: number; edges: number }>;
  /** Compteurs du cache depuis le dernier appel à `stats`. */
  cache: CacheStats;
  /** Tas JS du contexte du moteur, si le navigateur l'expose (`performance.memory`, Chromium) ; sinon null. */
  heapBytes: number | null;
}

const ALL_TIME: TimeWindow = [-Infinity, Infinity];
/** Entrées de CSR copiées au plus par lot d'un parcours (10 octets chacune). */
const MAX_COPY_ENTRIES = 1 << 20;

function checkWindow(w: TimeWindow): void {
  if (!Array.isArray(w) || w.length !== 2 || !(w[0] <= w[1])) throw new NeuroneDBError('INVALID', 'Fenêtre de temps invalide : [début, fin] attendu, début ≤ fin');
}

export class Engine {
  private segments = new Map<string, EdgeSegment>();
  private stamp = new Int32Array(0);
  private stampValue = 0;
  private loading = new Set<string>();
  private closed = false;

  private constructor(
    private readonly dir: Dir,
    private readonly manifest: Manifest<Body>,
    private body: Body,
    private readonly cache: BlockCache,
    private readonly cacheBudget: number,
    private readonly nameCap: number,
  ) {}

  /** Ouvre (ou crée) la base du répertoire. */
  static async open(dir: Dir, opts: EngineOptions = {}): Promise<Engine> {
    const key = opts.key ?? null;
    if (key !== null && (!(key instanceof Uint8Array) || key.length !== 32)) throw new NeuroneDBError('INVALID', 'Clé de 32 octets attendue');
    const cacheBytes = opts.cacheBytes ?? DEFAULT_CACHE_BYTES;
    if (!Number.isFinite(cacheBytes) || cacheBytes <= 0) throw new NeuroneDBError('INVALID', 'Budget de cache invalide');
    const deadline = Date.now() + (opts.busyTimeoutMs ?? 5000);
    for (;;) {
      try {
        return await Engine.tryOpen(dir, key, cacheBytes, opts.blockBytes ?? DEFAULT_SEGMENT_BLOCK_BYTES, opts.nameCacheEntries ?? NAME_CACHE_ENTRIES);
      } catch (err) {
        if (!(err instanceof FileBusyError)) throw err;
        if (Date.now() > deadline) throw new NeuroneDBError('BUSY', 'Fichiers de la base encore pris (autre onglet, ou Worker précédent pas encore libéré)');
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  private static async tryOpen(dir: Dir, key: Uint8Array | null, cacheBytes: number, blockBytes: number, nameCap: number): Promise<Engine> {
    const found = await Manifest.open<Body>(dir, key);
    let manifest: Manifest<Body>;
    let body: Body;
    if (found === null) {
      manifest = await Manifest.create<Body>(dir, key);
      body = { blockBytes, collections: {} };
    } else {
      ({ manifest, body } = found);
    }
    const cache = new BlockCache(cacheBytes, body.blockBytes);
    const engine = new Engine(dir, manifest, body, cache, cacheBytes, nameCap);
    try {
      for (const [name, meta] of Object.entries(body.collections)) engine.segments.set(name, await EdgeSegment.open(dir, manifest.ring, cache, meta, nameCap));
      await engine.removeOrphans();
    } catch (err) {
      engine.closeSegments();
      throw err;
    }
    return engine;
  }

  /** Supprime les fichiers qu'aucun manifeste ne référence (chargement interrompu avant publication). */
  private async removeOrphans(): Promise<void> {
    const live = new Set<string>(['manifest-0', 'manifest-1']);
    for (const meta of Object.values(this.body.collections)) for (const role of FILE_ROLES) live.add(meta.files[role]);
    for (const name of await this.dir.list()) if (!live.has(name)) await this.dir.remove(name);
  }

  private check(): void {
    if (this.closed) throw new NeuroneDBError('CLOSED', 'Base fermée');
  }

  private segment(collection: string): EdgeSegment {
    this.check();
    const s = this.segments.get(collection);
    if (s === undefined) throw new NeuroneDBError('INVALID', `Collection inconnue : ${collection}`);
    return s;
  }

  // ---------- chargement en masse ----------

  /** Chargeur d'une collection d'arêtes : `add` par lots, puis `commit` écrit le segment et le publie. */
  bulkLoad(collection: string): BulkLoader {
    this.check();
    if (typeof collection !== 'string' || collection === '') throw new NeuroneDBError('INVALID', 'Nom de collection invalide');
    if (this.segments.has(collection) || this.loading.has(collection)) {
      throw new NeuroneDBError('INVALID', `Collection déjà chargée : ${collection} (les ajouts relèveront du delta)`);
    }
    this.loading.add(collection);
    return new BulkLoader(this, collection);
  }

  /** @internal Écrit le segment, le publie dans le manifeste, puis l'ouvre. */
  async publishEdges(collection: string, names: string[], edges: EdgeBuffer): Promise<SegmentMeta> {
    this.check();
    try {
      const meta = await writeEdgeSegment(this.dir, this.manifest.ring, this.body.blockBytes, names, edges);
      const body: Body = { ...this.body, collections: { ...this.body.collections, [collection]: meta } };
      await this.manifest.publish(body);
      this.body = body;
      this.segments.set(collection, await EdgeSegment.open(this.dir, this.manifest.ring, this.cache, meta, this.nameCap));
      return meta;
    } finally {
      this.loading.delete(collection);
    }
  }

  /** @internal */
  abandon(collection: string): void {
    this.loading.delete(collection);
  }

  // ---------- parcours ----------

  private nextStamp(n: number): number {
    if (this.stamp.length < n) this.stamp = new Int32Array(n);
    if (++this.stampValue === 0x7fffffff) (this.stamp.fill(0), (this.stampValue = 1));
    return this.stampValue;
  }

  /**
   * Voisins de chaque nœud demandé dans la fenêtre : ids denses, par nœud, dans l'ordre du CSR
   * (horodatage), chaque voisin une fois par nœud. Mêmes résultats que `expand` des bancs.
   */
  private async neighborIds(seg: EdgeSegment, nodes: Int32Array, w: TimeWindow): Promise<number[][]> {
    const all = w[0] <= seg.meta.minKey && w[1] >= seg.meta.maxKey;
    const out: number[][] = new Array(nodes.length);
    // Nœuds traités par id croissant (localité des blocs), par lots de copies bornées.
    const order = Array.from(nodes.keys()).filter((k) => nodes[k]! >= 0).sort((a, b) => nodes[a]! - nodes[b]! || a - b);
    let i = 0;
    while (i < order.length) {
      const batch: number[] = [];
      let entries = 0;
      while (i < order.length) {
        const u = nodes[order[i]!]!;
        const len = seg.offsets[u + 1]! - seg.offsets[u]!;
        if (batch.length > 0 && entries + len > MAX_COPY_ENTRIES) break;
        batch.push(order[i]!);
        entries += len;
        i++;
      }
      const r = await seg.ranges(batch.map((k) => nodes[k]!));
      batch.forEach((k, j) => {
        const a = r.starts[j]!;
        const b = r.starts[j + 1]!;
        let lo = a;
        if (!all) {
          let hi = b;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (r.sec[mid]! * 1000 + r.ms[mid]! < w[0]) lo = mid + 1;
            else hi = mid;
          }
        }
        const mark = this.nextStamp(seg.meta.n);
        const list: number[] = [];
        for (let x = lo; x < b; x++) {
          if (!all && r.sec[x]! * 1000 + r.ms[x]! > w[1]) break;
          const v = r.nbr[x]!;
          if (this.stamp[v] === mark) continue;
          this.stamp[v] = mark;
          list.push(v);
        }
        out[k] = list;
      });
      r.nbr.fill(0);
      r.sec.fill(0);
      r.ms.fill(0);
    }
    return out;
  }

  /**
   * Paires (nœud demandé, voisin) des arêtes de la fenêtre, dans les deux sens : dans l'ordre des
   * nœuds demandés, puis par horodatage, chaque voisin une fois par nœud. Les nœuds inconnus sont ignorés.
   */
  async adjacent(collection: string, ids: readonly string[], window: TimeWindow = ALL_TIME): Promise<[string, string][]> {
    return unpackAdjacent(ids, await this.adjacentPacked(collection, ids, window));
  }

  /** Forme compacte d'`adjacent` (transport Worker → client) : nombre de voisins par nœud demandé, puis les voisins. */
  async adjacentPacked(collection: string, ids: readonly string[], window: TimeWindow = ALL_TIME): Promise<PackedAdjacent> {
    const seg = this.segment(collection);
    checkWindow(window);
    const nodes = await seg.lookup(ids);
    const lists = await this.neighborIds(seg, nodes, window);
    let total = 0;
    for (const l of lists) if (l !== undefined) total += l.length;
    const flat = new Uint32Array(total);
    let at = 0;
    for (const l of lists) if (l !== undefined) for (const v of l) flat[at++] = v;
    const counts = new Uint32Array(ids.length);
    lists.forEach((l, k) => (counts[k] = l?.length ?? 0));
    return { counts, neighbors: await seg.names(flat) };
  }

  /** Nœuds atteints depuis `id` en au plus `depth` sauts dans la fenêtre (sans `id`), par ordre de découverte. */
  async neighbors(collection: string, id: string, opts: { depth?: number; window?: TimeWindow; limit?: number } = {}): Promise<string[]> {
    const seg = this.segment(collection);
    const depth = opts.depth ?? 1;
    const window = opts.window ?? ALL_TIME;
    const limit = opts.limit ?? Infinity;
    if (!Number.isInteger(depth) || depth < 0) throw new NeuroneDBError('INVALID', 'Profondeur invalide');
    checkWindow(window);
    const [start] = await seg.lookup([id]);
    if (start === undefined || start < 0 || depth === 0) return [];
    const seen = new Uint8Array(seg.meta.n);
    seen[start] = 1;
    const found: number[] = [];
    let frontier = [start];
    for (let d = 0; d < depth && frontier.length > 0 && found.length < limit; d++) {
      const lists = await this.neighborIds(seg, Int32Array.from(frontier), window);
      const next: number[] = [];
      for (const l of lists) {
        for (const v of l) {
          if (seen[v]) continue;
          seen[v] = 1;
          next.push(v);
          found.push(v);
          if (found.length >= limit) break;
        }
        if (found.length >= limit) break;
      }
      frontier = next;
    }
    return seg.names(found);
  }

  // ---------- état ----------

  stats(): EngineStats {
    this.check();
    const collections: EngineStats['collections'] = {};
    let resident = 0;
    let cachedNames = 0;
    for (const [name, seg] of this.segments) {
      collections[name] = { nodes: seg.meta.n, edges: seg.meta.edges };
      resident += seg.residentBytes;
      cachedNames += seg.cachedNames;
    }
    return {
      cacheBudgetBytes: this.cacheBudget,
      cacheAllocatedBytes: this.cache.allocatedBytes,
      residentBytes: resident,
      cachedNames,
      blockBytes: this.body.blockBytes,
      encrypted: this.manifest.ring !== null,
      generation: this.manifest.currentGeneration,
      collections,
      cache: this.cache.takeStats(),
      heapBytes: (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null,
    };
  }

  private closeSegments(): void {
    for (const s of this.segments.values()) s.close();
    this.segments.clear();
    this.cache.clear();
  }

  /** Ferme tous les fichiers (les handles synchrones sont relâchés tout de suite) et efface le cache. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeSegments();
    this.manifest.ring?.close();
  }
}

export interface PackedAdjacent {
  counts: Uint32Array;
  neighbors: string[];
}

/** Paires (nœud demandé, voisin) à partir de la forme compacte. */
export function unpackAdjacent(ids: readonly string[], p: PackedAdjacent): [string, string][] {
  const out: [string, string][] = new Array(p.neighbors.length);
  let at = 0;
  for (let k = 0; k < ids.length; k++) for (let j = 0; j < p.counts[k]!; j++) out[at] = [ids[k]!, p.neighbors[at++]!];
  return out;
}

export class BulkLoader {
  private names = new Dictionary();
  private edges = new EdgeBuffer();
  private done = false;

  constructor(
    private readonly engine: Engine,
    readonly collection: string,
  ) {}

  /** Ajoute un lot d'arêtes ; un lot invalide est refusé en entier. */
  add(batch: readonly EdgeInput[]): void {
    if (this.done) throw new NeuroneDBError('CLOSED', 'Chargement déjà terminé');
    for (const e of batch) {
      if (typeof e?.from !== 'string' || typeof e.to !== 'string' || e.from === '' || e.to === '') throw new NeuroneDBError('INVALID', 'Arête invalide : from et to doivent être des chaînes non vides');
      if (!Number.isInteger(e.at) || e.at < 0 || e.at >= 2 ** 32 * 1000) throw new NeuroneDBError('INVALID', `Horodatage invalide : ${String(e.at)}`);
    }
    for (const e of batch) this.edges.push(this.names.intern(e.from), this.names.intern(e.to), e.at);
  }

  get count(): number {
    return this.edges.length;
  }

  /** Écrit le segment et le publie ; rend le nombre de nœuds et d'arêtes. */
  async commit(): Promise<{ nodes: number; edges: number }> {
    if (this.done) throw new NeuroneDBError('CLOSED', 'Chargement déjà terminé');
    this.done = true;
    const meta = await this.engine.publishEdges(this.collection, this.names.values, this.edges);
    this.names = new Dictionary();
    this.edges = new EdgeBuffer();
    return { nodes: meta.n, edges: meta.edges };
  }

  /** Abandonne le chargement sans rien publier. */
  abort(): void {
    if (this.done) return;
    this.done = true;
    this.engine.abandon(this.collection);
  }
}
