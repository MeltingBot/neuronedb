/// <reference lib="webworker" />
// Déroulé d'un banc dans le Worker : import en flux, requêtes Q1 à Q8, puis opérations courantes.

import { DAY_MS, DAYS, PERIOD_START } from '../generator/presets';
import { createRng, pick } from '../generator/rng';
import type { CallRecord, GroundTruth, IdentifierRecord, Manifest } from '../generator/types';
import { DexieEngine } from './engines/dexie';
import { SqliteEngine, TUNED_CACHE_KIB } from './engines/sqlite';
import type { Engine, Kind } from './engines/types';
import { fetchJson, ndjsonBatches } from './ndjson';
import { buildParams, runQueries, type Measure } from './queries';

export interface BenchRequest {
  engine: Engine['name'];
  size: string;
  runs: number;
  budgetMs: number;
  /** Rejoue requêtes et opérations sur la base déjà importée, sans la recréer. */
  reuse: boolean;
}

export interface OpMeasure {
  op: string;
  ms: number[];
  p50: number | null;
  notes?: string;
}

export type WorkerMessage =
  | { type: 'log'; text: string }
  | { type: 'done'; result: BenchResult }
  | { type: 'error'; message: string; stack?: string };

export interface BenchResult {
  engine: ReturnType<Engine['info']>;
  dataset: { size: string; seed: string; counts: Manifest['counts'] };
  runsPerQuery: number;
  /** Vrai si la base existante a été réutilisée : import, stockage et OPFS ne sont alors pas mesurés. */
  reused: boolean;
  initMs: number;
  import: { kind: Kind; rows: number; ms: number; rowsPerSecond: number }[];
  afterImportMs: number;
  storageBytes: number | null;
  /** Fichiers présents dans OPFS après l'import, avec leur taille en octets. */
  opfs: { path: string; bytes: number }[];
  queries: Measure[];
  ops: OpMeasure[];
  env: { userAgent: string; hardwareConcurrency: number; deviceMemory: number | null };
}

const BATCH = 10_000;
const OPS_REPS = 3;
const OPS_DOCS = 20_000;
const opsId = (rep: number, i: number) => `x${rep}-${String(i).padStart(6, '0')}`;
const allOpsIds = () => Array.from({ length: OPS_REPS * OPS_DOCS }, (_, k) => opsId(Math.floor(k / OPS_DOCS), k % OPS_DOCS));
const scope = self as unknown as DedicatedWorkerGlobalScope;
const post = (m: WorkerMessage) => scope.postMessage(m);
const log = (text: string) => post({ type: 'log', text });

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)]!;
}

