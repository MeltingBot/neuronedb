// Moteur NeuroneDB (DESIGN §5), indépendant du Worker : il ne voit qu'un répertoire de fichiers
// synchrones (`Dir`). Le Worker (src/worker/) l'instancie sur OPFS ; les tests, sur un répertoire en
// mémoire. Le delta est un journal chiffré en ajout seul (src/delta/journal.ts), dans le même répertoire.
//
// Une collection = des documents JSON `{ id, ... }`. Une collection déclarée « arêtes » indexe en plus
// ses documents dans le voisinage (champs `from`, `to` et, facultatif, `at`). Ses documents vivent dans
// des segments immuables (chargement en masse, puis un par vidage du delta) et dans le delta, gardé en
// miroir en mémoire. Les versions retouchées ou supprimées dans un segment sont cachées par des
// masques. Lecture = union des segments, moins les masques, plus le miroir du delta.

import { EdgeBuffer } from './indexes/adjacency/csr';
import { Journal, type DeltaDoc, type DeltaMask } from './delta/journal';
import { NeuroneDBError } from './errors';
import { BlockCache, type CacheStats } from './storage/cache';
import { FileBusyError, FileNotFoundError, type Dir } from './storage/fs';
import { Manifest } from './storage/manifest';
import { FILE_ROLES, NAME_CACHE_ENTRIES, opaqueName, Segment, SortedIndex, writeSegment, writeSortedIndex, type IndexFiles, type SegmentMask, type SegmentMeta } from './storage/segment';
import { foldCondition, idOfKey, keysOf, matches, parsePath, rangeOf, type Condition } from './indexes/fields';
import { mergeSegments } from './storage/compact';
import { BloomFilter } from './storage/bloom';
import { Dictionary } from './storage/columns';
import { DEFAULT_EDGE_FIELDS, UNDATED, unpackAdjacent, type PackedAdjacent } from './shared';

export { DEFAULT_EDGE_FIELDS, UNDATED, unpackAdjacent, type PackedAdjacent };

/** Valeur JSON. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Document : un objet JSON dont `id` (chaîne non vide) est unique dans sa collection. */
export interface Doc {
  id: string;
  [field: string]: Json | undefined;
}

/** Champs qui font d'un document une arête : extrémités (chaînes) et, facultatif, horodatage (ms). */
export interface EdgeFields {
  from: string;
  to: string;
  at?: string;
}

/** Arête au format des champs par défaut `{ from, to, at }`. */
export interface EdgeInput extends Doc {
  id: string;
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
  /** Entrées au plus du cache d'identifiants, par segment (65 536 par défaut ; 0 : désactivé). */
  nameCacheEntries?: number;
  /** Lignes du delta (documents et masques) au-delà desquelles il est vidé en segment (50 000 par défaut). */
  deltaMaxRows?: number;
  /**
   * Documents au plus par segment d'un chargement en masse (500 000 par défaut) : la mémoire du
   * chargement est bornée par un lot, plus environ 10 bits par document chargé.
   */
  bulkChunkDocs?: number;
  /**
   * Compaction par niveaux après un vidage (8 par défaut) : dès que `maxSegments` segments ont le même
   * niveau de taille, eux seuls sont fusionnés. La compaction complète reste à `compact()`.
   */
  maxSegments?: number;
  /** @internal Tests : appelé entre la publication d'un vidage et la suppression de l'ancien journal. */
  afterFlushPublish?: () => void;
}

export const DEFAULT_CACHE_BYTES = 64 * 2 ** 20;
export const DEFAULT_SEGMENT_BLOCK_BYTES = 64 * 1024;
export const DEFAULT_DELTA_MAX_ROWS = 50_000;
export const DEFAULT_BULK_CHUNK_DOCS = 500_000;
export const DEFAULT_MAX_SEGMENTS = 8;

/** Déclaration d'une collection, rangée dans le manifeste. */
interface CollectionMeta {
  /** Champs d'arête, ou null pour une collection de documents simples. */
  edges: EdgeFields | null;
  /** Chemins indexés par `ensureIndex`. */
  indexes: string[];
  /** Parmi eux, ceux dont les textes sont repliés (sans accents ni majuscules). */
  folded?: string[];
  /** Segments, du plus ancien au plus récent. */
  segments: SegmentMeta[];
}

interface Body {
  blockBytes: number;
  collections: Record<string, CollectionMeta>;
  /** Fichier du journal courant (null : base pas encore initialisée). */
  journal: string | null;
  /** Dernier seq du delta déjà vidé en segment. */
  flushedSeq: number;
}

export interface CollectionStats {
  /** Vrai pour une collection d'arêtes. */
  edges: boolean;
  segments: number;
  /** Documents visibles. */
  docs: number;
  /** Documents et masques en attente dans le delta. */
  deltaDocs: number;
  masks: number;
}

