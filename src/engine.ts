// Moteur NeuroneDB (DESIGN §5), indépendant du Worker : il ne voit qu'un répertoire de fichiers
// synchrones (`Dir`) et, s'il en reçoit un, un delta SQLite3MC. Le Worker (src/worker/) l'instancie
// sur OPFS ; les tests, sur un répertoire en mémoire et le système de fichiers en mémoire de SQLite.
//
// Une collection d'arêtes = des segments immuables (chargement en masse, puis un par vidage du delta)
// + les écritures du delta, gardées en miroir en mémoire. Les versions de documents retouchées ou
// supprimées dans un segment sont cachées par des masques. Lecture = union des segments, moins les
// masques, plus le miroir du delta.

import type { Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { EdgeBuffer } from './indexes/adjacency/csr';
import { DeltaStore, type DeltaDoc, type DeltaMask } from './delta/store';
import { NeuroneDBError } from './errors';
import { BlockCache, type CacheStats } from './storage/cache';
import { FileBusyError, type Dir } from './storage/fs';
import { Manifest } from './storage/manifest';
import { EdgeSegment, FILE_ROLES, NAME_CACHE_ENTRIES, writeEdgeSegment, type SegmentMask, type SegmentMeta } from './storage/segment';
import { Dictionary } from './storage/columns';

/** Arête : un document d'id fourni par l'appelant, deux identifiants de nœuds et un horodatage en millisecondes. */
export interface EdgeInput {
  /** Id du document, unique dans la collection (chaîne non vide). */
  id: string;
  from: string;
  to: string;
  /** Millisecondes depuis l'époque Unix (entier ≥ 0, avant 2106). */
  at: number;
}

/** Fenêtre de temps inclusive, en millisecondes. */
export type TimeWindow = readonly [number, number];

/** Delta fourni par l'hôte du moteur : module SQLite3MC chargé, VFS (chiffré) et nom du fichier. */
export interface DeltaOptions {
  sqlite3: Sqlite3Static;
  vfs: string;
  filename: string;
}

export interface EngineOptions {
  /** Clé brute de 32 octets ; absente : base en clair. */
  key?: Uint8Array | null;
  /** Budget du cache de blocs en clair, en octets (64 Mio par défaut). */
  cacheBytes?: number;
  /** Taille des blocs à la création d'une base (64 Kio par défaut) ; ensuite, celle de la base. */
  blockBytes?: number;
  /** Attente maximale de fichiers encore pris (Worker précédent pas encore libéré), en ms. */
  busyTimeoutMs?: number;
  /** Entrées au plus du cache d'identifiants, par segment (65 536 par défaut ; 0 : désactivé). */
  nameCacheEntries?: number;
  /** Delta des écritures courantes ; sans lui, la base est en lecture et en chargement en masse seulement. */
  delta?: DeltaOptions;
  /** Lignes du delta (documents et masques) au-delà desquelles il est vidé en segment (50 000 par défaut). */
  deltaMaxRows?: number;
  /** @internal Tests : appelé entre la publication d'un vidage et la purge du delta. */
  afterFlushPublish?: () => void;
}

export const DEFAULT_CACHE_BYTES = 64 * 2 ** 20;
export const DEFAULT_SEGMENT_BLOCK_BYTES = 64 * 1024;
export const DEFAULT_DELTA_MAX_ROWS = 50_000;

interface Body {
  blockBytes: number;
  /** Segments de chaque collection, du plus ancien au plus récent. */
  collections: Record<string, { segments: SegmentMeta[] }>;
  /** Id du delta apparié à la base (null : pas encore de delta). */
  deltaId: string | null;
  /** Dernier seq du delta déjà vidé en segment. */
  flushedSeq: number;
}

export interface EngineStats {
  cacheBudgetBytes: number;
  /** Mémoire fixe du cache (arène et zone de travail). */
  cacheAllocatedBytes: number;
  /** Structures résidentes hors cache : offsets du CSR, bornes des index triés, masques. */
  residentBytes: number;
  /** Identifiants en clair gardés par le cache d'identifiants (borné, par segment). */
  cachedNames: number;
  blockBytes: number;
  encrypted: boolean;
  generation: number;
  /** Par collection : segments, arêtes visibles, documents et masques en attente dans le delta. */
  collections: Record<string, { segments: number; edges: number; deltaDocs: number; masks: number }>;
  /** Lignes du delta pas encore vidées (miroir en mémoire, borné par `deltaMaxRows`). */
  deltaRows: number;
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

function checkEdge(e: EdgeInput): void {
  if (typeof e?.id !== 'string' || e.id === '') throw new NeuroneDBError('INVALID', 'Arête invalide : id doit être une chaîne non vide');
  if (typeof e.from !== 'string' || typeof e.to !== 'string' || e.from === '' || e.to === '') throw new NeuroneDBError('INVALID', 'Arête invalide : from et to doivent être des chaînes non vides');
  if (!Number.isInteger(e.at) || e.at < 0 || e.at >= 2 ** 32 * 1000) throw new NeuroneDBError('INVALID', `Horodatage invalide : ${String(e.at)}`);
}

function checkCollection(name: string): void {
  if (typeof name !== 'string' || name === '') throw new NeuroneDBError('INVALID', 'Nom de collection invalide');
}

/**
 * Masques visant un segment : par id (une version n'est masquée qu'une fois) et, pour le parcours,
 * le nombre d'entrées (voisin, horodatage) à sauter dans la liste de chaque nœud. Une arête (u, v, t)
 * a une entrée dans la liste de u et une dans celle de v ; une boucle (u, u, t), deux dans celle de u.
 */
class MaskSet {
  readonly byId = new Map<string, { u: number; v: number; at: number }>();
  /** Nœud → voisin → horodatages des entrées à sauter (un horodatage par entrée, répété s'il le faut). */
  readonly byNode = new Map<number, Map<number, number[]>>();

  /** Ajoute un masque ; faux s'il existait déjà. */
  add(id: string, u: number, v: number, at: number): boolean {
    if (this.byId.has(id)) return false;
    this.byId.set(id, { u, v, at });
    this.bump(u, v, at);
    this.bump(v, u, at);
    return true;
  }

  private bump(node: number, other: number, at: number): void {
    let m = this.byNode.get(node);
    if (m === undefined) this.byNode.set(node, (m = new Map()));
    const ats = m.get(other);
    if (ats === undefined) m.set(other, [at]);
    else ats.push(at);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  get size(): number {
    return this.byId.size;
  }

  get approxBytes(): number {
    let n = 0;
    for (const id of this.byId.keys()) n += 2 * id.length + 64;
    return n;
  }
}

/** État en mémoire d'une collection. */
class Collection {
  /** Du plus ancien au plus récent. */
  segments: EdgeSegment[] = [];
  /** Masques par segment visé (portés par des segments plus récents, ou par le delta). */
  masks = new Map<string, MaskSet>();
  /** Miroir du delta : documents par id. */
  docs = new Map<string, EdgeInput>();
  /** Miroir du delta : pour chaque nœud, les documents qui le touchent (id → voisin, horodatage). */
  adj = new Map<string, Map<string, { v: string; at: number }>>();
  /** Masques encore dans le delta (pas encore portés par un segment). */
  deltaMasks: SegmentMask[] = [];

  maskSet(seg: string): MaskSet {
    let m = this.masks.get(seg);
    if (m === undefined) this.masks.set(seg, (m = new MaskSet()));
    return m;
  }

  get maskCount(): number {
    let n = 0;
    for (const m of this.masks.values()) n += m.size;
    return n;
  }

  /** Lecture directe d'un seul segment, sans delta ni masque : le chemin rapide des parcours. */
  get single(): EdgeSegment | null {
    return this.segments.length === 1 && this.docs.size === 0 && this.masks.size === 0 ? this.segments[0]! : null;
  }

  putDoc(e: EdgeInput): void {
    this.dropDoc(e.id);
    this.docs.set(e.id, e);
    this.link(e.from, e.id, e.to, e.at);
    this.link(e.to, e.id, e.from, e.at);
  }

  dropDoc(id: string): void {
    const old = this.docs.get(id);
    if (old === undefined) return;
    this.docs.delete(id);
    for (const node of [old.from, old.to]) {
      const m = this.adj.get(node);
      m?.delete(id);
      if (m?.size === 0) this.adj.delete(node);
    }
  }

  private link(node: string, id: string, v: string, at: number): void {
    let m = this.adj.get(node);
    if (m === undefined) this.adj.set(node, (m = new Map()));
    m.set(id, { v, at });
  }
}

export class Engine {
  private colls = new Map<string, Collection>();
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
    private readonly deltaMaxRows: number,
    private readonly afterFlushPublish: (() => void) | undefined,
    private delta: DeltaStore | null = null,
  ) {}

  /** Ouvre (ou crée) la base du répertoire. */
  static async open(dir: Dir, opts: EngineOptions = {}): Promise<Engine> {
    const key = opts.key ?? null;
    if (key !== null && (!(key instanceof Uint8Array) || key.length !== 32)) throw new NeuroneDBError('INVALID', 'Clé de 32 octets attendue');
    const cacheBytes = opts.cacheBytes ?? DEFAULT_CACHE_BYTES;
    if (!Number.isFinite(cacheBytes) || cacheBytes <= 0) throw new NeuroneDBError('INVALID', 'Budget de cache invalide');
    const deltaMaxRows = opts.deltaMaxRows ?? DEFAULT_DELTA_MAX_ROWS;
    if (!Number.isInteger(deltaMaxRows) || deltaMaxRows < 1) throw new NeuroneDBError('INVALID', 'Seuil de vidage du delta invalide');
    const deadline = Date.now() + (opts.busyTimeoutMs ?? 5000);
    for (;;) {
      try {
        return await Engine.tryOpen(dir, key, cacheBytes, opts, deltaMaxRows);
      } catch (err) {
        if (!(err instanceof FileBusyError)) throw err;
        if (Date.now() > deadline) throw new NeuroneDBError('BUSY', 'Fichiers de la base encore pris (autre onglet, ou Worker précédent pas encore libéré)');
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  private static async tryOpen(dir: Dir, key: Uint8Array | null, cacheBytes: number, opts: EngineOptions, deltaMaxRows: number): Promise<Engine> {
    const found = await Manifest.open<Body>(dir, key);
    let manifest: Manifest<Body>;
    let body: Body;
    if (found === null) {
      manifest = await Manifest.create<Body>(dir, key);
      body = { blockBytes: opts.blockBytes ?? DEFAULT_SEGMENT_BLOCK_BYTES, collections: {}, deltaId: null, flushedSeq: 0 };
    } else {
      ({ manifest, body } = found);
      if (!Number.isInteger(body.flushedSeq) || typeof body.collections !== 'object') throw new NeuroneDBError('FORMAT', 'Manifeste sans delta (base de la première tranche) : à recréer');
    }
    if (body.deltaId !== null && opts.delta === undefined) throw new NeuroneDBError('INVALID', 'Cette base a un delta : elle ne peut pas être ouverte sans lui');
    const cache = new BlockCache(cacheBytes, body.blockBytes);
    const engine = new Engine(dir, manifest, body, cache, cacheBytes, opts.nameCacheEntries ?? NAME_CACHE_ENTRIES, deltaMaxRows, opts.afterFlushPublish);
    try {
      for (const [name, { segments }] of Object.entries(body.collections)) {
        const c = engine.coll(name);
        for (const meta of segments) c.segments.push(await EdgeSegment.open(dir, manifest.ring, cache, meta, engine.nameCap));
        for (const seg of c.segments) {
          for (const m of seg.masks) c.maskSet(m.seg).add(m.id, m.u, m.v, m.at);
          seg.masks = [];
        }
      }
      await engine.removeOrphans();
      if (opts.delta !== undefined) await engine.openDelta(opts.delta);
    } catch (err) {
      engine.closeAll();
      throw err;
    }
    return engine;
  }

  /** Ouvre le delta, rejoue la purge d'un vidage interrompu, puis reconstruit le miroir en mémoire. */
  private async openDelta(o: DeltaOptions): Promise<void> {
    const ring = this.manifest.ring;
    const raw = ring === null ? null : await ring.rawSubkey('delta');
    try {
      this.delta = DeltaStore.open(o.sqlite3, o.vfs, o.filename, raw, this.body.deltaId, this.body.flushedSeq);
    } finally {
      raw?.fill(0);
    }
    if (this.body.deltaId === null) {
      // Base neuve, ou ouverte pour la première fois avec un delta : on publie l'appariement.
      const body: Body = { ...this.body, deltaId: this.delta.deltaId };
      await this.manifest.publish(body);
      this.body = body;
    }
    this.delta.purge(this.body.flushedSeq);
    const { docs, masks } = this.delta.load();
    for (const d of docs) this.coll(d.coll).putDoc({ id: d.id, from: d.src, to: d.dst, at: d.at });
    for (const m of masks) {
      const c = this.coll(m.coll);
      if (c.maskSet(m.seg).add(m.id, m.u, m.v, m.at)) c.deltaMasks.push({ seg: m.seg, id: m.id, u: m.u, v: m.v, at: m.at });
    }
  }

  /** Supprime les fichiers qu'aucun manifeste ne référence (chargement ou vidage interrompu avant publication). */
  private async removeOrphans(): Promise<void> {
    const live = new Set<string>(['manifest-0', 'manifest-1']);
    for (const { segments } of Object.values(this.body.collections)) for (const meta of segments) for (const role of FILE_ROLES) live.add(meta.files[role]);
    for (const name of await this.dir.list()) if (!live.has(name)) await this.dir.remove(name);
  }

  private check(): void {
    if (this.closed) throw new NeuroneDBError('CLOSED', 'Base fermée');
  }

  private coll(name: string): Collection {
    let c = this.colls.get(name);
    if (c === undefined) this.colls.set(name, (c = new Collection()));
    return c;
  }

  /** Collection existante (au moins un segment ou un document du delta) ; sinon INVALID. */
  private existing(name: string): Collection {
    this.check();
    const c = this.colls.get(name);
    if (c === undefined || (c.segments.length === 0 && c.docs.size === 0 && c.masks.size === 0)) throw new NeuroneDBError('INVALID', `Collection inconnue : ${name}`);
    return c;
  }

  // ---------- chargement en masse ----------

  /** Chargeur d'une collection d'arêtes neuve : `add` par lots, puis `commit` écrit le segment et le publie. */
  bulkLoad(collection: string): BulkLoader {
    this.check();
    checkCollection(collection);
    const c = this.colls.get(collection);
    if ((c !== undefined && (c.segments.length > 0 || c.docs.size > 0)) || this.loading.has(collection)) {
      throw new NeuroneDBError('INVALID', `Collection déjà chargée : ${collection} (les écritures suivantes passent par putMany)`);
    }
    this.loading.add(collection);
    return new BulkLoader(this, collection);
  }

  /** @internal Écrit le segment, le publie dans le manifeste, puis l'ouvre. */
  async publishEdges(collection: string, names: string[], edges: EdgeBuffer, ids: readonly string[]): Promise<SegmentMeta> {
    this.check();
    try {
      const meta = await writeEdgeSegment(this.dir, this.manifest.ring, this.body.blockBytes, names, edges, ids);
      const body: Body = { ...this.body, collections: { ...this.body.collections, [collection]: { segments: [meta] } } };
      await this.manifest.publish(body);
      this.body = body;
      this.coll(collection).segments.push(await EdgeSegment.open(this.dir, this.manifest.ring, this.cache, meta, this.nameCap));
      return meta;
    } finally {
      this.loading.delete(collection);
    }
  }

  /** @internal */
  abandon(collection: string): void {
    this.loading.delete(collection);
  }

  // ---------- écritures courantes (delta) ----------

  private needDelta(): DeltaStore {
    this.check();
    if (this.delta === null) throw new NeuroneDBError('INVALID', 'Base ouverte sans delta : écritures courantes indisponibles');
    return this.delta;
  }

  /**
   * Versions visibles, dans les segments, des ids demandés (le plus récent d'abord ; une version déjà
   * masquée compte comme absente) : ce sont les masques à poser avant de les retoucher ou supprimer.
   */
  private async liveSegmentVersions(name: string, c: Collection, ids: string[]): Promise<DeltaMask[]> {
    const out: DeltaMask[] = [];
    let rest = ids;
    for (let s = c.segments.length - 1; s >= 0 && rest.length > 0; s--) {
      const seg = c.segments[s]!;
      const found = await seg.docs(rest);
      const masks = c.masks.get(seg.meta.id);
      const next: string[] = [];
      rest.forEach((id, i) => {
        const d = found[i];
        if (d === null || d === undefined) next.push(id);
        else if (masks === undefined || !masks.has(id)) out.push({ coll: name, seg: seg.meta.id, id, u: d.src, v: d.dst, at: d.at });
      });
      rest = next;
    }
    return out;
  }

  /** Écrit des arêtes (nouvelles ou retouchées), en une transaction du delta. Dans un lot, le dernier document d'un id l'emporte. */
  async putMany(collection: string, docs: readonly EdgeInput[]): Promise<void> {
    const delta = this.needDelta();
    checkCollection(collection);
    if (this.loading.has(collection)) throw new NeuroneDBError('INVALID', `Chargement en masse en cours : ${collection}`);
    if (!Array.isArray(docs)) throw new NeuroneDBError('INVALID', 'Tableau de documents attendu');
    for (const e of docs) checkEdge(e);
    const last = new Map<string, EdgeInput>();
    for (const e of docs) last.set(e.id, { id: e.id, from: e.from, to: e.to, at: e.at });
    if (last.size === 0) return;
    const c = this.coll(collection);
    const masks = await this.liveSegmentVersions(
      collection,
      c,
      [...last.keys()].filter((id) => !c.docs.has(id)),
    );
    const puts: DeltaDoc[] = [...last.values()].map((e) => ({ coll: collection, id: e.id, src: e.from, dst: e.to, at: e.at }));
    delta.apply({ puts, deletes: [], masks });
    // Le miroir ne change qu'une fois la transaction validée.
    this.mirrorMasks(c, masks);
    for (const e of last.values()) c.putDoc(e);
    await this.flushIfFull();
  }

  /** Supprime des arêtes par id, en une transaction du delta. Un id inconnu est ignoré. */
  async deleteMany(collection: string, ids: readonly string[]): Promise<void> {
    const delta = this.needDelta();
    checkCollection(collection);
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) throw new NeuroneDBError('INVALID', "Tableau d'ids attendu");
    const c = this.colls.get(collection);
    if (c === undefined) return;
    const uniq = [...new Set(ids)];
    const inDelta = uniq.filter((id) => c.docs.has(id));
    const masks = await this.liveSegmentVersions(
      collection,
      c,
      uniq.filter((id) => !c.docs.has(id)),
    );
    if (inDelta.length === 0 && masks.length === 0) return;
    delta.apply({ puts: [], deletes: inDelta.map((id) => ({ coll: collection, id })), masks });
    this.mirrorMasks(c, masks);
    for (const id of inDelta) c.dropDoc(id);
    await this.flushIfFull();
  }

  private mirrorMasks(c: Collection, masks: DeltaMask[]): void {
    for (const m of masks) if (c.maskSet(m.seg).add(m.id, m.u, m.v, m.at)) c.deltaMasks.push({ seg: m.seg, id: m.id, u: m.u, v: m.v, at: m.at });
  }

  private get deltaRows(): number {
    let n = 0;
    for (const c of this.colls.values()) n += c.docs.size + c.deltaMasks.length;
    return n;
  }

  private async flushIfFull(): Promise<void> {
    if (this.deltaRows >= this.deltaMaxRows) await this.flush();
  }

  /**
   * Vide le delta : un nouveau segment par collection touchée (documents du delta, et masques sur les
   * segments plus anciens), publié avec `flushedSeq`, puis purge des lignes vidées. Un crash avant la
   * publication laisse des fichiers orphelins ; après, la purge est rejouée à l'ouverture.
   */
  async flush(): Promise<void> {
    const delta = this.needDelta();
    if (this.deltaRows === 0) return;
    const flushedSeq = delta.lastSeq;
    const written = new Map<string, SegmentMeta>();
    for (const [name, c] of this.colls) {
      if (c.docs.size === 0 && c.deltaMasks.length === 0) continue;
      const dict = new Dictionary();
      const edges = new EdgeBuffer();
      const ids: string[] = [];
      for (const e of [...c.docs.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
        edges.push(dict.intern(e.from), dict.intern(e.to), e.at);
        ids.push(e.id);
      }
      written.set(name, await writeEdgeSegment(this.dir, this.manifest.ring, this.body.blockBytes, dict.values, edges, ids, c.deltaMasks));
    }
    const collections = { ...this.body.collections };
    for (const [name, meta] of written) collections[name] = { segments: [...(collections[name]?.segments ?? []), meta] };
    const body: Body = { ...this.body, collections, flushedSeq };
    await this.manifest.publish(body);
    this.body = body;
    this.afterFlushPublish?.();
    delta.purge(flushedSeq);
    for (const [name, meta] of written) {
      const c = this.coll(name);
      const seg = await EdgeSegment.open(this.dir, this.manifest.ring, this.cache, meta, this.nameCap);
      seg.masks = []; // déjà dans les MaskSet de la collection
      c.segments.push(seg);
      c.docs.clear();
      c.adj.clear();
      c.deltaMasks = [];
    }
  }

  // ---------- parcours ----------

  private nextStamp(n: number): number {
    if (this.stamp.length < n) this.stamp = new Int32Array(n);
    if (++this.stampValue === 0x7fffffff) (this.stamp.fill(0), (this.stampValue = 1));
    return this.stampValue;
  }

  /**
   * Voisins de chaque nœud demandé dans la fenêtre : ids denses du segment, par nœud, dans l'ordre du
   * CSR (horodatage), chaque voisin une fois par nœud, sans les entrées masquées. Mêmes résultats que
   * `expand` des bancs.
   */
  private async neighborIds(seg: EdgeSegment, nodes: Int32Array, w: TimeWindow, masks?: MaskSet): Promise<number[][]> {
    const all = w[0] <= seg.meta.minKey && w[1] >= seg.meta.maxKey;
    const out: number[][] = new Array(nodes.length);
    // Nœuds traités par id croissant (localité des blocs), par lots de copies bornées.
    const order = Array.from(nodes.keys())
      .filter((k) => nodes[k]! >= 0)
      .sort((a, b) => nodes[a]! - nodes[b]! || a - b);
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
        // Entrées masquées de ce nœud : recherche numérique par voisin ; les horodatages d'un voisin ne
        // sont copiés qu'au premier saut (une entrée masquée n'est sautée qu'une fois).
        const skipOf = masks?.byNode.get(nodes[k]!);
        let used: Map<number, number[]> | null = null;
        const mark = this.nextStamp(seg.meta.n);
        const list: number[] = [];
        for (let x = lo; x < b; x++) {
          const t = r.sec[x]! * 1000 + r.ms[x]!;
          if (!all && t > w[1]) break;
          const v = r.nbr[x]!;
          if (skipOf !== undefined) {
            const ats = used?.get(v) ?? skipOf.get(v);
            if (ats !== undefined) {
              const p = ats.indexOf(t);
              if (p >= 0) {
                const rest = ats.slice();
                rest.splice(p, 1);
                (used ??= new Map()).set(v, rest);
                continue;
              }
            }
          }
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
   * nœuds demandés, chaque voisin une fois par nœud. Les nœuds inconnus sont ignorés. Avec un seul
   * segment et un delta vide, les voisins d'un nœud viennent par horodatage ; sinon, segment par
   * segment, puis le delta.
   */
  async adjacent(collection: string, ids: readonly string[], window: TimeWindow = ALL_TIME): Promise<[string, string][]> {
    return unpackAdjacent(ids, await this.adjacentPacked(collection, ids, window));
  }

  /** Forme compacte d'`adjacent` (transport Worker → client) : nombre de voisins par nœud demandé, puis les voisins. */
  async adjacentPacked(collection: string, ids: readonly string[], window: TimeWindow = ALL_TIME): Promise<PackedAdjacent> {
    const c = this.existing(collection);
    checkWindow(window);
    const seg = c.single;
    if (seg !== null) {
      const lists = await this.neighborIds(seg, await seg.lookup(ids), window);
      let total = 0;
      for (const l of lists) if (l !== undefined) total += l.length;
      const flat = new Uint32Array(total);
      let at = 0;
      for (const l of lists) if (l !== undefined) for (const v of l) flat[at++] = v;
      const counts = new Uint32Array(ids.length);
      lists.forEach((l, k) => (counts[k] = l?.length ?? 0));
      return { counts, neighbors: await seg.names(flat) };
    }
    const per = await this.mergedNeighbors(c, ids, window);
    const counts = new Uint32Array(ids.length);
    const neighbors: string[] = [];
    per.forEach((set, k) => {
      counts[k] = set.size;
      for (const v of set) neighbors.push(v);
    });
    return { counts, neighbors };
  }

  /** Voisins de chaque nœud, union des segments (masques déduits) et du miroir du delta. */
  private async mergedNeighbors(c: Collection, ids: readonly string[], w: TimeWindow): Promise<Set<string>[]> {
    const per = ids.map(() => new Set<string>());
    for (const seg of c.segments) {
      const lists = await this.neighborIds(seg, await seg.lookup(ids), w, c.masks.get(seg.meta.id));
      let total = 0;
      for (const l of lists) if (l !== undefined) total += l.length;
      if (total === 0) continue;
      const flat = new Uint32Array(total);
      let at = 0;
      for (const l of lists) if (l !== undefined) for (const v of l) flat[at++] = v;
      const names = await seg.names(flat);
      at = 0;
      lists.forEach((l, k) => {
        if (l !== undefined) for (let j = 0; j < l.length; j++) per[k]!.add(names[at++]!);
      });
    }
    ids.forEach((id, k) => {
      const m = c.adj.get(id);
      if (m !== undefined) for (const { v, at } of m.values()) if (at >= w[0] && at <= w[1]) per[k]!.add(v);
    });
    return per;
  }

  /** Nœuds atteints depuis `id` en au plus `depth` sauts dans la fenêtre (sans `id`), par ordre de découverte. */
  async neighbors(collection: string, id: string, opts: { depth?: number; window?: TimeWindow; limit?: number } = {}): Promise<string[]> {
    const c = this.existing(collection);
    const depth = opts.depth ?? 1;
    const window = opts.window ?? ALL_TIME;
    const limit = opts.limit ?? Infinity;
    if (!Number.isInteger(depth) || depth < 0) throw new NeuroneDBError('INVALID', 'Profondeur invalide');
    checkWindow(window);
    const seg = c.single;
    if (seg === null) return this.mergedBfs(c, id, depth, window, limit);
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

  /** Parcours en largeur par identifiants, sur l'union des segments et du delta. */
  private async mergedBfs(c: Collection, id: string, depth: number, w: TimeWindow, limit: number): Promise<string[]> {
    if (depth === 0) return [];
    const seen = new Set([id]);
    const found: string[] = [];
    let frontier = [id];
    for (let d = 0; d < depth && frontier.length > 0 && found.length < limit; d++) {
      const per = await this.mergedNeighbors(c, frontier, w);
      const next: string[] = [];
      for (const set of per) {
        for (const v of set) {
          if (seen.has(v)) continue;
          seen.add(v);
          next.push(v);
          found.push(v);
          if (found.length >= limit) break;
        }
        if (found.length >= limit) break;
      }
      frontier = next;
    }
    return found;
  }

  // ---------- documents ----------

  /** Arête d'id donné, ou null si elle n'existe pas. */
  async get(collection: string, id: string): Promise<EdgeInput | null> {
    const c = this.existing(collection);
    if (typeof id !== 'string') throw new NeuroneDBError('INVALID', 'Id de document invalide');
    const d = c.docs.get(id);
    if (d !== undefined) return { ...d };
    // Le segment le plus récent qui contient l'id décide : masquée, la version est retouchée ou supprimée.
    for (let s = c.segments.length - 1; s >= 0; s--) {
      const seg = c.segments[s]!;
      const [hit] = await seg.docs([id]);
      if (hit === null || hit === undefined) continue;
      if (c.masks.get(seg.meta.id)?.has(id)) return null;
      const [from, to] = await seg.names([hit.src, hit.dst]);
      return { id, from: from!, to: to!, at: hit.at };
    }
    return null;
  }

  // ---------- état ----------

  stats(): EngineStats {
    this.check();
    const collections: EngineStats['collections'] = {};
    let resident = 0;
    let cachedNames = 0;
    for (const [name, c] of this.colls) {
      let edges = c.docs.size - c.maskCount;
      for (const seg of c.segments) {
        edges += seg.meta.edges;
        resident += seg.residentBytes;
        cachedNames += seg.cachedNames;
      }
      for (const m of c.masks.values()) resident += m.approxBytes;
      if (c.segments.length > 0 || c.docs.size > 0) collections[name] = { segments: c.segments.length, edges, deltaDocs: c.docs.size, masks: c.maskCount };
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
      deltaRows: this.deltaRows,
      cache: this.cache.takeStats(),
      heapBytes: (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null,
    };
  }

  private closeAll(): void {
    for (const c of this.colls.values()) for (const s of c.segments) s.close();
    this.colls.clear();
    this.cache.clear();
    this.delta?.close();
    this.delta = null;
  }

  /** Ferme tous les fichiers (les handles synchrones sont relâchés tout de suite) et efface le cache. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeAll();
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
  private ids: string[] = [];
  private done = false;

  constructor(
    private readonly engine: Engine,
    readonly collection: string,
  ) {}

  /** Ajoute un lot d'arêtes ; un lot invalide est refusé en entier. */
  add(batch: readonly EdgeInput[]): void {
    if (this.done) throw new NeuroneDBError('CLOSED', 'Chargement déjà terminé');
    for (const e of batch) checkEdge(e);
    for (const e of batch) {
      this.edges.push(this.names.intern(e.from), this.names.intern(e.to), e.at);
      this.ids.push(e.id);
    }
  }

  get count(): number {
    return this.edges.length;
  }

  /** Écrit le segment et le publie ; rend le nombre de nœuds et d'arêtes. Un id en double est refusé (INVALID). */
  async commit(): Promise<{ nodes: number; edges: number }> {
    if (this.done) throw new NeuroneDBError('CLOSED', 'Chargement déjà terminé');
    this.done = true;
    const meta = await this.engine.publishEdges(this.collection, this.names.values, this.edges, this.ids);
    this.names = new Dictionary();
    this.edges = new EdgeBuffer();
    this.ids = [];
    return { nodes: meta.n, edges: meta.edges };
  }

  /** Abandonne le chargement sans rien publier. */
  abort(): void {
    if (this.done) return;
    this.done = true;
    this.engine.abandon(this.collection);
  }
}

