// Pilote du banc 6, option D1 : npm run bench:delta -- --browsers chromium,firefox [--runs 3] [--kills 3] [--label x]
// Pour chaque navigateur, sans clé puis avec clé (même binaire SQLite3MC) :
//   measure          écritures, retouches, suppressions, réouverture, taille, marqueurs en clair ;
//   crash-terminate  Worker terminé au milieu d'une longue transaction, puis reprise ;
//   wrong-key        mauvaise clé et absence de clé sur une base chiffrée ;
//   kill             processus du navigateur tué (SIGKILL) pendant la transaction ou juste après sa validation ;
//   quota            écriture jusqu'au refus du quota (Firefox seulement, quota réduit par préférence, 256 Mo au plus).
// Chaque profil de navigateur est supprimé à la fin de son scénario.
// Écrit bench/results/<date>-delta-<navigateur>[-label].json.

import { execFileSync } from 'node:child_process';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { cpus, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, firefox, type BrowserContext, type BrowserType } from 'playwright';
import { createServer } from 'vite';

const { values } = parseArgs({
  options: {
    browsers: { type: 'string', default: 'chromium' },
    runs: { type: 'string', default: '3' },
    kills: { type: 'string', default: '2' },
    // quota : à demander explicitement (Firefox seulement, plafonné, voir delta-main.ts).
    scenarios: { type: 'string', default: 'measure,crash-terminate,wrong-key,kill' },
    label: { type: 'string', default: '' },
  },
});
if (!/^[a-z0-9-]*$/.test(values.label)) throw new Error(`Libellé invalide (a-z, 0-9, -) : ${values.label}`);
const suffix = values.label === '' ? '' : `-${values.label}`;
const scenarios = new Set(values.scenarios.split(','));

const BROWSERS: Record<string, BrowserType> = { chromium, firefox };
const root = resolve(import.meta.dirname, '..');
const resultsDir = join(root, 'bench', 'results');
const profilesDir = join(root, 'data', '.profiles');
const date = new Date().toISOString().slice(0, 10);
const machine = { cpu: cpus()[0]?.model ?? 'inconnu', cores: cpus().length, memoryGiB: Math.round(totalmem() / 2 ** 30), os: `${platform()} ${release()}`, node: process.version };
const BASE_URL = 'http://localhost:5179/bench/delta.html';

/** Quota de stockage réduit pour Firefox (Ko) : la limite par origine en est une fraction. */
const FIREFOX_QUOTA_KIB = 100 * 1024;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pids = (profile: string): number[] => {
  try {
    return execFileSync('pgrep', ['-f', '--', profile], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(Number);
  } catch {
    return [];
  }
};

async function launch(type: BrowserType, profile: string, quotaKiB?: number): Promise<BrowserContext> {
  return type.launchPersistentContext(profile, {
    headless: true,
    ...(quotaKiB !== undefined ? { firefoxUserPrefs: { 'dom.quotaManager.temporaryStorage.fixedLimit': quotaKiB } } : {}),
  });
}

async function runPage(ctx: BrowserContext, browserName: string, query: string): Promise<unknown> {
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.text().startsWith('[delta]')) process.stdout.write(`${browserName} ${m.text().slice(0, 400)}\n`);
  });
  page.on('pageerror', (err) => process.stderr.write(`${browserName} erreur de page : ${err.message}\n`));
  await page.goto(`${BASE_URL}?${query}`);
  await page.waitForFunction(() => window.__deltaResult !== undefined, null, { timeout: 0, polling: 500 });
  const outcome = (await page.evaluate(() => window.__deltaResult))!;
  await page.close();
  if (!outcome.ok) throw new Error(`${query} : ${outcome.message}`);
  return outcome.result;
}