export interface EngineStats {
  cacheBudgetBytes: number;
  /** Mémoire fixe du cache (arène et zone de travail). */
  cacheAllocatedBytes: number;
  /** Structures résidentes hors cache : offsets du CSR, bornes des index triés, filtres, masques. */
  residentBytes: number;
  /** Identifiants en clair gardés par le cache d'identifiants (borné, par segment). */
  cachedNames: number;
  blockBytes: number;
  encrypted: boolean;
  generation: number;
  collections: Record<string, CollectionStats>;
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

/** Vrai si l'index de ce chemin replie les textes. */
const isFolded = (m: CollectionMeta, path: string) => m.folded?.includes(path) === true;

function checkCollection(name: string): void {
  if (typeof name !== 'string' || name === '') throw new NeuroneDBError('INVALID', 'Nom de collection invalide');
}

function checkEdgeFields(f: EdgeFields): void {
  const ok = (x: unknown) => typeof x === 'string' && x !== '' && x !== 'id';
  if (typeof f !== 'object' || f === null || !ok(f.from) || !ok(f.to) || (f.at !== undefined && !ok(f.at)) || f.from === f.to || f.at === f.from || f.at === f.to) {
    throw new NeuroneDBError('INVALID', 'Champs d\'arête invalides : from, to (et at) distincts, non vides, autres que « id »');
  }
}

const sameEdges = (a: EdgeFields | null, b: EdgeFields | null) => (a === null || b === null ? a === b : a.from === b.from && a.to === b.to && a.at === b.at);

/** Extrémités et horodatage d'un document d'une collection d'arêtes ; INVALID s'ils manquent. */
function edgeOf(doc: Doc, f: EdgeFields): { from: string; to: string; at: number } {
  const from = doc[f.from];
  const to = doc[f.to];
  if (typeof from !== 'string' || typeof to !== 'string' || from === '' || to === '') {
    throw new NeuroneDBError('INVALID', `Arête invalide : ${f.from} et ${f.to} doivent être des chaînes non vides (id ${doc.id})`);
  }
  const at = f.at === undefined ? undefined : doc[f.at];
  if (at === undefined) return { from, to, at: UNDATED };
  if (typeof at !== 'number' || !Number.isInteger(at) || at < 0 || at >= UNDATED) throw new NeuroneDBError('INVALID', `Horodatage invalide : ${String(at)} (id ${doc.id})`);
  return { from, to, at };
}

/** Valide un document et rend son texte JSON complet. */
function checkDoc(doc: Doc, edges: EdgeFields | null): string {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) throw new NeuroneDBError('INVALID', 'Document invalide : objet JSON attendu');
  if (typeof doc.id !== 'string' || doc.id === '' || doc.id.includes('\u0000')) throw new NeuroneDBError('INVALID', 'Document invalide : id doit être une chaîne non vide, sans caractère NUL');
  if (edges !== null) edgeOf(doc, edges);
  let text: string;
  try {
    text = JSON.stringify(doc);
  } catch (err) {
    throw new NeuroneDBError('INVALID', `Document non sérialisable en JSON (id ${doc.id}) : ${err instanceof Error ? err.message : String(err)}`);
  }
  return text;
}

/** Corps rangé dans un segment : le document sans son id ni les champs d'arête ('' s'il ne reste rien). */
function segmentBody(doc: Doc, edges: EdgeFields | null): string {
  const rest: Record<string, unknown> = {};
  let any = false;
  for (const [k, v] of Object.entries(doc)) {
    if (k === 'id' || v === undefined) continue;
    if (edges !== null && (k === edges.from || k === edges.to || k === edges.at)) continue;
    rest[k] = v;
    any = true;
  }
  return any ? JSON.stringify(rest) : '';
}

/** Document reconstruit depuis un segment. */
function rebuild(id: string, body: string, edges: EdgeFields | null, edge: { from: string; to: string; at: number } | null): Doc {
  const doc: Doc = { id, ...(body === '' ? {} : (JSON.parse(body) as Record<string, Json>)) };
  if (edges !== null && edge !== null) {
    doc[edges.from] = edge.from;
    doc[edges.to] = edge.to;
    if (edges.at !== undefined && edge.at !== UNDATED) doc[edges.at] = edge.at;
  }
  return doc;
}

/**
 * Masques visant un segment : par id (une version n'est masquée qu'une fois) et, pour le parcours
 * d'une collection d'arêtes, les entrées (voisin, horodatage) à sauter dans la liste de chaque nœud.
 * Une arête (u, v, t) a une entrée dans la liste de u et une dans celle de v ; une boucle (u, u, t),
 * deux dans celle de u. Pour une collection sans arêtes, u = v = -1.
 */
class MaskSet {
  readonly byId = new Map<string, { u: number; v: number; at: number }>();
  /** Nœud → voisin → horodatages des entrées à sauter (un horodatage par entrée, répété s'il le faut). */
  readonly byNode = new Map<number, Map<number, number[]>>();

