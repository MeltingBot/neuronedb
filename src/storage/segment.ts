// Segment d'arêtes immuable (DESIGN §5) : dictionnaire des identifiants de nœuds et CSR temporel
// symétrique. Écrit une fois au chargement en masse, puis lu à travers le cache borné.
//
// Fichiers (noms opaques, chacun scellé sous sa propre sous-clé, l'id du fichier étant son nom) :
// - `dictBytes` / `dictOffsets` : chaînes des nœuds par id dense (ordre de première apparition) ;
// - `sortedBytes` / `sortedOffsets` / `sortedIds` : les mêmes chaînes dans l'ordre trié, et leur id ;
// - `fence` : une chaîne triée sur FENCE (résidente) pour guider la recherche ;
// - `offsets` (n + 1 entiers, résident), `nbr`, `sec`, `ms` : le CSR temporel ;
// - `docBytes` / `docOffsets` : les ids des arêtes (documents), triés ; `docFence` : un id sur FENCE
//   (résident) ; `docPos` : pour chaque id, la position de son entrée origine → extrémité dans le CSR.
//   L'extrémité et l'horodatage s'y lisent, l'origine se retrouve dans les offsets résidents ;
// - `masks` : les masques que ce segment porte sur des segments plus anciens (versions retouchées ou
//   supprimées depuis), en JSON ; vide pour un segment de chargement en masse ;
// - `bloom` : filtre de Bloom des identifiants de nœuds (résident), qui écarte les noms absents.

import { buildSymmetricCsr, type EdgeBuffer } from '../indexes/adjacency/csr';
import { sealFile } from '../crypto/blocks';
import type { KeyRing } from '../crypto/keys';
import { NeuroneDBError } from '../errors';
import { BloomFilter } from './bloom';
import type { BlockCache, PagedFile } from './cache';
import { writeAll, type Dir, type SyncFile } from './fs';

/** Taille d'un groupe de l'index trié : une chaîne sur FENCE reste en mémoire. */
export const FENCE = 64;

/** Entrées au plus du cache d'identifiants (nom ↔ id dense), par segment, par défaut : du clair borné en mémoire. */
export const NAME_CACHE_ENTRIES = 1 << 16;

export const FILE_ROLES = [
  'dictBytes',
  'dictOffsets',
  'sortedBytes',
  'sortedOffsets',
  'sortedIds',
  'fence',
  'offsets',
  'nbr',
  'sec',
  'ms',
  'docBytes',
  'docOffsets',
  'docFence',
  'docPos',
  'masks',
  'bloom',
] as const;
export type FileRole = (typeof FILE_ROLES)[number];

/** Masque porté par un segment : la version `id` du segment `seg` est cachée. `u`, `v` : ids denses de ses extrémités dans `seg`. */
export interface SegmentMask {
  seg: string;
  id: string;
  u: number;
  v: number;
  at: number;
}

/** Description d'un segment, rangée dans le manifeste. */
export interface SegmentMeta {
  kind: 'edges';
  /** Identifiant du segment (opaque), auquel se réfèrent les masques des segments plus récents. */
  id: string;
  /** Nombre de nœuds (ids denses 0..n-1) et d'arêtes chargées. */
  n: number;
  edges: number;
  minKey: number;
  maxKey: number;
  files: Record<FileRole, string>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Décode une chaîne UTF-8 ; chemin rapide sans TextDecoder pour les chaînes courtes en ASCII. */
function utf8(b: Uint8Array): string {
  if (b.length <= 64) {
    let ascii = true;
    for (let i = 0; i < b.length; i++) if (b[i]! >= 0x80) (ascii = false), (i = b.length);
    if (ascii) return String.fromCharCode.apply(null, b as unknown as number[]);
  }
  return decoder.decode(b);
}
const bytesOf = (v: ArrayBufferView) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);