async function timed(fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

async function run(req: BenchRequest): Promise<BenchResult> {
  const base = `/data/${req.size}`;
  const manifest = await fetchJson<Manifest>(`${base}/manifest.json`);
  const gt = await fetchJson<GroundTruth>(`${base}/${manifest.groundTruth}`);
  const identifiers: IdentifierRecord[] = [];
  for (const f of manifest.files.identifiers) for await (const b of ndjsonBatches<IdentifierRecord>(`${base}/${f}`, BATCH)) identifiers.push(...b);

  const engine: Engine =
    req.engine === 'dexie'
      ? new DexieEngine()
      : new SqliteEngine({
          cacheKiB: req.engine === 'sqlite' ? null : TUNED_CACHE_KIB,
          bulk: req.engine === 'sqlite-bulk',
        });
  const initMs = await timed(() => engine.init());
  if (req.reuse) {
    await engine.open();
    // Les documents d'un ancien passage des opérations courantes ne doivent pas fausser les requêtes.
    await engine.deleteCalls(allOpsIds());
    for (const kind of ['calls', 'positions', 'messages'] as const) {
      const stored = await engine.count(kind);
      if (stored !== manifest.counts[kind]) throw new Error(`Base réutilisée : ${kind} contient ${stored} lignes, ${manifest.counts[kind]} attendues`);
    }
    log(`${req.engine} : base ${req.size} existante réutilisée`);
  } else {
    await engine.recreate();
    log(`${req.engine} prêt en ${initMs.toFixed(0)} ms, import de ${req.size}`);
  }

  const imports: BenchResult['import'] = [];
  for (const kind of req.reuse ? [] : (['calls', 'positions', 'messages'] as const)) {
    let rows = 0;
    const t0 = performance.now();
    for (const f of manifest.files[kind]) {
      for await (const batch of ndjsonBatches<never>(`${base}/${f}`, BATCH)) {
        await engine.insert(kind, batch);
        rows += batch.length;
        if (rows % 500_000 < BATCH) log(`  ${kind} : ${rows} lignes`);
      }
    }
    const ms = performance.now() - t0;
    imports.push({ kind, rows, ms, rowsPerSecond: Math.round(rows / (ms / 1000)) });
    log(`  ${kind} : ${rows} lignes en ${(ms / 1000).toFixed(1)} s`);
    const stored = await engine.count(kind);
    if (stored !== manifest.counts[kind]) throw new Error(`${kind} : ${stored} lignes stockées, ${manifest.counts[kind]} attendues`);
  }
  const afterImportMs = req.reuse ? 0 : await timed(() => engine.afterImport());
  if (!req.reuse) log(`  index et statistiques après import : ${(afterImportMs / 1000).toFixed(1)} s`);
  const storageBytes = req.reuse ? null : ((await navigator.storage.estimate()).usage ?? null);
  const opfs = req.reuse ? [] : await opfsInventory();

  const params = buildParams(gt, identifiers);
  const queries = await runQueries(engine, params, req.runs, req.budgetMs, log);
  const ops = await runOps(engine, params.persons);
  const info = engine.info();
  await engine.close();

  const nav = navigator as Navigator & { deviceMemory?: number };
  return {
    engine: info,
    dataset: { size: manifest.size, seed: manifest.seed, counts: manifest.counts },
    runsPerQuery: req.runs,
    reused: req.reuse,
    initMs,
    import: imports,
    afterImportMs,
    storageBytes,
    opfs,
    queries,
    ops,
    env: { userAgent: nav.userAgent, hardwareConcurrency: nav.hardwareConcurrency, deviceMemory: nav.deviceMemory ?? null },
  };
}

async function opfsInventory(): Promise<{ path: string; bytes: number }[]> {
  const out: { path: string; bytes: number }[] = [];
  const walk = async (dir: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
    for await (const [name, handle] of (dir as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
      const path = `${prefix}/${name}`;
      if (handle.kind === 'directory') await walk(handle as FileSystemDirectoryHandle, path);
      else out.push({ path, bytes: (await (handle as FileSystemFileHandle).getFile()).size });
    }
  };
  await walk(await navigator.storage.getDirectory(), '');
  return out;
}

/** Opérations courantes (DESIGN §7, P0) : écriture de 20 000 documents en un lot, ouverture, 500 mises à jour, 500 suppressions. */
async function runOps(engine: Engine, persons: string[]): Promise<OpMeasure[]> {
  const rng = createRng('bench-ops');
  const write: number[] = [];
  const update: number[] = [];
  const del: number[] = [];
  const open: number[] = [];
  for (let rep = 0; rep < OPS_REPS; rep++) {
    const docs: CallRecord[] = Array.from({ length: OPS_DOCS }, (_, i) => ({
      id: opsId(rep, i),
      type: 'voice',
      caller: pick(rng, persons),
      callee: pick(rng, persons),
      ts: PERIOD_START + Math.floor(rng() * DAYS * DAY_MS),
      duration: 1 + Math.floor(rng() * 600),
      cell: '001-01-100-10000',
      imei: null,
    }));
    write.push(await timed(() => engine.insert('calls', docs)));
    const ids = docs.map((d) => d.id);
    update.push(await timed(() => engine.updateCalls(ids.slice(0, 500))));
    del.push(await timed(() => engine.deleteCalls(ids.slice(500, 1000))));
    await engine.close();
    open.push(
      await timed(async () => {
        await engine.open();
        const doc = await engine.getCall(ids[0]!);
        if (doc?.duration !== docs[0]!.duration + 1) throw new Error('Relecture après réouverture incorrecte');
      }),
    );
  }
  // La base retrouve son contenu d'origine, pour pouvoir être réutilisée.
  await engine.deleteCalls(allOpsIds());
  return [
    { op: 'écriture 20 000 documents (1 lot)', ms: write, p50: median(write) },
    { op: 'ouverture + première lecture par id', ms: open, p50: median(open), notes: 'module déjà chargé ; voir initMs' },
    { op: 'mise à jour 500 par id', ms: update, p50: median(update) },
    { op: 'suppression 500 par id', ms: del, p50: median(del) },
  ];
}

scope.onmessage = (ev: MessageEvent<BenchRequest>) => {
  run(ev.data).then(
    (result) => post({ type: 'done', result }),
    (err: unknown) =>
      post({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      }),
  );
};