  /** Ajoute un masque ; faux s'il existait déjà. */
  add(id: string, u: number, v: number, at: number): boolean {
    if (this.byId.has(id)) return false;
    this.byId.set(id, { u, v, at });
    if (u >= 0) {
      this.bump(u, v, at);
      this.bump(v, u, at);
    }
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
  segments: Segment[] = [];
  /** Masques par segment visé (portés par des segments plus récents, ou par le delta). */
  masks = new Map<string, MaskSet>();
  /** Miroir du delta : documents par id. */
  docs = new Map<string, Doc>();
  /** Miroir du delta (arêtes) : pour chaque nœud, les documents qui le touchent (id → voisin, horodatage). */
  adj = new Map<string, Map<string, { v: string; at: number }>>();
  /** Masques encore dans le delta (pas encore portés par un segment). */
  deltaMasks: SegmentMask[] = [];

  constructor(public meta: CollectionMeta) {}

  get edges(): EdgeFields | null {
    return this.meta.edges;
  }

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
  get single(): Segment | null {
    return this.segments.length === 1 && this.docs.size === 0 && this.masks.size === 0 ? this.segments[0]! : null;
  }

  putDoc(doc: Doc): void {
    this.dropDoc(doc.id);
    this.docs.set(doc.id, doc);
    if (this.edges !== null) {
      const e = edgeOf(doc, this.edges);
      this.link(e.from, doc.id, e.to, e.at);
      this.link(e.to, doc.id, e.from, e.at);
    }
  }

  dropDoc(id: string): void {
    const old = this.docs.get(id);
    if (old === undefined) return;
    this.docs.delete(id);
    if (this.edges === null) return;
    const e = edgeOf(old, this.edges);
    for (const node of [e.from, e.to]) {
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
    private readonly bulkChunkDocs: number,
    private readonly maxSegments: number,
    private journal: Journal | null = null,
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
      body = { blockBytes: opts.blockBytes ?? DEFAULT_SEGMENT_BLOCK_BYTES, collections: {}, journal: null, flushedSeq: 0 };
    } else {
      ({ manifest, body } = found);
      const ok = Number.isInteger(body.flushedSeq) && 'journal' in body && typeof body.collections === 'object' && Object.values(body.collections).every((c) => c !== null && 'edges' in c && Array.isArray(c.segments));
      if (!ok) throw new NeuroneDBError('FORMAT', "Manifeste d'une version antérieure (delta SQLite, ou d'avant les documents JSON) : base à recréer");
    }
    const cache = new BlockCache(cacheBytes, body.blockBytes);
    const chunk = opts.bulkChunkDocs ?? DEFAULT_BULK_CHUNK_DOCS;
    if (!Number.isInteger(chunk) || chunk < 1) throw new NeuroneDBError('INVALID', 'Taille de lot du chargement en masse invalide');
    const maxSegments = opts.maxSegments ?? DEFAULT_MAX_SEGMENTS;
    if (!(maxSegments >= 1)) throw new NeuroneDBError('INVALID', 'Nombre maximal de segments invalide');
    const engine = new Engine(dir, manifest, body, cache, cacheBytes, opts.nameCacheEntries ?? NAME_CACHE_ENTRIES, deltaMaxRows, opts.afterFlushPublish, chunk, maxSegments);
    try {
      for (const [name, meta] of Object.entries(body.collections)) {
        const c = new Collection(meta);
        engine.colls.set(name, c);
        for (const sm of meta.segments) c.segments.push(await Segment.open(dir, manifest.ring, cache, sm, engine.nameCap));
        // Masques portés par chaque segment ; ceux qui visent un segment disparu (fusionné depuis) sont ignorés.
        const alive = new Set(c.segments.map((x) => x.meta.id));
        for (const seg of c.segments) {
          seg.masks = seg.masks.filter((m) => alive.has(m.seg));
          for (const m of seg.masks) c.maskSet(m.seg).add(m.id, m.u, m.v, m.at);
        }
      }
      await engine.removeOrphans();
      await engine.openJournal();
    } catch (err) {
      engine.closeAll();
      throw err;
    }
    return engine;
  }

  /**
   * Ouvre le journal (le crée pour une base neuve), puis reconstruit le miroir en mémoire en rejouant
   * ses enregistrements, qui suivent `flushedSeq`.
   */
  private async openJournal(): Promise<void> {
    const ring = this.manifest.ring;
    if (this.body.journal === null) {
      const j = await Journal.create(this.dir, ring, opaqueName(), this.body.flushedSeq);
      this.journal = j;
      await this.publish({ ...this.body, journal: j.name });
      return;
    }
    let opened: Awaited<ReturnType<typeof Journal.open>>;
    try {
      opened = await Journal.open(this.dir, ring, this.body.journal, this.body.flushedSeq);
    } catch (err) {
      if (err instanceof FileNotFoundError) throw new NeuroneDBError('CORRUPT', 'Journal manquant : la base en attend un');
      throw err;
    }
    this.journal = opened.journal;
    for (const b of opened.batches) {
      for (const m of b.masks) {
        const c = this.colls.get(m.coll);
        if (c === undefined) throw new NeuroneDBError('CORRUPT', `Journal : collection non déclarée ${m.coll}`);
        if (c.maskSet(m.seg).add(m.id, m.u, m.v, m.at)) c.deltaMasks.push({ seg: m.seg, id: m.id, u: m.u, v: m.v, at: m.at });
      }
      for (const d of b.deletes) this.colls.get(d.coll)?.dropDoc(d.id);
      for (const d of b.puts) {
        const c = this.colls.get(d.coll);
        if (c === undefined) throw new NeuroneDBError('CORRUPT', `Journal : collection non déclarée ${d.coll}`);
        c.putDoc(JSON.parse(d.body) as Doc);
      }
    }
  }

  private async publish(body: Body): Promise<void> {
    await this.manifest.publish(body);
    this.body = body;
  }

  /** Supprime les fichiers qu'aucun manifeste ne référence (chargement ou vidage interrompu avant publication). */
  private async removeOrphans(): Promise<void> {
    const live = new Set<string>(['manifest-0', 'manifest-1']);
    if (this.body.journal !== null) live.add(this.body.journal);
    for (const { segments } of Object.values(this.body.collections)) {
      for (const meta of segments) {
        for (const role of FILE_ROLES) live.add(meta.files[role]);
        for (const f of Object.values(meta.indexes ?? {})) for (const name of [f.bytes, f.offsets, f.fence]) live.add(name);
      }
    }
    for (const name of await this.dir.list()) if (!live.has(name)) await this.dir.remove(name);
  }

  private check(): void {
    if (this.closed) throw new NeuroneDBError('CLOSED', 'Base fermée');
  }

  /** Collection déclarée ; sinon INVALID. */
  private existing(name: string): Collection {
    this.check();
    const c = this.colls.get(name);
    if (c === undefined) throw new NeuroneDBError('INVALID', `Collection inconnue : ${name}`);
    return c;
  }

  private edgeCollection(name: string): Collection & { meta: { edges: EdgeFields } } {
    const c = this.existing(name);
    if (c.edges === null) throw new NeuroneDBError('INVALID', `${name} n'est pas une collection d'arêtes`);
    return c as Collection & { meta: { edges: EdgeFields } };
  }

  /**
   * Déclare une collection (sans effet si elle existe déjà avec la même déclaration). `edges` : champs
   * d'arête, ou null (défaut) pour des documents simples. Une déclaration se fixe avant la première
   * écriture : la changer ensuite est refusé (INVALID).
   */
  async ensureCollection(collection: string, opts: { edges?: EdgeFields | null } = {}): Promise<void> {
    this.check();
    checkCollection(collection);
    const edges = opts.edges ?? null;
    if (edges !== null) checkEdgeFields(edges);
    const c = this.colls.get(collection);
    if (c !== undefined) {
      if (!sameEdges(c.edges, edges)) throw new NeuroneDBError('INVALID', `Collection ${collection} déjà déclarée autrement`);
      return;
    }
    const meta: CollectionMeta = { edges: edges === null ? null : { ...edges }, indexes: [], segments: [] };
    await this.publish({ ...this.body, collections: { ...this.body.collections, [collection]: meta } });
    this.colls.set(collection, new Collection(meta));
  }

  // ---------- chargement en masse ----------

  /**
   * Chargeur d'une collection neuve ou vide : `add` par lots, puis `commit` écrit le segment et le
   * publie. `edges` : champs d'arête, ou null (défaut) pour des documents simples.
   */
  async bulkLoad(collection: string, opts: { edges?: EdgeFields | null } = {}): Promise<BulkLoader> {
    await this.ensureCollection(collection, opts);
    const c = this.colls.get(collection)!;
    if (c.segments.length > 0 || c.docs.size > 0 || this.loading.has(collection)) {
      throw new NeuroneDBError('INVALID', `Collection déjà chargée : ${collection} (les écritures suivantes passent par putMany)`);
    }
    this.loading.add(collection);
    return new BulkLoader(this, collection, c.edges, c.meta.indexes.map((path) => ({ path, fold: isFolded(c.meta, path) })), this.bulkChunkDocs);
  }

  /** @internal Écrit (sans le publier) un segment d'un chargement en masse, et l'ouvre. */
  async writeBulkSegment(names: string[], edges: EdgeBuffer, ids: readonly string[], bodies: readonly string[], keys: Map<string, string[]>): Promise<Segment> {
    this.check();
    const meta = await writeSegment(this.dir, this.manifest.ring, this.body.blockBytes, { names, edges, docIds: ids, bodies });
    meta.indexes = await this.writeIndexes(keys);
    return Segment.open(this.dir, this.manifest.ring, this.cache, meta, this.nameCap);
  }

  /** @internal Publie d'un coup les segments d'un chargement en masse. */
  async publishBulk(collection: string, segs: Segment[]): Promise<void> {
    this.check();
    try {
      const c = this.existing(collection);
      const cm: CollectionMeta = { ...c.meta, segments: [...c.meta.segments, ...segs.map((s) => s.meta)] };
      await this.publish({ ...this.body, collections: { ...this.body.collections, [collection]: cm } });
      c.meta = cm;
      c.segments.push(...segs);
    } finally {
      this.loading.delete(collection);
    }
  }

  /** @internal Supprime les fichiers d'un segment jamais publié (chargement abandonné). */
  async discardSegment(seg: Segment): Promise<void> {
    seg.close();
    const m = seg.meta;
    for (const name of [...FILE_ROLES.map((r) => m.files[r]), ...Object.values(m.indexes ?? {}).flatMap((f) => [f.bytes, f.offsets, f.fence])]) {
      await this.dir.remove(name).catch(() => {});
    }
  }

  /** @internal */
  abandon(collection: string): void {
    this.loading.delete(collection);
  }

  // ---------- écritures courantes (delta) ----------

  private needJournal(): Journal {
    this.check();
    return this.journal!;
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
      const pos = await seg.positions(rest);
      const masks = c.masks.get(seg.meta.id);
      const live: number[] = [];
      const next: string[] = [];
      rest.forEach((id, i) => {
        if (pos[i]! < 0) next.push(id);
        else if (masks === undefined || !masks.has(id)) live.push(i);
      });
      const ends = c.edges === null ? null : await seg.edgesAt(live.map((i) => pos[i]!));
      live.forEach((i, k) => {
        const e = ends?.[k];
        out.push({ coll: name, seg: seg.meta.id, id: rest[i]!, u: e?.src ?? -1, v: e?.dst ?? -1, at: e?.at ?? 0 });
      });
      rest = next;
    }
    return out;
  }

