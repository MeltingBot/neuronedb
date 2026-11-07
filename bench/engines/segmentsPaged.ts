// Moteur « segments » en mode paginé (BIGDATA.md §6 et §9.5) : même format sur disque que
// segments.ts, mais rien de volumineux n'est déchiffré à l'ouverture. Les colonnes et les index
// passent par un cache borné de blocs en clair (paged.ts) ; chaque requête rend présents les blocs
// qu'elle va lire, par lots qui tiennent dans le budget, puis les relâche.
//
// Restent résidents en permanence (petits, ou nécessaires pour planifier les lectures) : l'en-tête,
// le dictionnaire des numéros et sa table, les offsets du CSR et de l'index (numéro, temps), les
// rectangles de l'index de Hilbert, les termes et offsets de l'index inversé, les dictionnaires
// des cellules et IMEI (à la première lecture par id). Leur taille est rapportée (`residentFixedBytes`).
//
// Les résultats doivent être identiques à ceux de segments.ts : mêmes parcours, même ordre de sortie.

import type { CallRecord } from '../../generator/types';
import { coversAll, lowerBound, type TemporalCsr } from '../../src/indexes/adjacency/csr';
import { postingsOf, type InvertedIndex } from '../../src/indexes/fulltext/inverted';
import { idAt, NONE, numberAt, numberColumnFromBytes, rowOfId, type IdColumn, type NumberColumn } from '../../src/storage/columns';
import { DecryptError } from '../../src/crypto/cipher';
import { chunked, PagedStore, type PagedFile, type PagedStats, type Want } from './paged';
import { benchDir, decoder, FileStore, FORMAT_VERSION, SegmentsEngine, type Meta, type SegmentsOptions } from './segments';
import { WrongKeyError, type Box, type EngineInfo, type Histogram, type Kind, type PositionRow, type Window } from './types';

/** Colonne paginée : le fichier et sa vue typée sur le tampon creux. */
interface PagedCol {
  file: PagedFile;
  col: NumberColumn;
  size: number;
}

interface PagedSegment {
  meta: Meta;
  names: string[];
  ids: Map<string, number>;
  g: TemporalCsr;
  csr: { nbr: PagedFile; sec: PagedFile; ms: PagedFile };
  pos: {
    ids: IdColumn;
    msisdn: PagedCol;
    sec: PagedCol;
    ms: PagedCol;
    lat: PagedCol;
    lon: PagedCol;
    source: PagedCol;
    order: PagedCol;
    bounds: Float64Array;
    blockSize: number;
    byOffsets: Uint32Array;
    byRows: PagedCol;
  };
  msg: { ids: IdColumn; from: PagedCol; sec: PagedCol; ms: PagedCol; fts: InvertedIndex; postings: PagedFile };
  residentFixedBytes: number;
}

const one = (c: PagedCol, row: number): Want => [c.file, row * c.size, (row + 1) * c.size];
const span = (c: PagedCol, from: number, to: number): Want => [c.file, from * c.size, to * c.size];
const at = (c: PagedCol, row: number) => numberAt(c.col, row);

/** Découpe [from, to) en tranches d'au plus un bloc de la colonne la plus large demandée. */
function slices(from: number, to: number, blockBytes: number, widest: number): [number, number][] {
  const step = Math.max(1, Math.floor(blockBytes / widest));
  const out: [number, number][] = [];
  for (let a = from; a < to; a += step) out.push([a, Math.min(to, a + step)]);
  return out;
}

export class PagedSegmentsEngine extends SegmentsEngine {
  private p: PagedSegment | null = null;
  private paged: PagedStore | null = null;
  private calls: Record<string, PagedCol> | null = null;
  private enums: { cells: string[]; imeis: string[] } | null = null;
  private openStats: Record<string, number> = {};
  private peakResident = 0;

  constructor(opts: SegmentsOptions & { cacheBytes: number }) {
    super(opts);
  }

  private need(): PagedSegment {
    if (this.p === null) throw new Error('Segment non ouvert');
    return this.p;
  }

  private store_(): PagedStore {
    if (this.paged === null) throw new Error('Segment non ouvert');
    return this.paged;
  }

