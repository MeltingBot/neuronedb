// Segment d'arêtes immuable (DESIGN §5) : dictionnaire des identifiants de nœuds et CSR temporel
// symétrique. Écrit une fois au chargement en masse, puis lu à travers le cache borné.
//
// Fichiers (noms opaques, chacun scellé sous sa propre sous-clé, l'id du fichier étant son nom) :
// - `dictBytes` / `dictOffsets` : chaînes des nœuds par id dense (ordre de première apparition) ;
// - `sortedBytes` / `sortedOffsets` / `sortedIds` : les mêmes chaînes dans l'ordre trié, et leur id ;
// - `fence` : une chaîne triée sur FENCE (résidente) pour guider la recherche ;
// - `offsets` (n + 1 entiers, résident), `nbr`, `sec`, `ms` : le CSR temporel.

import { buildSymmetricCsr, type EdgeBuffer } from '../indexes/adjacency/csr';
import { sealFile } from '../crypto/blocks';
import type { KeyRing } from '../crypto/keys';
import { NeuroneDBError } from '../errors';
import type { BlockCache, PagedFile } from './cache';
import { writeAll, type Dir, type SyncFile } from './fs';

/** Taille d'un groupe de l'index trié : une chaîne sur FENCE reste en mémoire. */
export const FENCE = 64;

/** Entrées au plus du cache d'identifiants (nom ↔ id dense), par segment, par défaut : du clair borné en mémoire. */
export const NAME_CACHE_ENTRIES = 1 << 16;

export const FILE_ROLES = ['dictBytes', 'dictOffsets', 'sortedBytes', 'sortedOffsets', 'sortedIds', 'fence', 'offsets', 'nbr', 'sec', 'ms'] as const;
export type FileRole = (typeof FILE_ROLES)[number];

/** Description d'un segment, rangée dans le manifeste. */
export interface SegmentMeta {
  kind: 'edges';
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

function stringBlock(values: string[]): { bytes: Uint8Array; offsets: Uint32Array } {
  const parts = values.map((s) => encoder.encode(s));
  const offsets = new Uint32Array(values.length + 1);
  for (let i = 0; i < parts.length; i++) offsets[i + 1] = offsets[i]! + parts[i]!.length;
  const bytes = new Uint8Array(offsets[values.length]!);
  for (let i = 0; i < parts.length; i++) bytes.set(parts[i]!, offsets[i]!);
  return { bytes, offsets };
}

/**
 * Construit et écrit un segment. Les fichiers sont écrits et forcés sur le disque ; le segment n'est
 * visible qu'une fois le manifeste publié par l'appelant.
 */
export async function writeEdgeSegment(dir: Dir, ring: KeyRing | null, blockBytes: number, names: string[], edges: EdgeBuffer): Promise<SegmentMeta> {
  const n = names.length;
  const g = buildSymmetricCsr(n, edges);
  const dict = stringBlock(names);
  const order = Uint32Array.from({ length: n }, (_, i) => i).sort((a, b) => (names[a]! < names[b]! ? -1 : names[a]! > names[b]! ? 1 : 0));
  const sortedNames = Array.from(order, (i) => names[i]!);
  const sorted = stringBlock(sortedNames);
  const fence = encoder.encode(JSON.stringify(sortedNames.filter((_, k) => k % FENCE === 0)));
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
  return { kind: 'edges', n, edges: edges.length, minKey: g.minKey, maxKey: g.maxKey, files };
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
    private readonly nameCap: number,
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
      await cache.read([
        { file: paged.offsets, from: 0, to: paged.offsets.bytes, out: bytesOf(offsets), outAt: 0 },
        { file: paged.fence, from: 0, to: paged.fence.bytes, out: fenceBytes, outAt: 0 },
      ]);
      if (paged.offsets.bytes !== (meta.n + 1) * 4 || offsets[meta.n] !== 2 * meta.edges || paged.nbr.bytes !== 8 * meta.edges) {
        throw new NeuroneDBError('CORRUPT', 'Segment incohérent avec le manifeste');
      }
      const fence = JSON.parse(decoder.decode(fenceBytes)) as string[];
      fenceBytes.fill(0);
      return new EdgeSegment(meta, cache, paged, handles, offsets, fence, nameCap);
    } catch (err) {
      for (const h of handles) h.close();
      throw err;
    }
  }

  /** Octets résidents en permanence (hors cache). */
  get residentBytes(): number {
    return this.offsets.byteLength + this.fence.reduce((n, s) => n + s.length * 2, 0);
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
      if (id === undefined) missing.push(i);
      else out[i] = id;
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
    const out = new Int32Array(names.length).fill(-1);
    const n = this.meta.n;
    if (n === 0) return out;
    // Groupe de l'index trié pour chaque nom : dernière borne <= nom.
    const groupOf = new Int32Array(names.length).fill(-1);
    names.forEach((name, i) => {
      let lo = 0;
      let hi = this.fence.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.fence[mid]! <= name) lo = mid + 1;
        else hi = mid;
      }
      groupOf[i] = lo - 1; // -1 : plus petit que tout
    });
    const gs = [...new Set(groupOf)].filter((g) => g >= 0).sort((a, b) => a - b);
    if (gs.length === 0) return out;
    // Groupes voisins lus d'un seul tenant : offsets et ids, puis chaînes.
    const spans = runs(gs, 4).map(([g0, g1]) => {
      const p0 = g0 * FENCE;
      const p1 = Math.min(n, (g1 + 1) * FENCE);
      return { p0, p1, offs: new Uint32Array(p1 - p0 + 1), ids: new Uint32Array(p1 - p0), text: new Uint8Array(0) };
    });
    await this.cache.read(
      spans.flatMap((sp) => [
        { file: this.paged.sortedOffsets, from: sp.p0 * 4, to: (sp.p1 + 1) * 4, out: bytesOf(sp.offs), outAt: 0 },
        { file: this.paged.sortedIds, from: sp.p0 * 4, to: sp.p1 * 4, out: bytesOf(sp.ids), outAt: 0 },
      ]),
    );
    for (const sp of spans) sp.text = new Uint8Array(sp.offs[sp.offs.length - 1]! - sp.offs[0]!);
    await this.cache.read(spans.map((sp) => ({ file: this.paged.sortedBytes, from: sp.offs[0]!, to: sp.offs[sp.offs.length - 1]!, out: sp.text, outAt: 0 })));
    const spanOf = new Map<number, (typeof spans)[number]>();
    for (const sp of spans) for (let g = sp.p0 / FENCE; g * FENCE < sp.p1; g++) spanOf.set(g, sp);
    // Recherche dichotomique dans le groupe : seules les chaînes sondées sont décodées.
    names.forEach((name, i) => {
      const g = groupOf[i]!;
      if (g < 0) return;
      const sp = spanOf.get(g)!;
      const base = sp.offs[0]!;
      const at = (p: number) => utf8(sp.text.subarray(sp.offs[p - sp.p0]! - base, sp.offs[p - sp.p0 + 1]! - base));
      let lo = g * FENCE;
      let hi = Math.min(n, (g + 1) * FENCE);
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (at(mid) < name) lo = mid + 1;
        else hi = mid;
      }
      if (lo < Math.min(n, (g + 1) * FENCE) && at(lo) === name) out[i] = sp.ids[lo - sp.p0]!;
    });
    for (const sp of spans) sp.text.fill(0);
    return out;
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
