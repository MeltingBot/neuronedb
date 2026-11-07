// Cache borné de blocs déchiffrés (BIGDATA.md §6, banc 1 quatrième étape, §9.5).
//
// Chaque fichier paginé a un tampon en clair à sa taille pleine, mais seuls les blocs demandés y
// sont présents : les autres sont à zéro. Un bloc évincé est remis à zéro. Ce qui est borné, c'est
// donc le **clair résident** (somme des blocs présents), pas la mémoire allouée : les pages déjà
// écrites restent engagées par le système, mais ne contiennent plus que des zéros.
//
// Usage : `ensure(demandes)` rend présents les blocs voulus (déchiffrés en lot), les épingle jusqu'à
// `release()`, puis évince les plus anciens au-delà du budget. Le code de requête lit ensuite les
// tableaux typés directement, sans accesseur.

import { blockAad, blockRange, DEFAULT_BLOCK_BYTES, sealedLayout, type SealedLayout } from '../../src/crypto/blocks';
import type { BlockCipher } from '../../src/crypto/cipher';

export interface PagedFile {
  readonly name: string;
  /** Tampon en clair, à taille pleine ; seuls les blocs présents y sont non nuls. */
  readonly buffer: ArrayBuffer;
  readonly bytes: Uint8Array;
  readonly blockBytes: number;
  readonly blocks: number;
}

interface FileState extends PagedFile {
  handle: FileSystemSyncAccessHandle;
  layout: SealedLayout | null;
  /** Époque d'épinglage de chaque bloc présent ; -1 si absent. */
  pin: Int32Array;
}

/** Une plage d'octets (dans le clair) d'un fichier, à rendre présente. */
export type Want = readonly [file: PagedFile, from: number, to: number];

export interface PagedStats {
  /** Blocs lus sur disque (et déchiffrés avec un chiffre). */
  blocksRead: number;
  bytesRead: number;
  /** Temps passé dans le déchiffrement (lot entier, attente comprise), en ms. */
  decryptMs: number;
  /** Temps des lectures OPFS, en ms. */
  readMs: number;
  /** Blocs demandés déjà présents. */
  hits: number;
  evictions: number;
  /** Clair résident maximal, en octets (épinglé compris). */
  peakResidentBytes: number;
  /** Plus grand nombre de blocs épinglés en même temps (une demande qui dépasse le budget le montre). */
  peakPinnedBlocks: number;
}

const zeroStats = (resident: number): PagedStats => ({
  blocksRead: 0,
  bytesRead: 0,
  decryptMs: 0,
  readMs: 0,
  hits: 0,
  evictions: 0,
  peakResidentBytes: resident,
  peakPinnedBlocks: 0,
});

export class PagedStore {
  private files = new Map<string, FileState>();
  /** Blocs présents, du plus ancien au plus récent (ordre d'insertion d'une Map). */
  private lru = new Map<string, { f: FileState; b: number }>();
  private epoch = 1;
  private pinned = 0;
  residentBytes = 0;
  stats: PagedStats = zeroStats(0);

  constructor(
    private readonly dir: FileSystemDirectoryHandle,
    private readonly cipher: BlockCipher | null,
    readonly budgetBytes: number,
    readonly blockBytes = DEFAULT_BLOCK_BYTES,
  ) {}

  /** Ouvre un fichier paginé : rien n'est lu, seul son tampon (à zéro) est alloué. */
  async open(name: string): Promise<PagedFile> {
    const existing = this.files.get(name);
    if (existing !== undefined) return existing;
    const handle = await (await this.dir.getFileHandle(name)).createSyncAccessHandle();
    const size = handle.getSize();
    const layout = this.cipher === null ? null : sealedLayout(this.cipher, this.blockBytes, size);
    const plainBytes = layout === null ? size : layout.plainBytes;
    const buffer = new ArrayBuffer(plainBytes);
    const blocks = Math.max(1, Math.ceil(plainBytes / this.blockBytes));
    const f: FileState = { name, buffer, bytes: new Uint8Array(buffer), blockBytes: this.blockBytes, blocks, handle, layout, pin: new Int32Array(blocks).fill(-1) };
    this.files.set(name, f);
    return f;
  }

  /** Blocs (index) couverts par une plage d'octets. */
  blocksOf(f: PagedFile, from: number, to: number): [number, number] {
    if (to <= from) return [0, -1];
    return [Math.floor(from / f.blockBytes), Math.floor((to - 1) / f.blockBytes)];
  }