  override async open(): Promise<void> {
    const t0 = performance.now();
    const dir = await benchDir(false);
    const files = new FileStore(dir, this.cipher);
    let meta: Meta;
    try {
      meta = JSON.parse(decoder.decode(await files.read('meta.json'))) as Meta;
    } catch (err) {
      if (err instanceof DecryptError) throw new WrongKeyError("Clé refusée : l'en-tête du segment ne s'authentifie pas");
      throw err;
    }
    if (meta.formatVersion !== FORMAT_VERSION) throw new Error(`Format de segment inconnu : ${meta.formatVersion}`);
    if (meta.ids.positions.kind !== 'implicit' || meta.ids.messages.kind !== 'implicit' || meta.ids.calls.kind !== 'implicit') {
      throw new Error('Mode paginé : identifiants en chaînes non pris en charge');
    }
    let fixed = 0;
    const raw = async (name: string) => {
      const b = await files.read(name);
      fixed += b.byteLength;
      return b;
    };
    const names = JSON.parse(decoder.decode(await raw('names.json'))) as string[];
    const store = new PagedStore(dir, this.cipher, this.opts.cacheBytes!);
    const col = async (name: string, codec: Parameters<typeof numberColumnFromBytes>[0]): Promise<PagedCol> => {
      const file = await store.open(name);
      const c = numberColumnFromBytes(codec, file.buffer);
      return { file, col: c, size: c.data.BYTES_PER_ELEMENT };
    };
    const csr = { nbr: await store.open('csr.nbr.u32'), sec: await store.open('csr.sec.u32'), ms: await store.open('csr.ms.u16') };
    const g: TemporalCsr = {
      n: meta.n,
      offsets: new Uint32Array(await raw('csr.offsets.u32')),
      nbr: new Uint32Array(csr.nbr.buffer),
      sec: new Uint32Array(csr.sec.buffer),
      ms: new Uint16Array(csr.ms.buffer),
      minKey: meta.minKey,
      maxKey: meta.maxKey,
    };
    if (g.offsets.length !== meta.n + 1 || g.nbr.length !== 2 * meta.counts.calls) throw new Error('Segment incohérent avec son en-tête');
    const pos: PagedSegment['pos'] = {
      ids: meta.ids.positions,
      msisdn: await col('positions.msisdn.u32', 'u32'),
      sec: await col('positions.sec.u32', 'u32'),
      ms: await col('positions.ms.u16', 'u16'),
      lat: await col('positions.lat', meta.codecs['positions.lat']!),
      lon: await col('positions.lon', meta.codecs['positions.lon']!),
      source: await col('positions.source', meta.codecs['positions.source']!),
      order: await col('positions.hilbert.order.u32', 'u32'),
      bounds: new Float64Array(await raw('positions.hilbert.bounds.f64')),
      blockSize: meta.blockSize,
      byOffsets: new Uint32Array(await raw('positions.bymsisdn.offsets.u32')),
      byRows: await col('positions.bymsisdn.rows.u32', 'u32'),
    };
    const terms = JSON.parse(decoder.decode(await raw('messages.fts.terms.json'))) as string[];
    const postings = await store.open('messages.fts.postings.u32');
    const msg: PagedSegment['msg'] = {
      ids: meta.ids.messages,
      from: await col('messages.from.u32', 'u32'),
      sec: await col('messages.sec.u32', 'u32'),
      ms: await col('messages.ms.u16', 'u16'),
      fts: { terms, offsets: new Uint32Array(await raw('messages.fts.offsets.u32')), postings: new Uint32Array(postings.buffer) },
      postings,
    };
    if (pos.msisdn.col.data.length !== meta.counts.positions || msg.from.col.data.length !== meta.counts.messages) throw new Error('Segment incohérent avec son en-tête');

    this.paged = store;
    this.p = { meta, names, ids: new Map(names.map((s, i) => [s, i])), g, csr, pos, msg, residentFixedBytes: fixed };
    this.calls = null;
    this.enums = null;
    this.stamp = new Int32Array(meta.n);
    this.rowStamp = new Int32Array(meta.counts.messages);
    this.notes['openMs'] = Math.round(performance.now() - t0);
    this.notes['loadedBytes'] = fixed;
  }

  override async close(): Promise<void> {
    this.paged?.close();
    this.paged = null;
    this.p = null;
    this.calls = null;
    this.enums = null;
    await super.close();
  }

