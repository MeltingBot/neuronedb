// Banc 2 (BIGDATA.md §9) : A/B entre TypeScript (bench/engines/traverse.ts) et Rust/WASM
// (rust/neuronedb-graph) sur le même CSR temporel et les mêmes cas Q1 à Q3 que la suite « graph ».
// On ne mesure que le noyau, sur ids entiers : la traduction des identifiants est hors chronométrage.
// Chaque cas est répété k fois (k calibré pour ~5 ms), en 3 tours alternés TS/Rust ; on garde la médiane des tours.

import { createRng } from '../generator/rng';
import type { CallRecord, GroundTruth, Manifest } from '../generator/types';
import { csrBytes, type Window } from './engines/csr';
import { CsrGraph } from './engines/csrGraph';
import { GRAPH_WASM, RustGraph } from './engines/rustGraph';
import { commonNeighbors, neighborhood, shortestPath } from './engines/traverse';
import { fetchJson, ndjsonBatches } from './ndjson';
import { ALL_TIME, buildParams, drawGraphCases } from './queries';

export interface Banc2Request {
  size: string;
  runs: number;
}

export interface Banc2Query {
  query: string;
  label: string;
  cases: number;
  /** Répétitions par tour, par cas (calibrées sur TS). */
  reps: number[];
  /** Temps par appel (ms), un par cas : médiane des 3 tours. */
  tsMs: number[];
  rustMs: number[];
  tsP50: number;
  tsP95: number;
  rustP50: number;
  rustP95: number;
  /** Médiane, sur les cas, du rapport temps TS / temps Rust (> 1 : Rust plus rapide). */
  ratioP50: number;
  /** Rapport des sommes (poids aux cas lents). */
  ratioTotal: number;
  /** Taille des résultats (nœuds, ou longueur du chemin, -1 si aucun). */
  counts: number[];
  /** Cas où TS et Rust ne rendent pas exactement le même résultat. */
  mismatches: number[];
}

export interface Banc2Result {
  dataset: { size: string; seed: string; calls: number };
  csr: { nodes: number; entries: number; bytes: number; buildMs: number };
  wasm: { bytes: number; loadAndCopyMs: number; memoryBytes: number };
  crossOriginIsolated: boolean;
  queries: Banc2Query[];
  env: { userAgent: string; hardwareConcurrency: number };
}

export type Banc2Message = { type: 'log'; text: string } | { type: 'done'; result: Banc2Result } | { type: 'error'; message: string; stack?: string };

const scope = self as unknown as DedicatedWorkerGlobalScope;
const post = (m: Banc2Message) => scope.postMessage(m);
const log = (text: string) => post({ type: 'log', text });

type Out = Uint32Array | number[] | null;
interface Op {
  query: string;
  label: string;
  cases: { ts: () => Out; rust: () => Out }[];
}

const TARGET_MS = 5;
const ROUNDS = 3;

function same(a: Out, b: Out): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function perCall(fn: () => Out, reps: number): number {
  const t0 = performance.now();
  for (let r = 0; r < reps; r++) fn();
  return (performance.now() - t0) / reps;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)]!;
};
const p95 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(0.95 * s.length) - 1)]!;
};

function measureOp(op: Op): Banc2Query {
  const q: Banc2Query = { query: op.query, label: op.label, cases: op.cases.length, reps: [], tsMs: [], rustMs: [], tsP50: 0, tsP95: 0, rustP50: 0, rustP95: 0, ratioP50: 0, ratioTotal: 0, counts: [], mismatches: [] };
  // Chauffe des deux noyaux (compilation JIT et WASM optimisée), non chronométrée.
  op.cases[0]!.ts();
  op.cases[0]!.rust();
  op.cases.forEach((c, i) => {
    const a = c.ts();
    const b = c.rust();
    if (!same(a, b)) q.mismatches.push(i);
    q.counts.push(a === null ? -1 : Array.isArray(a) ? a.length - 1 : a.length);
    const probe = perCall(c.ts, 1);
    const reps = Math.min(200, Math.max(1, Math.ceil(TARGET_MS / Math.max(probe, 0.001))));
    q.reps.push(reps);
    const ts: number[] = [];
    const rust: number[] = [];
    for (let r = 0; r < ROUNDS; r++) {
      // Ordre alterné, pour que la dérive de la machine pèse autant sur les deux.
      if ((i + r) % 2 === 0) {
        ts.push(perCall(c.ts, reps));
        rust.push(perCall(c.rust, reps));
      } else {
        rust.push(perCall(c.rust, reps));
        ts.push(perCall(c.ts, reps));
      }
    }
    q.tsMs.push(median(ts));
    q.rustMs.push(median(rust));
  });
  q.tsP50 = median(q.tsMs);
  q.tsP95 = p95(q.tsMs);
  q.rustP50 = median(q.rustMs);
  q.rustP95 = p95(q.rustMs);
  q.ratioP50 = median(q.tsMs.map((t, i) => t / q.rustMs[i]!));
  q.ratioTotal = q.tsMs.reduce((s, t) => s + t, 0) / q.rustMs.reduce((s, t) => s + t, 0);
  const f = (x: number) => (x < 1 ? x.toFixed(3) : x.toFixed(1));
  log(`${q.query} ${q.label} : TS p50 ${f(q.tsP50)} ms, p95 ${f(q.tsP95)} ms | Rust p50 ${f(q.rustP50)} ms, p95 ${f(q.rustP95)} ms | TS/Rust ${q.ratioP50.toFixed(2)} (somme ${q.ratioTotal.toFixed(2)})${q.mismatches.length ? ` | DIFFÉRENCES : ${q.mismatches.join(',')}` : ''}`);
  return q;
}