  /**
   * Écrit des documents (nouveaux ou retouchés), en une transaction du delta. Dans un lot, le dernier
   * document d'un id l'emporte. Une collection non déclarée est créée (documents simples).
   */
  async putMany(collection: string, docs: readonly Doc[]): Promise<void> {
    const journal = this.needJournal();
    checkCollection(collection);
    if (this.loading.has(collection)) throw new NeuroneDBError('INVALID', `Chargement en masse en cours : ${collection}`);
    if (!Array.isArray(docs)) throw new NeuroneDBError('INVALID', 'Tableau de documents attendu');
    if (docs.length === 0) return;
    if (!this.colls.has(collection)) await this.ensureCollection(collection);
    const c = this.colls.get(collection)!;
    const last = new Map<string, { doc: Doc; text: string }>();
    for (const d of docs) {
      const text = checkDoc(d, c.edges);
      last.set(d.id, { doc: JSON.parse(text) as Doc, text });
    }
    const masks = await this.liveSegmentVersions(
      collection,
      c,
      [...last.keys()].filter((id) => !c.docs.has(id)),
    );
    const puts: DeltaDoc[] = [...last.values()].map(({ doc, text }) => ({ coll: collection, id: doc.id, body: text }));
    await journal.append({ puts, deletes: [], masks });
    // Le miroir ne change qu'une fois la transaction validée.
    this.mirrorMasks(c, masks);
    for (const { doc } of last.values()) c.putDoc(doc);
    await this.flushIfFull();
  }