  override async count(kind: Kind): Promise<number> {
    if (this.p !== null) return this.p.meta.counts[kind];
    return super.count(kind);
  }

  /** Compteurs du cache depuis le dernier appel (une requête, pour le banc). */
  takeStats(): PagedStats | null {
    const s = this.paged?.takeStats() ?? null;
    if (s !== null && s.peakResidentBytes > this.peakResident) this.peakResident = s.peakResidentBytes;
    return s;
  }

  // ---------- graphe ----------

  override async expand(frontier: string[], w: Window): Promise<[string, string][]> {
    const { ids, names, g, csr } = this.need();
    const store = this.store_();
    const all = coversAll(g, w);
    // Nœuds traités par id croissant (localité des blocs), résultats rendus dans l'ordre du front.
    const nodes = frontier.map((name) => ids.get(name));
    const order = nodes.flatMap((u, k) => (u === undefined ? [] : [k])).sort((a, b) => nodes[a]! - nodes[b]! || a - b);
    const perNode: [string, string][][] = new Array(frontier.length);
    await chunked(
      store,
      order,
      (k) => {
        const u = nodes[k]!;
        const a = g.offsets[u]!;
        const b = g.offsets[u + 1]!;
        return [
          [csr.nbr, a * 4, b * 4],
          [csr.sec, a * 4, b * 4],
          [csr.ms, a * 2, b * 2],
        ];
      },
      (k) => {
        const u = nodes[k]!;
        const name = frontier[k]!;
        const out: [string, string][] = [];
        if (++this.stampValue === 0x7fffffff) (this.stamp.fill(0), (this.stampValue = 1));
        const mark = this.stampValue;
        const end = g.offsets[u + 1]!;
        for (let i = all ? g.offsets[u]! : lowerBound(g, u, w[0]); i < end; i++) {
          if (!all && g.sec[i]! * 1000 + g.ms[i]! > w[1]) break;
          const v = g.nbr[i]!;
          if (this.stamp[v] === mark) continue;
          this.stamp[v] = mark;
          out.push([name, names[v]!]);
        }
        perNode[k] = out;
      },
    );
    const result: [string, string][] = [];
    for (const list of perNode) if (list !== undefined) for (const pair of list) result.push(pair);
    return result;
  }

  override async histogram(msisdn: string, periodStart: number): Promise<Histogram> {
    const { ids, g, csr } = this.need();
    const h: Histogram = { byHour: new Array<number>(24).fill(0), byDay: new Array<number>(365).fill(0) };
    const u = ids.get(msisdn);
    if (u === undefined) return h;
    const store = this.store_();
    await chunked(
      store,
      slices(g.offsets[u]!, g.offsets[u + 1]!, store.blockBytes, 4),
      ([a, b]) => [
        [csr.sec, a * 4, b * 4],
        [csr.ms, a * 2, b * 2],
      ],
      ([a, b]) => {
        for (let i = a; i < b; i++) {
          const ts = g.sec[i]! * 1000 + g.ms[i]!;
          h.byHour[Math.floor(ts / 3_600_000) % 24]! += 1;
          h.byDay[Math.trunc((ts - periodStart) / 86_400_000)]! += 1;
        }
      },
    );
    return h;
  }

  // ---------- lecture par id ----------