async function run(req: Banc2Request): Promise<Banc2Result> {
  const base = `/data/${req.size}`;
  const manifest = await fetchJson<Manifest>(`${base}/manifest.json`);
  const gt = await fetchJson<GroundTruth>(`${base}/${manifest.groundTruth}`);
  const identifiers: { msisdn: string; kind: string }[] = [];
  for (const f of manifest.files.identifiers) for await (const b of ndjsonBatches<{ msisdn: string; kind: string }>(`${base}/${f}`, 10_000)) identifiers.push(...b);

  log(`lecture des appels de ${req.size}`);
  const calls: [string, string, number][] = [];
  for (const f of manifest.files.calls) for await (const b of ndjsonBatches<CallRecord>(`${base}/${f}`, 10_000)) for (const c of b) calls.push([c.caller, c.callee, c.ts]);
  const t0 = performance.now();
  const graph = CsrGraph.build((add) => {
    for (const [a, b, ts] of calls) add(a, b, ts);
  });
  const buildMs = performance.now() - t0;
  calls.length = 0;
  const csr = graph.g;
  log(`CSR : ${csr.n} nœuds, ${csr.offsets[csr.n]} entrées, ${(csrBytes(csr) / 2 ** 20).toFixed(0)} Mio, construit en ${buildMs.toFixed(0)} ms`);

  const bytes = await (await fetch(GRAPH_WASM)).arrayBuffer();
  const t1 = performance.now();
  const rg = await RustGraph.load(bytes, csr);
  const loadAndCopyMs = performance.now() - t1;
  log(`WASM : ${bytes.byteLength} octets, instancié et CSR recopié en ${loadAndCopyMs.toFixed(0)} ms ; crossOriginIsolated ${self.crossOriginIsolated}`);

  // Mêmes tirages que runGraphQueries (bench/queries.ts).
  const p = buildParams(gt, identifiers);
  const c = drawGraphCases(p, req.runs, createRng(p.gt.network.relay, 'bench-params'));
  const id = (s: string) => graph.ids.get(s) ?? 0xffffffff;
  const DAY_MS = 86_400_000;
  const q2Window: Window = [p.meeting.date - 15 * DAY_MS, p.meeting.date + 15 * DAY_MS];

  const ops: Op[] = [
    {
      query: 'Q1',
      label: 'voisins communs (toute la période)',
      cases: c.pairs.map(([a, b]) => ({ ts: () => commonNeighbors(csr, id(a), id(b), ALL_TIME), rust: () => rg.commonNeighbors(id(a), id(b), ALL_TIME) })),
    },
    ...[2, 3].map((depth) => ({
      query: 'Q2',
      label: `${depth} sauts, fenêtre de 30 jours`,
      cases: c.starts.map((s) => ({ ts: () => neighborhood(csr, id(s), depth, q2Window), rust: () => rg.neighborhood(id(s), depth, q2Window) })),
    })),
    {
      query: 'Q2',
      label: '2 sauts, toute la période',
      cases: c.starts.map((s) => ({ ts: () => neighborhood(csr, id(s), 2, ALL_TIME), rust: () => rg.neighborhood(id(s), 2, ALL_TIME) })),
    },
    {
      query: 'Q3',
      label: 'plus court chemin, 4 sauts au plus',
      cases: c.q3Pairs.map(([a, b]) => ({ ts: () => shortestPath(csr, id(a), id(b), 4, ALL_TIME), rust: () => rg.shortestPath(id(a), id(b), 4, ALL_TIME) })),
    },
    {
      query: 'Q2',
      label: '2 sauts depuis un numéro de service, toute la période',
      cases: gt.services.slice(0, Math.min(c.starts.length, gt.services.length)).map((s) => ({ ts: () => neighborhood(csr, id(s), 2, ALL_TIME), rust: () => rg.neighborhood(id(s), 2, ALL_TIME) })),
    },
  ];
  const queries = ops.map(measureOp);
  const memoryBytes = rg.memoryBytes();
  rg.free();
  return {
    dataset: { size: manifest.size, seed: manifest.seed, calls: manifest.counts.calls },
    csr: { nodes: csr.n, entries: csr.offsets[csr.n]!, bytes: csrBytes(csr), buildMs },
    wasm: { bytes: bytes.byteLength, loadAndCopyMs, memoryBytes },
    crossOriginIsolated: self.crossOriginIsolated,
    queries,
    env: { userAgent: navigator.userAgent, hardwareConcurrency: navigator.hardwareConcurrency },
  };
}

scope.onmessage = (ev: MessageEvent<Banc2Request>) => {
  run(ev.data).then(
    (result) => post({ type: 'done', result }),
    (err: unknown) => post({ type: 'error', message: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined }),
  );
};
