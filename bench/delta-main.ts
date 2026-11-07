// Banc 6, option D1 : scénarios pilotés depuis la page (bench/delta.html?mode=…&key=0|1).
// Chaque connexion vit dans son propre Worker, qu'on peut terminer en pleine transaction.
// Les scénarios « kill-* » sont pilotés par delta-run.ts, qui tue le processus du navigateur.

import type { DeltaCommand, DeltaEvent, DeltaReply } from './delta-worker';
import type { PlaintextHit } from './opfs';

declare global {
  interface Window {
    __deltaResult?: { ok: true; result: unknown } | { ok: false; message: string; stack?: string };
  }
}

/** Clé de banc (données simulées uniquement). Jamais dérivée ni réutilisée hors des bancs. */
const BENCH_KEY = Uint8Array.from({ length: 32 }, (_, i) => (i * 37 + 11) & 0xff);
const WRONG_KEY = Uint8Array.from(BENCH_KEY, (b) => b ^ 0xff);
const SQLITE_NOTADB = 26;

const params = new URLSearchParams(location.search);
const mode = params.get('mode') ?? 'measure';
const keyed = params.get('key') !== '0';
const KEY = keyed ? BENCH_KEY : null;
const runs = Number(params.get('runs') ?? 3);

const out = document.getElementById('log')!;
const log = (text: string) => {
  out.textContent += text + '\n';
  console.log(`[delta] ${text}`);
};

class CommandError extends Error {
  constructor(message: string, readonly code: number | undefined) {
    super(message);
  }
}

/** Une connexion dans un Worker dédié. */
class Conn {
  readonly worker = new Worker(new URL('./delta-worker.ts', import.meta.url), { type: 'module' });
  private next = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  onEvent: (e: DeltaEvent) => void = () => {};

  constructor() {
    this.worker.onmessage = (ev: MessageEvent<DeltaReply | DeltaEvent>) => {
      const m = ev.data;
      if ('event' in m) return this.onEvent(m);
      const p = this.pending.get(m.id)!;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.result);
      else p.reject(new CommandError(m.error, m.code));
    };
  }

  send<T = unknown>(cmd: DeltaCommand): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ id, cmd });
    });
  }

  terminate(): void {
    this.worker.terminate();
    for (const p of this.pending.values()) p.reject(new Error('Worker terminé'));
    this.pending.clear();
  }
}

type Check = { integrity: string[]; count: number; hash: string };
type Batch = { ms: number; commits: number[] };

const percentile = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};
const round = (x: number) => Math.round(x * 10) / 10;

/**
 * Ouvre dans un Worker neuf, une fois les fichiers du pool libérés par le Worker précédent.
 * Sans cette attente, chaque essai raté prend des handles que Chromium ne relâche qu'après
 * quelques secondes, et les essais suivants s'entre-bloquent.
 */
async function openWithRetry(key: Uint8Array | null, create: boolean, timeoutMs = 30_000) {
  const t0 = performance.now();
  const errors: string[] = [];
  let waitMs = 0;
  for (let attempt = 1; ; attempt++) {
    const free = await once<{ ms: number; probes: number }>({ op: 'waitFree', timeoutMs });
    waitMs += free.ms;
    const conn = new Conn();
    try {
      const r = await conn.send<{ initMs: number; openMs: number; version: string }>({ op: 'open', key, create });
      return { conn, attempts: attempt, waitFreeMs: round(waitMs), totalMs: round(performance.now() - t0), ...r, errors };
    } catch (err) {
      conn.terminate();
      const e = err as CommandError;
      if (e.code === SQLITE_NOTADB) throw e;
      if (!errors.includes(e.message)) errors.push(e.message);
      if (performance.now() - t0 > timeoutMs) throw new Error(`Ouverture impossible après ${attempt} essais : ${errors.join(' | ')}`);
    }
  }
}

/**
 * Commande ponctuelle dans un Worker qui n'ouvre pas la base (inventaire, scan, effacement).
 * Réessaie tant qu'un Worker terminé garde encore les fichiers du pool (NotReadableError,
 * NoModificationAllowedError) : le navigateur ne les libère pas immédiatement.
 */