  override async getCall(id: string): Promise<CallRecord | undefined> {
    const { meta, names } = this.need();
    const store = this.store_();
    const row = rowOfId(meta.ids.calls as IdColumn, id); // implicite, vérifié à l'ouverture
    if (row < 0) return undefined;
    if (this.calls === null) {
      const col = async (name: string, codec: Parameters<typeof numberColumnFromBytes>[0]): Promise<PagedCol> => {
        const file = await store.open(name);
        const c = numberColumnFromBytes(codec, file.buffer);
        return { file, col: c, size: c.data.BYTES_PER_ELEMENT };
      };
      this.calls = {
        type: await col('calls.type', meta.codecs['calls.type']!),
        caller: await col('calls.caller.u32', 'u32'),
        callee: await col('calls.callee.u32', 'u32'),
        sec: await col('calls.sec.u32', 'u32'),
        ms: await col('calls.ms.u16', 'u16'),
        duration: await col('calls.duration', meta.codecs['calls.duration']!),
        cell: await col('calls.cell.u32', 'u32'),
        imei: await col('calls.imei.u32', 'u32'),
      };
    }
    if (this.enums === null) {
      const files = new FileStore(await benchDir(false), this.cipher);
      const cells = JSON.parse(decoder.decode(await files.read('cells.json'))) as string[];
      const imeis = JSON.parse(decoder.decode(await files.read('imeis.json'))) as string[];
      this.enums = { cells, imeis };
    }
    const c = this.calls;
    await store.ensure(Object.values(c).map((col) => one(col, row)));
    try {
      const imei = at(c.imei!, row);
      return {
        id,
        type: meta.enums.callType[at(c.type!, row)] as CallRecord['type'],
        caller: names[at(c.caller!, row)]!,
        callee: names[at(c.callee!, row)]!,
        ts: at(c.sec!, row) * 1000 + at(c.ms!, row),
        duration: at(c.duration!, row),
        cell: this.enums.cells[at(c.cell!, row)]!,
        imei: imei === NONE ? null : this.enums.imeis[imei]!,
      };
    } finally {
      store.release();
    }
  }

  // ---------- positions ----------

  /** Matérialise les lignes de positions demandées, par lots tenant dans le budget. */
  private async positionRows(rows: number[]): Promise<PositionRow[]> {
    const { meta, names, pos } = this.need();
    const out: PositionRow[] = [];
    await chunked(
      this.store_(),
      rows,
      (r) => [one(pos.msisdn, r), one(pos.sec, r), one(pos.ms, r), one(pos.lat, r), one(pos.lon, r), one(pos.source, r)],
      (r) => {
        out.push({
          id: idAt(pos.ids, r),
          msisdn: names[at(pos.msisdn, r)]!,
          ts: at(pos.sec, r) * 1000 + at(pos.ms, r),
          lat: at(pos.lat, r),
          lon: at(pos.lon, r),
          source: meta.enums.source[at(pos.source, r)] as PositionRow['source'],
        });
      },
    );
    return out;
  }

  override async positionsInBox(box: Box, window: Window | null, limit?: number): Promise<PositionRow[]> {
    const { pos } = this.need();
    const store = this.store_();
    const max = limit ?? Infinity;
    if (max <= 0) return [];
    const { bounds, blockSize } = pos;
    const n = pos.order.col.data.length;
    // 1. Blocs spatiaux candidats (rectangles résidents), puis leurs lignes (ordre de Hilbert, paginé).
    const candidates: number[] = [];
    for (let b = 0; b < bounds.length / 4; b++) {
      const o = b * 4;
      if (bounds[o + 1]! < box.minLat || bounds[o]! > box.maxLat || bounds[o + 3]! < box.minLon || bounds[o + 2]! > box.maxLon) continue;
      candidates.push(b);
    }
    const rowsOf: Uint32Array[] = new Array(candidates.length);
    const idx = candidates.map((_, i) => i);
    await chunked(
      store,
      idx,
      (i) => [span(pos.order, candidates[i]! * blockSize, Math.min(n, (candidates[i]! + 1) * blockSize))],
      (i) => {
        const b = candidates[i]!;
        rowsOf[i] = (pos.order.col.data as Uint32Array).slice(b * blockSize, Math.min(n, (b + 1) * blockSize));
      },
    );
    // 2. Filtre exact, bloc spatial par bloc spatial, dans l'ordre de segments.ts.
    const rows: number[] = [];
    await chunked(
      store,
      idx,
      (i) => {
        const w: Want[] = [];
        for (const r of rowsOf[i]!) {
          w.push(one(pos.lat, r), one(pos.lon, r));
          if (window !== null) w.push(one(pos.sec, r), one(pos.ms, r));
        }
        return w;
      },
      (i) => {
        for (const r of rowsOf[i]!) {
          const y = at(pos.lat, r);
          const x = at(pos.lon, r);
          if (!(y >= box.minLat && y <= box.maxLat && x >= box.minLon && x <= box.maxLon)) continue;
          if (window !== null) {
            const t = at(pos.sec, r) * 1000 + at(pos.ms, r);
            if (t < window[0] || t > window[1]) continue;
          }
          rows.push(r);
          if (rows.length >= max) return true;
        }
        return false;
      },
    );
    return this.positionRows(rows);
  }