/** Lance la longue transaction, tue le navigateur (SIGKILL) au signal `point`, puis relance et vérifie. */
async function killOnce(type: BrowserType, browserName: string, profile: string, key: number, point: string) {
  await rm(profile, { recursive: true, force: true });
  const ctx = await launch(type, profile);
  const page = await ctx.newPage();
  let base: unknown = null;
  const events: string[] = [];
  let killedAfter: string | null = null;
  const killed = new Promise<void>((resolveKill) => {
    let progress = 0;
    page.on('console', (m) => {
      const text = m.text();
      if (!text.startsWith('[delta] ')) return;
      const body = text.slice(8);
      if (body.startsWith('baseline ')) base = JSON.parse(body.slice(9));
      if (!body.startsWith('event ')) return;
      const ev = body.slice(6);
      events.push(ev);
      if (ev.startsWith('progress')) progress++;
      const hit = point.startsWith('progress:') ? ev.startsWith('progress') && progress === Number(point.slice(9)) : ev === point;
      if (hit && killedAfter === null) {
        killedAfter = ev;
        for (const pid of pids(profile)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // déjà mort
          }
        }
        resolveKill();
      }
    });
  });
  const t0 = Date.now();
  await page.goto(`${BASE_URL}?mode=kill-prepare&key=${key}`);
  await Promise.race([killed, sleep(120_000)]);
  for (let i = 0; i < 100 && pids(profile).length > 0; i++) await sleep(100);
  const leftovers = pids(profile).length;
  await ctx.close().catch(() => {});
  if (killedAfter === null) throw new Error(`kill ${point} : signal jamais reçu (${events.join(', ')})`);
  // Ce que la base doit contenir dépend du dernier signal reçu avant la mort du processus.
  const expect = events.includes('committed') ? 'after' : events.includes('committing') ? 'either' : 'before';
  const ctx2 = await launch(type, profile);
  const result = await runPage(ctx2, browserName, `mode=kill-check&key=${key}&expect=${expect}&base=${encodeURIComponent(JSON.stringify(base))}`);
  await ctx2.close();
  return { point, killedAfter, eventsSeen: events, msToKill: Date.now() - t0, leftovers, ...(result as object) };
}

const server = await createServer({ root, configFile: join(root, 'vite.config.ts'), logLevel: 'warn' });
await server.listen();
await mkdir(resultsDir, { recursive: true });

const vendor = join(root, 'bench', 'vendor', 'sqlite3mc-2.6.1-simd128');
const official = join(root, 'node_modules', '@sqlite.org', 'sqlite-wasm', 'dist');
const moduleBytes = {
  sqlite3mcWasm: (await stat(join(vendor, 'sqlite3.wasm'))).size,
  sqlite3mcJs: (await stat(join(vendor, 'sqlite3.mjs'))).size,
  officialWasm: (await stat(join(official, 'sqlite3.wasm'))).size,
  officialJs: (await stat(join(official, 'index.mjs'))).size,
};

try {
  for (const browserName of values.browsers.split(',')) {
    const type = BROWSERS[browserName];
    if (type === undefined) throw new Error(`Navigateur inconnu : ${browserName}`);
    const probe = await type.launch();
    const browserVersion = probe.version();
    await probe.close();
    const record: Record<string, unknown> = { date, browser: { name: browserName, version: browserVersion }, machine, option: 'D1', moduleBytes };

    for (const key of [0, 1]) {
      const label = key === 1 ? 'key' : 'nokey';
      const out: Record<string, unknown> = {};
      const profile = join(profilesDir, `${browserName}-delta-${label}`);
      await rm(profile, { recursive: true, force: true });
      const ctx = await launch(type, profile);
      try {
        if (scenarios.has('measure')) out.measure = await runPage(ctx, browserName, `mode=measure&key=${key}&runs=${values.runs}`);
        if (scenarios.has('crash-terminate')) out.crashTerminate = await runPage(ctx, browserName, `mode=crash-terminate&key=${key}`);
        if (scenarios.has('wrong-key') && key === 1) out.wrongKey = await runPage(ctx, browserName, `mode=wrong-key&key=${key}`);
      } finally {
        await ctx.close();
        await rm(profile, { recursive: true, force: true });
      }
      if (scenarios.has('kill')) {
        const kills = [];
        for (let i = 0; i < Number(values.kills); i++) {
          for (const point of ['progress:2', 'progress:12', 'committed']) {
            const r = await killOnce(type, browserName, join(profilesDir, `${browserName}-delta-kill-${label}`), key, point);
            process.stdout.write(`${browserName} kill ${label} ${point} : ${(r as { pass?: boolean }).pass ? 'ok' : 'ÉCHEC'} (${(r as { found?: string }).found})\n`);
            kills.push(r);
          }
        }
        out.kill = kills;
        await rm(join(profilesDir, `${browserName}-delta-kill-${label}`), { recursive: true, force: true });
      }
      if (scenarios.has('quota') && browserName === 'firefox') {
        const qprofile = join(profilesDir, `${browserName}-delta-quota-${label}`);
        await rm(qprofile, { recursive: true, force: true });
        const qctx = await launch(type, qprofile, FIREFOX_QUOTA_KIB);
        try {
          out.quota = { fixedLimitKiB: FIREFOX_QUOTA_KIB, ...((await runPage(qctx, browserName, `mode=quota&key=${key}`)) as object) };
        } finally {
          await qctx.close();
          await rm(qprofile, { recursive: true, force: true });
        }
      }
      record[label] = out;
    }

    const file = join(resultsDir, `${date}-delta-${browserName}${suffix}.json`);
    await writeFile(file, JSON.stringify(record, null, 2) + '\n');
    process.stdout.write(`résultats : ${file}\n`);
  }
} finally {
  await server.close();
}
// Le serveur Vite peut garder des poignées ouvertes : on sort explicitement.
process.exit(0);