/** Nom de fichier opaque : 16 caractères hexadécimaux aléatoires. */
export function opaqueName(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Chaînes bout à bout en UTF-8 et leurs offsets, en une passe dans un seul tampon (pas d'allocation par chaîne). */
function stringBlock(values: readonly string[]): { bytes: Uint8Array; offsets: Uint32Array } {
  const offsets = new Uint32Array(values.length + 1);
  let chars = 0;
  for (const v of values) chars += v.length;
  let bytes = new Uint8Array(chars);
  let at = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    let k = 0;
    // Chemin ASCII : un octet par caractère.
    if (at + v.length <= bytes.length) {
      for (; k < v.length; k++) {
        const c = v.charCodeAt(k);
        if (c >= 0x80) break;
        bytes[at + k] = c;
      }
    }
    if (k === v.length) at += v.length;
    else {
      // Caractère non ASCII : au plus 3 octets par unité UTF-16.
      const need = at + 3 * v.length;
      if (need > bytes.length) {
        const grown = new Uint8Array(Math.max(need, bytes.length * 2));
        grown.set(bytes.subarray(0, at));
        bytes = grown;
      }
      at += encoder.encodeInto(v, bytes.subarray(at)).written;
    }
    offsets[i + 1] = at;
  }
  return { bytes: bytes.subarray(0, at), offsets };
}

/**
 * Construit et écrit un segment. Les fichiers sont écrits et forcés sur le disque ; le segment n'est
 * visible qu'une fois le manifeste publié par l'appelant.
 */
export async function writeEdgeSegment(
  dir: Dir,
  ring: KeyRing | null,
  blockBytes: number,
  names: string[],
  edges: EdgeBuffer,
  docIds: readonly string[],
  masks: readonly SegmentMask[] = [],
): Promise<SegmentMeta> {
  const n = names.length;
  const m = edges.length;
  if (docIds.length !== m) throw new Error('Un id par arête attendu');
  const byString = (values: readonly string[]) => (a: number, b: number) => (values[a]! < values[b]! ? -1 : values[a]! > values[b]! ? 1 : 0);
  // Arêtes dans l'ordre de leurs ids (tri évité s'ils arrivent déjà croissants) ; deux arêtes de même id sont refusées.
  let docOrder = Uint32Array.from({ length: m }, (_, i) => i);
  let increasing = true;
  for (let k = 1; k < m && increasing; k++) if (!(docIds[k - 1]! < docIds[k]!)) increasing = false;
  if (!increasing) docOrder = docOrder.sort(byString(docIds));
  for (let k = 1; k < m; k++) {
    if (docIds[docOrder[k]!] === docIds[docOrder[k - 1]!]) throw new NeuroneDBError('INVALID', `Id en double dans le chargement : ${docIds[docOrder[k]!]}`);
  }
  const sortedDocIds = increasing ? docIds : Array.from(docOrder, (i) => docIds[i]!);
  const docs = stringBlock(sortedDocIds);
  const csrPos = new Uint32Array(m);
  const g = buildSymmetricCsr(n, edges, csrPos);
  const dict = stringBlock(names);
  const order = Uint32Array.from({ length: n }, (_, i) => i).sort(byString(names));
  const sortedNames = Array.from(order, (i) => names[i]!);
  const sorted = stringBlock(sortedNames);
  const fence = encoder.encode(JSON.stringify(sortedNames.filter((_, k) => k % FENCE === 0)));
  const docFence = encoder.encode(JSON.stringify(sortedDocIds.filter((_, k) => k % FENCE === 0)));
  const docPos = new Uint32Array(m);
  for (let k = 0; k < m; k++) docPos[k] = csrPos[docOrder[k]!]!;
  const contents: Record<FileRole, Uint8Array> = {
    dictBytes: dict.bytes,
    dictOffsets: bytesOf(dict.offsets),
    sortedBytes: sorted.bytes,
    sortedOffsets: bytesOf(sorted.offsets),
    sortedIds: bytesOf(order),
    fence,
    offsets: bytesOf(g.offsets),
    nbr: bytesOf(g.nbr),
    sec: bytesOf(g.sec),
    ms: bytesOf(g.ms),
    docBytes: docs.bytes,
    docOffsets: bytesOf(docs.offsets),
    docFence,
    docPos: bytesOf(docPos),
    masks: encoder.encode(JSON.stringify(masks.map((x) => [x.seg, x.id, x.u, x.v, x.at]))),
    bloom: BloomFilter.build(names).encode(),
  };
  const files = {} as Record<FileRole, string>;
  for (const role of FILE_ROLES) {
    const name = opaqueName();
    const plain = contents[role];
    const data = ring === null ? plain : await sealFile(await ring.cipher(name), name, plain, blockBytes);
    const f = await dir.open(name, true);
    try {
      writeAll(f, data);
    } finally {
      f.close();
    }
    files[role] = name;
  }
  // Segment sans arête (il ne porte que des masques) : bornes vides, mais finies pour le JSON du manifeste.
  return { kind: 'edges', id: opaqueName(), n, edges: m, minKey: m === 0 ? 0 : g.minKey, maxKey: m === 0 ? -1 : g.maxKey, files };
}

/** Segment ouvert : fichiers paginés, plus ce qui reste résident (offsets du CSR, bornes de l'index trié). */
export class EdgeSegment {
  private nameOf = new Map<number, string>();
  private idOf = new Map<string, number>();
  /** Ids du cache d'identifiants par ordre d'entrée (anneau) : l'éviction reste en O(1). */
  private order: Int32Array;
  private head = 0;
  private constructor(
    readonly meta: SegmentMeta,
    private readonly cache: BlockCache,
    private readonly paged: Record<FileRole, PagedFile>,
    private readonly handles: SyncFile[],
    /** Résident : offsets du CSR (n + 1). */
    readonly offsets: Uint32Array,
    /** Résident : une chaîne triée sur FENCE. */
    private readonly fence: string[],
    /** Résident : un id d'arête trié sur FENCE. */
    private readonly docFence: string[],
    private readonly nameCap: number,
    /** Masques portés par ce segment, lus à l'ouverture (le moteur les reprend puis les oublie ici). */
    public masks: SegmentMask[],
    /** Résident : filtre des identifiants de nœuds. */
    private readonly bloom: BloomFilter,
  ) {
    this.order = new Int32Array(nameCap);
  }

  static async open(dir: Dir, ring: KeyRing | null, cache: BlockCache, meta: SegmentMeta, nameCap = NAME_CACHE_ENTRIES): Promise<EdgeSegment> {
    const handles: SyncFile[] = [];
    const paged = {} as Record<FileRole, PagedFile>;
    try {
      for (const role of FILE_ROLES) {
        const name = meta.files[role];
        const f = await dir.open(name, false);
        handles.push(f);
        paged[role] = cache.add(f, ring === null ? null : await ring.cipher(name), name);
      }
      const offsets = new Uint32Array(meta.n + 1);
      const fenceBytes = new Uint8Array(paged.fence.bytes);
      const docFenceBytes = new Uint8Array(paged.docFence.bytes);
      const maskBytes = new Uint8Array(paged.masks.bytes);
      const bloomBytes = new Uint8Array(paged.bloom.bytes);
      await cache.read([
        { file: paged.bloom, from: 0, to: paged.bloom.bytes, out: bloomBytes, outAt: 0 },
        { file: paged.masks, from: 0, to: paged.masks.bytes, out: maskBytes, outAt: 0 },
        { file: paged.offsets, from: 0, to: paged.offsets.bytes, out: bytesOf(offsets), outAt: 0 },
        { file: paged.fence, from: 0, to: paged.fence.bytes, out: fenceBytes, outAt: 0 },
        { file: paged.docFence, from: 0, to: paged.docFence.bytes, out: docFenceBytes, outAt: 0 },
      ]);
      const e = meta.edges;
      if (
        paged.offsets.bytes !== (meta.n + 1) * 4 ||
        offsets[meta.n] !== 2 * e ||
        paged.nbr.bytes !== 8 * e ||
        paged.docOffsets.bytes !== (e + 1) * 4 ||
        paged.docPos.bytes !== 4 * e
      ) {
        throw new NeuroneDBError('CORRUPT', 'Segment incohérent avec le manifeste');
      }
      const fence = JSON.parse(decoder.decode(fenceBytes)) as string[];
      const docFence = JSON.parse(decoder.decode(docFenceBytes)) as string[];
      const masks = (JSON.parse(decoder.decode(maskBytes)) as [string, string, number, number, number][]).map(([seg, id, u, v, at]) => ({ seg, id, u, v, at }));
      fenceBytes.fill(0);
      docFenceBytes.fill(0);
      maskBytes.fill(0);
      let bloom: BloomFilter;
      try {
        bloom = BloomFilter.decode(bloomBytes);
      } catch {
        throw new NeuroneDBError('CORRUPT', 'Filtre de Bloom du segment invalide');
      }
      return new EdgeSegment(meta, cache, paged, handles, offsets, fence, docFence, nameCap, masks, bloom);
    } catch (err) {
      for (const h of handles) h.close();
      throw err;
    }
  }

  /** Octets résidents en permanence (hors cache). */
  get residentBytes(): number {
    const strings = (a: string[]) => a.reduce((n, s) => n + s.length * 2, 0);
    return this.offsets.byteLength + strings(this.fence) + strings(this.docFence) + this.bloom.bytes;
  }

  close(): void {
    this.nameOf.clear();
    this.idOf.clear();
    this.head = 0;
    for (const h of this.handles) h.close();
    this.handles.length = 0;
  }

  // ---------- dictionnaire ----------

  /** Ids denses des identifiants demandés (-1 si absent), par recherche dans l'index trié. */
  async lookup(names: readonly string[]): Promise<Int32Array> {
    const out = new Int32Array(names.length).fill(-1);
    const missing: number[] = [];
    names.forEach((name, i) => {
      const id = this.idOf.get(name);
      if (id !== undefined) out[i] = id;
      else if (this.bloom.mayContain(name)) missing.push(i); // sinon : sûrement absent, rien à lire
    });
    if (missing.length === 0) return out;
    const found = await this.lookupRaw(missing.map((i) => names[i]!));
    missing.forEach((i, k) => {
      out[i] = found[k]!;
      if (found[k]! >= 0) this.remember(found[k]!, names[i]!);
    });
    return out;
  }

  /** Identifiants des ids denses demandés, dans le même ordre. */
  async names(ids: ArrayLike<number>): Promise<string[]> {
    const out: string[] = new Array(ids.length);
    const missing: number[] = [];
    for (let k = 0; k < ids.length; k++) {
      const name = this.nameOf.get(ids[k]!);
      if (name === undefined) missing.push(k);
      else out[k] = name;
    }
    if (missing.length === 0) return out;
    const missingIds = Uint32Array.from(missing, (k) => ids[k]!);
    const got = await this.namesRaw(missingIds);
    missing.forEach((k, j) => {
      out[k] = got[j]!;
      this.remember(missingIds[j]!, got[j]!);
    });
    return out;
  }

  /** Mémorise une correspondance ; au-delà du plafond, la plus ancienne est oubliée. */
  private remember(id: number, name: string): void {
    if (this.nameCap === 0 || this.nameOf.has(id)) return;
    if (this.nameOf.size >= this.nameCap) {
      // Pas de `entries().next()` : sur une Map dont on supprime, ce parcours saute les trous et devient quadratique.
      const oldId = this.order[this.head]!;
      const oldName = this.nameOf.get(oldId)!;
      this.nameOf.delete(oldId);
      this.idOf.delete(oldName);
    }
    this.order[this.head] = id;
    this.head = this.head + 1 === this.nameCap ? 0 : this.head + 1;
    this.nameOf.set(id, name);
    this.idOf.set(name, id);
  }

  /** Nombre d'identifiants en clair gardés par le cache d'identifiants. */
  get cachedNames(): number {
    return this.nameOf.size;
  }

  private async lookupRaw(names: readonly string[]): Promise<Int32Array> {
    const { pos, payload } = await this.searchSorted(this.paged.sortedBytes, this.paged.sortedOffsets, this.fence, this.meta.n, names, this.paged.sortedIds);
    const out = new Int32Array(names.length).fill(-1);
    for (let i = 0; i < names.length; i++) if (pos[i]! >= 0) out[i] = payload![i]!;
    return out;
  }

  /**
   * Recherche de chaînes dans un index trié paginé (`bytes`, `offsets`), guidée par sa `fence`
   * résidente : position triée de chaque clé (-1 si absente) et, si `payloadFile` est donné, la valeur
   * u32 rangée à cette position. Les groupes voisins sont lus d'un seul tenant ; seules les chaînes
   * sondées sont décodées.
   */
  private async searchSorted(
    bytesFile: PagedFile,
    offsetsFile: PagedFile,
    fence: readonly string[],
    count: number,
    keys: readonly string[],
    payloadFile?: PagedFile,
  ): Promise<{ pos: Int32Array; payload: Uint32Array | null }> {
    const pos = new Int32Array(keys.length).fill(-1);
    const payload = payloadFile === undefined ? null : new Uint32Array(keys.length);
    if (count === 0 || keys.length === 0) return { pos, payload };
    // Groupe de chaque clé : dernière borne <= clé.
    const groupOf = new Int32Array(keys.length).fill(-1);
    keys.forEach((key, i) => {
      let lo = 0;
      let hi = fence.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (fence[mid]! <= key) lo = mid + 1;
        else hi = mid;
      }
      groupOf[i] = lo - 1; // -1 : plus petit que tout
    });
    const gs = [...new Set(groupOf)].filter((g) => g >= 0).sort((a, b) => a - b);
    if (gs.length === 0) return { pos, payload };
    const spans = runs(gs, 4).map(([g0, g1]) => {
      const p0 = g0 * FENCE;
      const p1 = Math.min(count, (g1 + 1) * FENCE);
      return { p0, p1, offs: new Uint32Array(p1 - p0 + 1), vals: new Uint32Array(payloadFile === undefined ? 0 : p1 - p0), text: new Uint8Array(0) };
    });
    await this.cache.read(
      spans.flatMap((sp) => [
        { file: offsetsFile, from: sp.p0 * 4, to: (sp.p1 + 1) * 4, out: bytesOf(sp.offs), outAt: 0 },
        ...(payloadFile === undefined ? [] : [{ file: payloadFile, from: sp.p0 * 4, to: sp.p1 * 4, out: bytesOf(sp.vals), outAt: 0 }]),
      ]),
    );
    for (const sp of spans) sp.text = new Uint8Array(sp.offs[sp.offs.length - 1]! - sp.offs[0]!);
    await this.cache.read(spans.map((sp) => ({ file: bytesFile, from: sp.offs[0]!, to: sp.offs[sp.offs.length - 1]!, out: sp.text, outAt: 0 })));
    const spanOf = new Map<number, (typeof spans)[number]>();
    for (const sp of spans) for (let g = sp.p0 / FENCE; g * FENCE < sp.p1; g++) spanOf.set(g, sp);
    keys.forEach((key, i) => {
      const g = groupOf[i]!;
      if (g < 0) return;
      const sp = spanOf.get(g)!;
      const base = sp.offs[0]!;
      const at = (p: number) => utf8(sp.text.subarray(sp.offs[p - sp.p0]! - base, sp.offs[p - sp.p0 + 1]! - base));
      let lo = g * FENCE;
      let hi = Math.min(count, (g + 1) * FENCE);
      const end = hi;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (at(mid) < key) lo = mid + 1;
        else hi = mid;
      }
      if (lo < end && at(lo) === key) {
        pos[i] = lo;
        if (payload !== null) payload[i] = sp.vals[lo - sp.p0]!;
      }
    });
    for (const sp of spans) sp.text.fill(0);
    return { pos, payload };
  }

  // ---------- arêtes par id ----------

  /**
   * Arêtes de ces ids (null si absente du segment) : extrémités en ids denses, horodatage en ms, et
   * position de l'arête dans l'ordre des ids.
   */
  async docs(ids: readonly string[]): Promise<({ src: number; dst: number; at: number; pos: number } | null)[]> {
    const { pos } = await this.searchSorted(this.paged.docBytes, this.paged.docOffsets, this.docFence, this.meta.edges, ids);
    const hits: number[] = [];
    for (let i = 0; i < ids.length; i++) if (pos[i]! >= 0) hits.push(i);
    const csr = new Uint32Array(hits.length);
    await this.cache.read(hits.map((i, k) => ({ file: this.paged.docPos, from: pos[i]! * 4, to: pos[i]! * 4 + 4, out: bytesOf(csr), outAt: k * 4 })));
    const dst = new Uint32Array(hits.length);
    const sec = new Uint32Array(hits.length);
    const ms = new Uint16Array(hits.length);
    await this.cache.read(
      hits.flatMap((_, k) => {
        const p = csr[k]!;
        return [
          { file: this.paged.nbr, from: p * 4, to: p * 4 + 4, out: bytesOf(dst), outAt: k * 4 },
          { file: this.paged.sec, from: p * 4, to: p * 4 + 4, out: bytesOf(sec), outAt: k * 4 },
          { file: this.paged.ms, from: p * 2, to: p * 2 + 2, out: bytesOf(ms), outAt: k * 2 },
        ];
      }),
    );
    const out: ({ src: number; dst: number; at: number; pos: number } | null)[] = new Array(ids.length).fill(null);
    hits.forEach((i, k) => (out[i] = { src: this.ownerOf(csr[k]!), dst: dst[k]!, at: sec[k]! * 1000 + ms[k]!, pos: pos[i]! }));
    return out;
  }

  /** Nœud dont la plage du CSR contient l'entrée p : dernier u tel que offsets[u] <= p. */
  private ownerOf(p: number): number {
    let lo = 0;
    let hi = this.meta.n;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.offsets[mid]! <= p) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** Lecture des identifiants dans le dictionnaire (lectures regroupées par plages d'ids voisins). */
  private async namesRaw(ids: ArrayLike<number>): Promise<string[]> {
    if (ids.length === 0) return [];
    const sorted = Uint32Array.from(ids).sort();
    let m = 0;
    for (let k = 0; k < sorted.length; k++) if (k === 0 || sorted[k] !== sorted[m - 1]) sorted[m++] = sorted[k]!;
    const uniq = sorted.subarray(0, m);
    // Offsets : une lecture par plage d'ids voisins (écart d'au plus 256 ids, soit 1 Kio).
    const spans: { a: number; b: number; first: number; offs: Uint32Array }[] = [];
    for (let k = 0; k < m; k++) {
      const id = uniq[k]!;
      const last = spans[spans.length - 1];
      if (last !== undefined && id - last.b <= 256) last.b = id;
      else spans.push({ a: id, b: id, first: k, offs: new Uint32Array(0) });
    }
    for (const sp of spans) sp.offs = new Uint32Array(sp.b - sp.a + 2);
    await this.cache.read(spans.map((sp) => ({ file: this.paged.dictOffsets, from: sp.a * 4, to: (sp.b + 2) * 4, out: bytesOf(sp.offs), outAt: 0 })));
    const from = new Uint32Array(m);
    const to = new Uint32Array(m);
    spans.forEach((sp, s2) => {
      const end = s2 + 1 < spans.length ? spans[s2 + 1]!.first : m;
      for (let k = sp.first; k < end; k++) {
        from[k] = sp.offs[uniq[k]! - sp.a]!;
        to[k] = sp.offs[uniq[k]! - sp.a + 1]!;
      }
    });
    // Chaînes : une lecture par plage d'octets voisins (écart d'au plus 1 Kio).
    const runsB: { from: number; to: number; k0: number; k1: number; text: Uint8Array }[] = [];
    for (let k = 0; k < m; k++) {
      const last = runsB[runsB.length - 1];
      if (last !== undefined && from[k]! >= last.from && from[k]! - last.to <= 1024) {
        last.to = Math.max(last.to, to[k]!);
        last.k1 = k + 1;
      } else runsB.push({ from: from[k]!, to: to[k]!, k0: k, k1: k + 1, text: new Uint8Array(0) });
    }
    for (const r of runsB) r.text = new Uint8Array(r.to - r.from);
    await this.cache.read(runsB.map((r) => ({ file: this.paged.dictBytes, from: r.from, to: r.to, out: r.text, outAt: 0 })));
    const decoded: string[] = new Array(m);
    for (const r of runsB) {
      for (let k = r.k0; k < r.k1; k++) decoded[k] = utf8(r.text.subarray(from[k]! - r.from, to[k]! - r.from));
      r.text.fill(0);
    }
    const out: string[] = new Array(ids.length);
    for (let k = 0; k < ids.length; k++) {
      const id = ids[k]!;
      let lo = 0;
      let hi = m;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (uniq[mid]! < id) lo = mid + 1;
        else hi = mid;
      }
      out[k] = decoded[lo]!;
    }
    return out;
  }

  // ---------- CSR ----------

  /**
   * Copie les plages de voisins `[offsets[u], offsets[u+1])` des nœuds demandés : voisins, secondes
   * et millisecondes, mises bout à bout dans l'ordre des nœuds ; `starts[k]` est le début du k-ième.
   */
  async ranges(nodes: ArrayLike<number>): Promise<{ starts: Uint32Array; nbr: Uint32Array; sec: Uint32Array; ms: Uint16Array }> {
    const starts = new Uint32Array(nodes.length + 1);
    for (let k = 0; k < nodes.length; k++) {
      const u = nodes[k]!;
      starts[k + 1] = starts[k]! + this.offsets[u + 1]! - this.offsets[u]!;
    }
    const total = starts[nodes.length]!;
    const nbr = new Uint32Array(total);
    const sec = new Uint32Array(total);
    const ms = new Uint16Array(total);
    const reads = [];
    for (let k = 0; k < nodes.length; k++) {
      const a = this.offsets[nodes[k]!]!;
      const b = this.offsets[nodes[k]! + 1]!;
      if (a === b) continue;
      reads.push(
        { file: this.paged.nbr, from: a * 4, to: b * 4, out: bytesOf(nbr), outAt: starts[k]! * 4 },
        { file: this.paged.sec, from: a * 4, to: b * 4, out: bytesOf(sec), outAt: starts[k]! * 4 },
        { file: this.paged.ms, from: a * 2, to: b * 2, out: bytesOf(ms), outAt: starts[k]! * 2 },
      );
    }
    await this.cache.read(reads);
    return { starts, nbr, sec, ms };
  }
}

/** Plages [début, fin] de valeurs triées, en fusionnant les écarts d'au plus `gap`. */
function runs(sorted: readonly number[], gap: number): [number, number][] {
  const out: [number, number][] = [];
  for (const v of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && v - last[1] <= gap) last[1] = v;
    else out.push([v, v]);
  }
  return out;
}