async function once<T>(cmd: DeltaCommand, timeoutMs = 30_000): Promise<T> {
  const t0 = performance.now();
  for (;;) {
    const conn = new Conn();
    try {
      return await conn.send<T>(cmd);
    } catch (err) {
      if (!/NotReadableError|NoModificationAllowedError|InvalidStateError/.test((err as Error).message) || performance.now() - t0 > timeoutMs) throw err;
    } finally {
      conn.terminate();
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

const inventory = () => once<{ path: string; bytes: number }[]>({ op: 'inventory' });
const scan = (markers: string[]) => once<PlaintextHit[]>({ op: 'scan', markers });
const wipe = () => once({ op: 'wipe' });

// Marqueurs : ASCII, assez longs pour qu'un texte chiffré ne les contienne pas par hasard.
const tags = (prefix: string) => ({ base: `${prefix}BASEQX`, ins: `${prefix}INSQX`, bat: `${prefix}BATQX`, upd: `${prefix}UPDQX`, one: `${prefix}ONEQX`, long: `${prefix}LONGQX` });
const STRUCTURE_MARKERS = ['SQLite format 3', '/delta.sqlite3'];

async function measure() {
  const rows = [];
  for (let r = 0; r < runs; r++) {
    const t = tags(`NDR${r}`);
    await wipe();
    const first = await openWithRetry(KEY, true);
    const c = first.conn;
    const insert = await c.send<Batch>({ op: 'write', from: 0, count: 20_000, perTx: 20_000, tag: t.ins });
    const batches = await c.send<Batch>({ op: 'write', from: 20_000, count: 20_000, perTx: 100, tag: t.bat });
    const upd = await c.send<Batch>({ op: 'update', from: 0, count: 500, perTx: 500, tag: t.upd });
    const single = await c.send<Batch>({ op: 'update', from: 500, count: 500, perTx: 1, tag: t.one });
    const del = await c.send<Batch>({ op: 'delete', from: 1000, count: 500 });
    const before = await c.send<Check>({ op: 'check' });
    const pragmas = await c.send({ op: 'pragmas' });
    await c.send({ op: 'close' });
    c.terminate();

    const reopen = await openWithRetry(KEY, false);
    const get = await reopen.conn.send<{ ms: number; found: boolean }>({ op: 'get', n: 30_000 });
    const after = await reopen.conn.send<Check>({ op: 'check' });
    await reopen.conn.send({ op: 'close' });
    reopen.conn.terminate();

    const files = await inventory();
    const plaintext = await scan([t.ins, t.bat, t.upd, t.one, ...STRUCTURE_MARKERS]);
    const row = {
      run: r,
      openEmpty: { totalMs: first.totalMs, initMs: round(first.initMs), openMs: round(first.openMs) },
      write20000OneTxMs: round(insert.ms),
      write20000By100: { ms: round(batches.ms), commitP50: round(percentile(batches.commits, 50)), commitP95: round(percentile(batches.commits, 95)) },
      update500OneTxMs: round(upd.ms),
      update500EachTx: { ms: round(single.ms), commitP50: round(percentile(single.commits, 50)), commitP95: round(percentile(single.commits, 95)) },
      delete500OneTxMs: round(del.ms),
      reopen: { totalMs: reopen.totalMs, waitFreeMs: reopen.waitFreeMs, attempts: reopen.attempts, initMs: round(reopen.initMs), openMs: round(reopen.openMs), firstGetMs: round(get.ms), found: get.found },
      checks: { before, after, same: before.hash === after.hash && before.count === 39_500, integrity: after.integrity },
      pragmas,
      files,
      bytes: files.reduce((s, f) => s + f.bytes, 0),
      plaintext,
    };
    log(`mesure ${r} : ${JSON.stringify(row)}`);
    rows.push(row);
  }
  return { mode, keyed, version: '', rows };
}

const LONG = { updateFrom: 0, updateCount: 3000, insertFrom: 100_000, insertCount: 200_000, progressEvery: 10_000 };
const BASELINE = 5000;
type Expect = 'before' | 'after' | 'either';

async function prepareBaseline(t: ReturnType<typeof tags>) {
  await wipe();
  const { conn } = await openWithRetry(KEY, true);
  await conn.send({ op: 'write', from: 0, count: BASELINE, perTx: BASELINE, tag: t.base });
  const base = await conn.send<Check>({ op: 'check' });
  return { conn, base };
}

/** Après l'interruption : ce qui est sur le disque, puis la reprise par SQLite (journal chaud), puis ce qui reste. */
async function recover(t: ReturnType<typeof tags>, base: Check, expect: Expect) {
  const filesBefore = await inventory();
  const hotJournal = await scan([t.base, t.long, ...STRUCTURE_MARKERS]);
  const re = await openWithRetry(KEY, false);
  const state = await re.conn.send<Check>({ op: 'check' });
  const longCount = await re.conn.send<number>({ op: 'countTag', tag: t.long });
  await re.conn.send({ op: 'close' });
  re.conn.terminate();
  const residue = await scan([t.base, t.long, ...STRUCTURE_MARKERS]);
  const isBefore = state.count === base.count && state.hash === base.hash && longCount === 0;
  const isAfter = state.count === BASELINE + LONG.insertCount && longCount === LONG.updateCount + LONG.insertCount;
  const found = isBefore ? 'before' : isAfter ? 'after' : 'other';
  const integrityOk = state.integrity.length === 1 && state.integrity[0] === 'ok';
  // Atomicité : l'état d'avant ou celui d'après, jamais un mélange. Durabilité : « after » exigé une fois la validation signalée.
  const pass = integrityOk && found !== 'other' && (expect !== 'after' || found === 'after');
  const asExpected = expect === 'either' ? found !== 'other' : found === expect;
  return { expect, found, pass, asExpected, integrity: state.integrity, count: state.count, longCount, reopen: { totalMs: re.totalMs, waitFreeMs: re.waitFreeMs, attempts: re.attempts, errors: re.errors }, filesBefore, hotJournal, residue };
}

/** Termine le Worker au point demandé de la longue transaction ; « progress:k » = après k signaux d'avancement. */
async function crashTerminate() {
  const points = ['progress:1', 'progress:3', 'progress:6', 'progress:10', 'progress:15', 'progress:19', 'committing', 'committed'];
  const rows = [];
  for (const [i, point] of points.entries()) {
    const t = tags(`NDT${i}`);
    const { conn, base } = await prepareBaseline(t);
    const timeline: { event: string; sentAt: number; receivedAt: number }[] = [];
    const t0 = Date.now();
    const done = new Promise<void>((resolve) => {
      let progress = 0;
      conn.onEvent = (e) => {
        timeline.push({ event: e.event, sentAt: e.at - t0, receivedAt: Date.now() - t0 });
        if (e.event === 'progress') progress++;
        const hit = point.startsWith('progress:') ? e.event === 'progress' && progress === Number(point.slice(9)) : e.event === point;
        if (hit) {
          conn.terminate();
          resolve();
        }
      };
    });
    conn.send({ op: 'longTx', tag: t.long, ...LONG }).catch(() => {});
    await done;
    const expect: Expect = point === 'committed' ? 'after' : point === 'committing' ? 'either' : 'before';
    const row = { point, timeline, ...(await recover(t, base, expect)) };
    log(`terminate ${point} : ${row.pass ? 'ok' : 'ÉCHEC'} ${JSON.stringify({ found: row.found, timeline: timeline.slice(-3), integrity: row.integrity, reopen: row.reopen, hotJournal: row.hotJournal, residue: row.residue })}`);
    rows.push(row);
  }
  return { mode, keyed, rows };
}

/** Première moitié d'un test « kill » : delta-run.ts tue le navigateur sur le signal attendu. */
async function killPrepare() {
  const t = tags('NDK');
  const { conn, base } = await prepareBaseline(t);
  log(`baseline ${JSON.stringify(base)}`);
  conn.onEvent = (e) => log(`event ${e.event}${e.event === 'progress' ? ` ${e.done}` : ''}`);
  await conn.send({ op: 'longTx', tag: t.long, ...LONG });
  // Si on arrive ici, le navigateur n'a pas été tué à temps : le pilote le notera.
  return { mode, keyed, finished: true };
}

async function killCheck() {
  const base = JSON.parse(params.get('base')!) as Check;
  return { mode, keyed, ...(await recover(tags('NDK'), base, (params.get('expect') ?? 'before') as Expect)) };
}

/** Mauvaise clé, puis absence de clé, sur une base chiffrée : refus sans dommage, la bonne clé rouvre tout. */
async function wrongKey() {
  if (KEY === null) return { mode, keyed, skipped: 'sans clé' };
  const t = tags('NDW');
  await wipe();
  const { conn } = await openWithRetry(KEY, true);
  await conn.send({ op: 'write', from: 0, count: 1000, perTx: 1000, tag: t.base });
  const base = await conn.send<Check>({ op: 'check' });
  await conn.send({ op: 'close' });
  conn.terminate();
  const attempt = async (k: Uint8Array | null) => {
    try {
      const r = await openWithRetry(k, false);
      r.conn.terminate();
      return { refused: false };
    } catch (err) {
      return { refused: true, code: (err as CommandError).code ?? null, message: (err as Error).message };
    }
  };
  const wrong = await attempt(WRONG_KEY);
  const none = await attempt(null);
  const re = await openWithRetry(KEY, false);
  const after = await re.conn.send<Check>({ op: 'check' });
  re.conn.terminate();
  const pass = wrong.refused && none.refused && after.hash === base.hash && after.integrity[0] === 'ok';
  log(`mauvaise clé : ${pass ? 'ok' : 'ÉCHEC'} ${JSON.stringify({ wrong, none })}`);
  return { mode, keyed, pass, wrong, none, base, after };
}

/** Écrit jusqu'au refus du quota (Firefox avec quota réduit par delta-run.ts), puis vérifie la base. */
async function quota() {
  const t = tags('NDQ');
  await wipe();
  const estimate = await navigator.storage.estimate();
  const { conn } = await openWithRetry(KEY, true);
  await conn.send({ op: 'write', from: 0, count: 1000, perTx: 1000, tag: t.base });
  const PER_TX = 1000;
  let committed = 1000;
  let error: { message: string; code: number | null } | null = null;
  // Plafond : 256 Mo de documents. Au-delà, le quota n'est pas appliqué et on s'arrête (« quota non atteint »).
  const MAX_TX = Math.ceil((256 << 20) / (PER_TX * 4200));
  for (let i = 0; i < MAX_TX && error === null; i++) {
    try {
      await conn.send({ op: 'write', from: 1_000_000 + i * PER_TX, count: PER_TX, perTx: PER_TX, tag: t.long, pad: 4000 });
      committed += PER_TX;
    } catch (err) {
      error = { message: (err as Error).message, code: (err as CommandError).code ?? null };
    }
  }
  // La connexion sert-elle encore en lecture après le refus ?
  let sameConn: Check | { error: string };
  try {
    sameConn = await conn.send<Check>({ op: 'check' });
  } catch (err) {
    sameConn = { error: (err as Error).message };
  }
  conn.terminate();
  const re = await openWithRetry(KEY, false);
  const state = await re.conn.send<Check>({ op: 'check' });
  re.conn.terminate();
  const pass = error !== null && state.integrity[0] === 'ok' && state.count === committed;
  log(`quota : ${pass ? 'ok' : error === null ? 'quota non atteint' : 'ÉCHEC'} ${JSON.stringify({ error, committed, count: state.count })}`);
  return { mode, keyed, quota: estimate.quota ?? null, pass, reached: error !== null, error, committed, sameConn, state, files: await inventory() };
}

const SCENARIOS: Record<string, () => Promise<unknown>> = {
  measure,
  'crash-terminate': crashTerminate,
  'kill-prepare': killPrepare,
  'kill-check': killCheck,
  'wrong-key': wrongKey,
  quota,
};

const scenario = SCENARIOS[mode];
if (scenario === undefined) {
  window.__deltaResult = { ok: false, message: `Scénario inconnu : ${mode}` };
} else {
  log(`scénario ${mode}, ${keyed ? 'avec' : 'sans'} clé`);
  scenario().then(
    (result) => {
      log('terminé');
      window.__deltaResult = { ok: true, result };
    },
    (err: unknown) => {
      log(`erreur : ${err instanceof Error ? err.message : String(err)}`);
      window.__deltaResult = { ok: false, message: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined };
    },
  );
}