  /** Rend présentes les plages demandées et les épingle jusqu'au prochain `release()`. */
  async ensure(wants: Iterable<Want>): Promise<void> {
    const missing: { f: FileState; b: number }[] = [];
    for (const [pf, from, to] of wants) {
      const f = pf as FileState;
      const [b0, b1] = this.blocksOf(f, from, to);
      for (let b = b0; b <= b1; b++) {
        const key = `${f.name}#${b}`;
        if (f.pin[b]! >= 0) {
          if (f.pin[b] !== this.epoch) {
            f.pin[b] = this.epoch;
            this.pinned++;
          }
          this.stats.hits++;
          this.lru.delete(key);
          this.lru.set(key, { f, b });
          continue;
        }
        f.pin[b] = this.epoch;
        this.pinned++;
        missing.push({ f, b });
        this.lru.set(key, { f, b });
      }
    }
    if (missing.length > 0) await this.load(missing);
    if (this.pinned > this.stats.peakPinnedBlocks) this.stats.peakPinnedBlocks = this.pinned;
    if (this.residentBytes > this.stats.peakResidentBytes) this.stats.peakResidentBytes = this.residentBytes;
  }

  /** Lit puis déchiffre les blocs manquants ; le déchiffrement est lancé en lot (WebCrypto peut paralléliser). */
  private async load(missing: { f: FileState; b: number }[]): Promise<void> {
    let t0 = performance.now();
    const jobs: { f: FileState; b: number; sealed: Uint8Array | null; out: Uint8Array }[] = [];
    for (const { f, b } of missing) {
      const at = b * f.blockBytes;
      const plainLen = Math.min(f.blockBytes, f.bytes.length - at);
      const out = f.bytes.subarray(at, at + plainLen);
      if (f.layout === null) {
        if (f.handle.read(out, { at }) !== plainLen) throw new Error(`${f.name} : bloc ${b} illisible`);
        jobs.push({ f, b, sealed: null, out });
      } else {
        const r = blockRange(f.layout, b);
        const sealed = new Uint8Array(r.sealedLen);
        if (f.handle.read(sealed, { at: r.at }) !== r.sealedLen) throw new Error(`${f.name} : bloc ${b} illisible`);
        jobs.push({ f, b, sealed, out });
      }
      this.residentBytes += plainLen;
      this.stats.bytesRead += plainLen;
    }
    this.stats.readMs += performance.now() - t0;
    this.stats.blocksRead += missing.length;
    if (this.cipher !== null) {
      t0 = performance.now();
      const c = this.cipher;
      await Promise.all(jobs.map((j) => c.open(j.sealed!, blockAad(j.f.name, j.b, j.f.layout!.count), j.out)));
      this.stats.decryptMs += performance.now() - t0;
    }
  }

  /** Fin d'une étape : désépingle tout, puis évince les blocs les plus anciens au-delà du budget. */
  release(): void {
    this.epoch++;
    this.pinned = 0;
    for (const [key, { f, b }] of this.lru) {
      if (this.residentBytes <= this.budgetBytes) break;
      this.lru.delete(key);
      const at = b * f.blockBytes;
      const len = Math.min(f.blockBytes, f.bytes.length - at);
      f.bytes.fill(0, at, at + len);
      f.pin[b] = -1;
      this.residentBytes -= len;
      this.stats.evictions++;
    }
  }

  /** Rend les compteurs depuis le dernier appel, et les remet à zéro. */
  takeStats(): PagedStats {
    const s = this.stats;
    this.stats = zeroStats(this.residentBytes);
    return s;
  }

  close(): void {
    for (const f of this.files.values()) {
      f.handle.close();
      f.bytes.fill(0);
    }
    this.files.clear();
    this.lru.clear();
    this.residentBytes = 0;
  }
}

/**
 * Découpe une suite d'éléments en lots dont les blocs distincts tiennent dans `maxBlocks`, puis,
 * pour chaque lot : ensure, traitement, release. Un élément seul qui dépasse le budget forme son
 * propre lot (le pic épinglé le montrera).
 */
export async function chunked<T>(
  store: PagedStore,
  items: readonly T[],
  wantsOf: (item: T) => Want[],
  process: (item: T) => boolean | void,
): Promise<boolean> {
  const maxBlocks = Math.max(1, Math.floor(store.budgetBytes / store.blockBytes));
  let i = 0;
  while (i < items.length) {
    const seen = new Set<string>();
    const wants: Want[] = [];
    const start = i;
    while (i < items.length) {
      const w = wantsOf(items[i]!);
      const fresh: string[] = [];
      for (const [f, from, to] of w) {
        const [b0, b1] = store.blocksOf(f, from, to);
        for (let b = b0; b <= b1; b++) {
          const key = `${f.name}#${b}`;
          if (!seen.has(key)) fresh.push(key);
        }
      }
      if (i > start && seen.size + new Set(fresh).size > maxBlocks) break;
      for (const k of fresh) seen.add(k);
      wants.push(...w);
      i++;
    }
    await store.ensure(wants);
    try {
      for (let k = start; k < i; k++) if (process(items[k]!) === true) return true;
    } finally {
      store.release();
    }
  }
  return false;
}