  /** Supprime des documents par id, en une transaction du delta. Un id inconnu est ignoré. */
  async deleteMany(collection: string, ids: readonly string[]): Promise<void> {
    const journal = this.needJournal();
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
    await journal.append({ puts: [], deletes: inDelta.map((id) => ({ coll: collection, id })), masks });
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
   * segments plus anciens) et un nouveau journal vide, publiés ensemble avec `flushedSeq` ; l'ancien
   * journal est ensuite supprimé. Un crash avant la publication laisse des fichiers orphelins (purgés à
   * l'ouverture), l'ancien journal restant le journal courant.
   */
  async flush(): Promise<void> {
    const old = this.needJournal();
    if (this.deltaRows === 0) return;
    const flushedSeq = old.lastSeq;
    const written = new Map<string, SegmentMeta>();
    for (const [name, c] of this.colls) {
      if (c.docs.size === 0 && c.deltaMasks.length === 0) continue;
      const dict = new Dictionary();
      const edges = new EdgeBuffer();
      const ids: string[] = [];
      const bodies: string[] = [];
      const keys = new Map(c.meta.indexes.map((path) => [path, [] as string[]]));
      for (const doc of [...c.docs.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
        for (const [path, list] of keys) for (const k of keysOf(doc, parsePath(path), isFolded(c.meta, path))) list.push(k);
        if (c.edges !== null) {
          const e = edgeOf(doc, c.edges);
          edges.push(dict.intern(e.from), dict.intern(e.to), e.at);
        }
        ids.push(doc.id);
        bodies.push(segmentBody(doc, c.edges));
      }
      const meta = await writeSegment(this.dir, this.manifest.ring, this.body.blockBytes, { names: dict.values, edges, docIds: ids, bodies, masks: c.deltaMasks });
      meta.indexes = await this.writeIndexes(keys);
      written.set(name, meta);
    }
    const collections = { ...this.body.collections };
    for (const [name, meta] of written) collections[name] = { ...collections[name]!, segments: [...collections[name]!.segments, meta] };
    const next = await Journal.create(this.dir, this.manifest.ring, opaqueName(), flushedSeq);
    try {
      await this.publish({ ...this.body, collections, flushedSeq, journal: next.name });
    } catch (err) {
      next.close();
      throw err;
    }
    this.journal = next;
    old.close();
    this.afterFlushPublish?.();
    await this.dir.remove(old.name);
    for (const [name, meta] of written) {
      const c = this.colls.get(name)!;
      c.meta = collections[name]!;
      const seg = await Segment.open(this.dir, this.manifest.ring, this.cache, meta, this.nameCap);
      // seg.masks : les masques qu'il porte (déjà dans les MaskSet de la collection), gardés pour une fusion partielle.
      c.segments.push(seg);
      c.docs.clear();
      c.adj.clear();
      c.deltaMasks = [];
    }
    for (const name of written.keys()) await this.autoCompact(name);
  }

  /**
   * Compaction par niveaux, après un vidage : le niveau d'un segment est le logarithme, en base
   * `maxSegments`, de sa taille rapportée à `deltaMaxRows`. Dès qu'un niveau compte `maxSegments`
   * segments, eux seuls sont fusionnés (le résultat monte d'un niveau). Le gros segment d'un
   * chargement en masse n'est donc réécrit qu'après beaucoup d'écritures ; la compaction complète
   * reste à `compact()`.
   */
  private async autoCompact(name: string): Promise<void> {
    const c = this.colls.get(name)!;
    const fanout = Math.max(2, Math.floor(this.maxSegments));
    const level = (seg: Segment) => (seg.meta.docs <= this.deltaMaxRows ? 0 : Math.floor(Math.log(seg.meta.docs / this.deltaMaxRows) / Math.log(fanout) + 1e-9));
    for (;;) {
      const byLevel = new Map<number, Segment[]>();
      for (const seg of c.segments) {
        const l = level(seg);
        let list = byLevel.get(l);
        if (list === undefined) byLevel.set(l, (list = []));
        list.push(seg);
      }
      const full = [...byLevel.entries()].filter(([, list]) => list.length >= fanout).sort((a, b) => a[0] - b[0])[0];
      if (full === undefined) return;
      await this.mergeMembers(name, c, full[1]);
    }
  }

  /**
   * Fusionne ces segments en un seul, placé au rang du plus récent d'entre eux. Les versions masquées
   * sont écartées ; les masques qu'ils portent sur d'autres segments encore présents passent au
   * segment fusionné.
   */
  private async mergeMembers(name: string, c: Collection, members: Segment[]): Promise<void> {
    const ids = new Set(members.map((x) => x.meta.id));
    const alive = new Set(c.segments.map((x) => x.meta.id));
    const seen = new Set<string>();
    const carry = members
      .flatMap((x) => x.masks)
      .filter((m) => !ids.has(m.seg) && alive.has(m.seg) && !seen.has(m.seg + '\u0000' + m.id) && seen.add(m.seg + '\u0000' + m.id));
    const sources = members.map((seg) => ({ seg, masks: c.masks.get(seg.meta.id) }));
    const meta = await mergeSegments(this.dir, this.manifest.ring, this.body.blockBytes, sources, { edges: c.edges !== null, indexes: c.meta.indexes, carryMasks: carry });
    const newest = members.reduce((a, x) => Math.max(a, c.segments.indexOf(x)), -1);
    const order: (Segment | null)[] = [];
    c.segments.forEach((x, i) => {
      if (i === newest) order.push(null); // place du segment fusionné
      else if (!ids.has(x.meta.id)) order.push(x);
    });
    const metas = order.map((x) => (x === null ? meta : x.meta));
    const cm: CollectionMeta = { ...c.meta, segments: metas };
    await this.publish({ ...this.body, collections: { ...this.body.collections, [name]: cm } });
    const merged = await Segment.open(this.dir, this.manifest.ring, this.cache, meta, this.nameCap);
    merged.masks = carry.slice();
    c.meta = cm;
    c.segments = order.map((x) => x ?? merged);
    for (const id of ids) c.masks.delete(id);
    for (const seg of members) await this.discardSegment(seg);
  }

  /**
   * Compaction : réunit tous les segments de la collection en un seul, sans les versions masquées
   * (le delta est vidé d'abord). Mémoire bornée par des tableaux typés (8 octets par arête, 4 par
   * nœud et par segment) ; durée proportionnelle à la taille de la collection. Un crash avant la
   * publication laisse des fichiers orphelins, purgés à l'ouverture.
   */
  async compact(collection: string): Promise<void> {
    const c = this.existing(collection);
    if (this.loading.has(collection)) throw new NeuroneDBError('INVALID', `Chargement en masse en cours : ${collection}`);
    if (this.deltaRows > 0) await this.flush();
    if (c.segments.length <= 1 && c.maskCount === 0) return;
    await this.mergeMembers(collection, c, [...c.segments]);
    c.masks = new Map();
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
  private async neighborIds(seg: Segment, nodes: Int32Array, w: TimeWindow, masks?: MaskSet): Promise<number[][]> {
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
    const c = this.edgeCollection(collection);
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
      if (seg.meta.edges === 0) continue;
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
    const c = this.edgeCollection(collection);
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

  /** Documents de ces ids, dans le même ordre (null pour un id absent). */
  async getMany(collection: string, ids: readonly string[]): Promise<(Doc | null)[]> {
    const c = this.existing(collection);
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) throw new NeuroneDBError('INVALID', "Tableau d'ids attendu");
    const out: (Doc | null)[] = new Array(ids.length).fill(null);
    let rest: number[] = [];
    ids.forEach((id, i) => {
      const d = c.docs.get(id);
      if (d !== undefined) out[i] = structuredClone(d);
      else rest.push(i);
    });
    // Le segment le plus récent qui contient l'id décide : masquée, la version est retouchée ou supprimée.
    for (let s = c.segments.length - 1; s >= 0 && rest.length > 0; s--) {
      const seg = c.segments[s]!;
      const pos = await seg.positions(rest.map((i) => ids[i]!));
      const masks = c.masks.get(seg.meta.id);
      const hits: number[] = [];
      const next: number[] = [];
      rest.forEach((i, k) => {
        if (pos[k]! < 0) next.push(i);
        else if (masks === undefined || !masks.has(ids[i]!)) hits.push(k);
      });
      const at = hits.map((k) => pos[k]!);
      const bodies = await seg.bodies(at);
      let edges: ({ from: string; to: string; at: number } | null)[] = hits.map(() => null);
      if (c.edges !== null && hits.length > 0) {
        const ends = await seg.edgesAt(at);
        const names = await seg.names(ends.flatMap((e) => [e.src, e.dst]));
        edges = ends.map((e, j) => ({ from: names[2 * j]!, to: names[2 * j + 1]!, at: e.at }));
      }
      hits.forEach((k, j) => (out[rest[k]!] = rebuild(ids[rest[k]!]!, bodies[j]!, c.edges, edges[j]!)));
      rest = next;
    }
    return out;
  }

  /** Document d'id donné, ou null s'il n'existe pas. */
  async get(collection: string, id: string): Promise<Doc | null> {
    if (typeof id !== 'string') throw new NeuroneDBError('INVALID', 'Id de document invalide');
    return (await this.getMany(collection, [id]))[0]!;
  }

  // ---------- index de champ et find ----------

  /** Écrit les index annexes d'un segment (clés non triées : triées ici). */
  private async writeIndexes(keys: Map<string, string[]>): Promise<Record<string, IndexFiles>> {
    const out: Record<string, IndexFiles> = {};
    for (const [path, list] of keys) out[path] = await writeSortedIndex(this.dir, this.manifest.ring, this.body.blockBytes, list.sort());
    return out;
  }

  /** Clés d'index de tous les documents d'un segment (versions masquées comprises : elles sont écartées à la lecture). */
  private async segmentKeys(c: Collection, seg: Segment, parts: readonly string[], fold: boolean): Promise<string[]> {
    const out: string[] = [];
    const STEP = 4096;
    for (let a = 0; a < seg.meta.docs; a += STEP) {
      const b = Math.min(seg.meta.docs, a + STEP);
      const pos = Array.from({ length: b - a }, (_, i) => a + i);
      const ids = await seg.idsAt(a, b);
      const bodies = await seg.bodies(pos);
      let edges: ({ from: string; to: string; at: number } | null)[] = pos.map(() => null);
      if (c.edges !== null) {
        const ends = await seg.edgesAt(pos);
        const names = await seg.names(ends.flatMap((e) => [e.src, e.dst]));
        edges = ends.map((e, j) => ({ from: names[2 * j]!, to: names[2 * j + 1]!, at: e.at }));
      }
      ids.forEach((id, i) => {
        for (const k of keysOf(rebuild(id, bodies[i]!, c.edges, edges[i]!), parts, fold)) out.push(k);
      });
    }
    return out;
  }

  /**
   * Déclare un index sur un champ (chemin pointé, `a.b`) : écrit un index annexe pour chaque segment
   * existant, puis pour chaque nouveau segment. Sans effet s'il existe déjà. Sur un gros segment,
   * l'index est construit en mémoire (comme un chargement en masse) ; indexer les extrémités d'une
   * collection d'arêtes relit tous ses identifiants. `fold` : les textes sont rangés et cherchés sans
   * accents ni majuscules (« Émilie » avec « emilie », avant « Zoé ») ; il se fixe à la déclaration.
   */
  async ensureIndex(collection: string, path: string, opts: { fold?: boolean } = {}): Promise<void> {
    const c = this.existing(collection);
    const parts = parsePath(path);
    const fold = opts.fold === true;
    if (this.loading.has(collection)) throw new NeuroneDBError('INVALID', `Chargement en masse en cours : ${collection}`);
    if (c.meta.indexes.includes(path)) {
      if (isFolded(c.meta, path) !== fold) throw new NeuroneDBError('INVALID', `Index ${path} déjà déclaré ${fold ? 'sans' : 'avec'} fold`);
      return;
    }
    const files: IndexFiles[] = [];
    for (const seg of c.segments) files.push(await writeSortedIndex(this.dir, this.manifest.ring, this.body.blockBytes, (await this.segmentKeys(c, seg, parts, fold)).sort()));
    const segments = c.segments.map((seg, i) => ({ ...seg.meta, indexes: { ...(seg.meta.indexes ?? {}), [path]: files[i]! } }));
    const meta: CollectionMeta = { ...c.meta, indexes: [...c.meta.indexes, path], folded: fold ? [...(c.meta.folded ?? []), path] : c.meta.folded, segments };
    await this.publish({ ...this.body, collections: { ...this.body.collections, [collection]: meta } });
    c.meta = meta;
    for (let i = 0; i < c.segments.length; i++) {
      const seg = c.segments[i]!;
      seg.meta.indexes = segments[i]!.indexes;
      seg.indexes.set(path, await SortedIndex.open(this.dir, this.manifest.ring, this.cache, files[i]!));
    }
  }

  /**
   * Documents dont le champ indexé satisfait la condition, triés par (valeur, id) : égalité
   * (`{ where: { pays: 'FR' } }`) ou intervalle (`{ where: { date: { gte, lt } } }`), un seul champ,
   * déclaré par `ensureIndex` (sinon INVALID). `limit` : 100 par défaut, 10 000 au plus. `next` :
   * curseur à passer en `after` pour la page suivante, null à la fin. Un document dont un tableau a
   * plusieurs éléments dans l'intervalle sort une fois par page (il peut ressortir à la suivante).
   */
  async find(collection: string, q: { where: Record<string, Condition>; limit?: number; after?: string | null }): Promise<{ docs: Doc[]; next: string | null }> {
    const c = this.existing(collection);
    if (typeof q !== 'object' || q === null || typeof q.where !== 'object' || q.where === null) throw new NeuroneDBError('INVALID', 'find : { where } attendu');
    const fields = Object.keys(q.where);
    if (fields.length !== 1) throw new NeuroneDBError('INVALID', 'find : une condition sur un seul champ (P1)');
    const path = fields[0]!;
    const parts = parsePath(path);
    if (!c.meta.indexes.includes(path)) throw new NeuroneDBError('INVALID', `find : champ non indexé ${path} (ensureIndex d'abord)`);
    const limit = q.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new NeuroneDBError('INVALID', 'find : limit entre 1 et 10 000');
    const fold = isFolded(c.meta, path);
    const cond = q.where[path]!;
    let { lo, hi } = rangeOf(fold ? foldCondition(cond) : cond);
    if (q.after !== undefined && q.after !== null) {
      if (typeof q.after !== 'string') throw new NeuroneDBError('INVALID', 'find : curseur invalide');
      const next = q.after + '\u0000';
      if (next > lo) lo = next;
    }
    if (lo >= hi) return { docs: [], next: null };
    // Chaque source rend au plus `limit` clés visibles de [lo, hi), dans l'ordre.
    const keys: string[] = [];
    for (const seg of c.segments) {
      const idx = seg.indexes.get(path);
      if (idx === undefined) throw new NeuroneDBError('CORRUPT', `Index ${path} manquant dans un segment`);
      const masks = c.masks.get(seg.meta.id);
      let p = await idx.lowerBound(lo);
      let taken = 0;
      const step = Math.max(64, limit);
      while (taken < limit && p < idx.count) {
        const chunk = await idx.read(p, p + step);
        p += chunk.length;
        let done = false;
        for (const k of chunk) {
          if (k >= hi) {
            done = true;
            break;
          }
          if (masks?.has(idOfKey(k))) continue;
          keys.push(k);
          if (++taken >= limit) break;
        }
        if (done) break;
      }
    }
    for (const doc of c.docs.values()) for (const k of keysOf(doc, parts, fold)) if (k >= lo && k < hi) keys.push(k);
    keys.sort();
    const page = keys.slice(0, limit);
    const ids = [...new Set(page.map(idOfKey))];
    const got = await this.getMany(collection, ids);
    const docs = got.filter((d): d is Doc => d !== null && matches(d, parts, cond, fold));
    return { docs, next: page.length === limit && keys.length >= limit ? page[page.length - 1]! : null };
  }

  // ---------- état ----------

  /** @internal Nœuds des segments de la collection (somme par segment ; exact quand il n'y en a qu'un). */
  nodeCount(collection: string): number {
    return this.existing(collection).segments.reduce((n, s) => n + s.meta.n, 0);
  }

  stats(): EngineStats {
    this.check();
    const collections: EngineStats['collections'] = {};
    let resident = 0;
    let cachedNames = 0;
    for (const [name, c] of this.colls) {
      let docs = c.docs.size - c.maskCount;
      for (const seg of c.segments) {
        docs += seg.meta.docs;
        resident += seg.residentBytes;
        cachedNames += seg.cachedNames;
      }
      for (const m of c.masks.values()) resident += m.approxBytes;
      collections[name] = { edges: c.edges !== null, segments: c.segments.length, docs, deltaDocs: c.docs.size, masks: c.maskCount };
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
    this.journal?.close();
    this.journal = null;
  }

  /** Ferme tous les fichiers (les handles synchrones sont relâchés tout de suite) et efface le cache. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeAll();
    this.manifest.ring?.close();
  }
}


export class BulkLoader {
  private names = new Dictionary();
  private edges = new EdgeBuffer();
  private ids: string[] = [];
  private bodies: string[] = [];
  private keys: Map<string, string[]>;
  /** Segments déjà écrits (pas encore publiés), avec le filtre et les bornes de leurs ids. */
  private written: { seg: Segment; bloom: BloomFilter; min: string; max: string }[] = [];
  private total = 0;
  private done = false;
  private published = false;

  constructor(
    private readonly engine: Engine,
    readonly collection: string,
    private readonly fields: EdgeFields | null,
    private readonly indexes: readonly { path: string; fold: boolean }[],
    private readonly chunkDocs: number,
  ) {
    this.keys = new Map(indexes.map((i) => [i.path, []]));
  }

  /** Ajoute un lot de documents ; un lot invalide est refusé en entier. Un segment est écrit tous les `bulkChunkDocs` documents. */
  async add(batch: readonly Doc[]): Promise<void> {
    if (this.done) throw new NeuroneDBError('CLOSED', 'Chargement déjà terminé');
    for (const d of batch) checkDoc(d, this.fields);
    for (const d of batch) {
      if (this.fields !== null) {
        const e = edgeOf(d, this.fields);
        this.edges.push(this.names.intern(e.from), this.names.intern(e.to), e.at);
      }
      this.ids.push(d.id);
      this.bodies.push(segmentBody(d, this.fields));
      for (const i of this.indexes) for (const k of keysOf(d, parsePath(i.path), i.fold)) this.keys.get(i.path)!.push(k);
      this.total++;
      if (this.ids.length >= this.chunkDocs) await this.spill();
    }
  }

  get count(): number {
    return this.total;
  }

  /** Écrit le lot en cours comme un segment (non publié), après avoir vérifié ses ids contre les lots précédents. */
  private async spill(): Promise<void> {
    const ids = this.ids;
    let min = ids[0] ?? '';
    let max = min;
    for (const id of ids) {
      if (id < min) min = id;
      if (id > max) max = id;
    }
    // Ids en double d'un lot à l'autre : bornes disjointes (ids croissants : rien à faire), sinon filtre puis vérification.
    for (const w of this.written) {
      if (ids.length === 0 || min > w.max || max < w.min) continue;
      const candidates = ids.filter((id) => w.bloom.mayContain(id));
      if (candidates.length === 0) continue;
      const pos = await w.seg.positions(candidates);
      const dup = candidates.find((_, i) => pos[i]! >= 0);
      if (dup !== undefined) throw new NeuroneDBError('INVALID', `Id en double dans le chargement : ${dup}`);
    }
    const seg = await this.engine.writeBulkSegment(this.names.values, this.edges, ids, this.bodies, this.keys);
    this.written.push({ seg, bloom: BloomFilter.build(ids), min, max });
    this.names = new Dictionary();
    this.edges = new EdgeBuffer();
    this.ids = [];
    this.bodies = [];
    this.keys = new Map(this.indexes.map((i) => [i.path, []]));
  }

  /**
   * Écrit le dernier lot et publie tous les segments d'un coup. Rend le nombre de documents, de
   * segments, et de nœuds (somme par segment : un nœud présent dans deux lots compte deux fois). Un id
   * en double est refusé (INVALID).
   */
  async commit(): Promise<{ nodes: number; docs: number; segments: number }> {
    if (this.done) throw new NeuroneDBError('CLOSED', 'Chargement déjà terminé');
    this.done = true;
    try {
      if (this.ids.length > 0 || this.written.length === 0) await this.spill();
      await this.engine.publishBulk(
        this.collection,
        this.written.map((w) => w.seg),
      );
      this.published = true;
    } catch (err) {
      if (!this.published) for (const w of this.written) await this.engine.discardSegment(w.seg);
      this.engine.abandon(this.collection);
      throw err;
    } finally {
      this.names = new Dictionary();
      this.edges = new EdgeBuffer();
      this.ids = [];
      this.bodies = [];
    }
    const chunks = this.written.length;
    this.written = [];
    // Plusieurs lots : réunis en un seul segment (chemin rapide des parcours).
    if (chunks > 1) await this.engine.compact(this.collection);
    const st = this.engine.stats().collections[this.collection]!;
    return { nodes: this.engine.nodeCount(this.collection), docs: this.total, segments: st.segments };
  }

  /** Abandonne le chargement sans rien publier ; les segments déjà écrits sont supprimés. */
  async abort(): Promise<void> {
    if (this.done) return;
    this.done = true;
    for (const w of this.written) await this.engine.discardSegment(w.seg);
    this.written = [];
    this.engine.abandon(this.collection);
  }
}