  override async positionsOf(msisdn: string, window: Window): Promise<PositionRow[]> {
    const { ids, pos } = this.need();
    const e = ids.get(msisdn);
    if (e === undefined) return [];
    const store = this.store_();
    const o0 = pos.byOffsets[e]!;
    const o1 = pos.byOffsets[e + 1]!;
    // Lignes du numéro (triées par temps), puis leurs horodatages : copies locales, le temps de la requête.
    const list: number[] = [];
    await chunked(store, slices(o0, o1, store.blockBytes, 4), ([a, b]) => [span(pos.byRows, a, b)], ([a, b]) => {
      for (let k = a; k < b; k++) list.push(at(pos.byRows, k));
    });
    const keys: number[] = new Array(list.length);
    const idx = list.map((_, i) => i);
    await chunked(store, idx, (i) => [one(pos.sec, list[i]!), one(pos.ms, list[i]!)], (i) => {
      keys[i] = at(pos.sec, list[i]!) * 1000 + at(pos.ms, list[i]!);
    });
    // Même recherche que rowsInWindow.
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (keys[mid]! < window[0]) lo = mid + 1;
      else hi = mid;
    }
    let stop = lo;
    while (stop < list.length && keys[stop]! <= window[1]) stop++;
    return this.positionRows(list.slice(lo, stop));
  }

  // ---------- texte ----------

  override async messagesMatching(terms: string[], senders: string[], window: Window): Promise<string[]> {
    const { ids, msg } = this.need();
    const store = this.store_();
    if (++this.stampValue === 0x7fffffff) (this.stamp.fill(0), (this.stampValue = 1));
    const from = this.stampValue;
    for (const s of senders) {
      const id = ids.get(s);
      if (id !== undefined) this.stamp[id] = from;
    }
    if (++this.rowStampValue === 0x7fffffff) (this.rowStamp.fill(0), (this.rowStampValue = 1));
    const seen = this.rowStampValue;
    const out: string[] = [];
    for (const term of terms) {
      // postingsOf ne lit que les termes et les offsets (résidents) : la vue rendue donne la plage.
      const view = postingsOf(msg.fts, term);
      const first = view.byteOffset / 4;
      const list: number[] = [];
      await chunked(store, slices(first, first + view.length, store.blockBytes, 4), ([a, b]) => [[msg.postings, a * 4, b * 4]], ([a, b]) => {
        for (let k = a; k < b; k++) list.push(msg.fts.postings[k]!);
      });
      await chunked(store, list, (r) => [one(msg.from, r), one(msg.sec, r), one(msg.ms, r)], (r) => {
        if (this.rowStamp[r] === seen || this.stamp[at(msg.from, r)] !== from) return;
        const t = at(msg.sec, r) * 1000 + at(msg.ms, r);
        if (t < window[0] || t > window[1]) return;
        this.rowStamp[r] = seen;
        out.push(idAt(msg.ids, r));
      });
    }
    return out;
  }

  override info(): EngineInfo {
    const base = super.info();
    const p = this.p;
    const store = this.paged;
    return {
      ...base,
      notes: {
        ...base.notes,
        model: `segment unique immuable, en colonnes, ${this.cipher === null ? 'en clair' : 'chiffré'}, paginé (cache borné de blocs en clair), TypeScript`,
        cacheBudgetBytes: this.opts.cacheBytes,
        blockBytes: store?.blockBytes ?? null,
        residentFixedBytes: p?.residentFixedBytes ?? null,
        residentFixed: "en-tête, dictionnaire des numéros et sa table, offsets du CSR et de l'index (numéro, temps), rectangles de Hilbert, termes et offsets de l'index inversé ; dictionnaires des cellules et IMEI après la première lecture par id",
        peakResidentBytesSeen: Math.max(this.peakResident, store?.stats.peakResidentBytes ?? 0),
        plaintextInMemory: 'résident fixe ci-dessus + blocs du cache (budget dépassé seulement par les blocs épinglés d’une étape)',
        nodes: p?.meta.n ?? null,
        csrEntries: p?.g.nbr.length ?? null,
        traversal: 'algorithme commun seulement (pas de noyau en mode paginé)',
        ...this.openStats,
      },
    };
  }
}
