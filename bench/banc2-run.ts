// Pilote du banc 2 (BIGDATA.md §9) : npm run bench:banc2 -- --sizes medium,large --browsers chromium,firefox [--runs 20] [--label x]
// Écrit un fichier par (taille, navigateur) dans bench/results/. Serveur sur le port 5180 avec isolation
// cross-origin (COOP/COEP), pour que Firefox ne tronque pas performance.now() à la milliseconde.
// La charge de la machine (loadavg) est relevée avant et après chaque passage : un autre processus actif
// fausse les temps, même si l'alternance TS/Rust le fait peser sur les deux noyaux.

import { mkdir, writeFile } from 'node:fs/promises';
import { cpus, loadavg, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, firefox, type BrowserType } from 'playwright';
import { createServer } from 'vite';

const { values } = parseArgs({
  options: {
    sizes: { type: 'string', default: 'small' },
    browsers: { type: 'string', default: 'chromium' },
    runs: { type: 'string', default: '20' },
    label: { type: 'string', default: '' },
  },
});
if (!/^[a-z0-9-]*$/.test(values.label)) throw new Error(`Libellé invalide (a-z, 0-9, -) : ${values.label}`);
const suffix = values.label === '' ? '' : `-${values.label}`;

const BROWSERS: Record<string, BrowserType> = { chromium, firefox };
const PORT = 5180;
const root = resolve(import.meta.dirname, '..');
const resultsDir = join(root, 'bench', 'results');
const date = new Date().toISOString().slice(0, 10);
const machine = {
  cpu: cpus()[0]?.model ?? 'inconnu',
  cores: cpus().length,
  memoryGiB: Math.round(totalmem() / 2 ** 30),
  os: `${platform()} ${release()}`,
  node: process.version,
};

const server = await createServer({
  root,
  configFile: join(root, 'vite.config.ts'),
  cacheDir: join(root, 'data', '.vite-banc2'),
  logLevel: 'warn',
  server: {
    port: PORT,
    strictPort: true,
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
  },
});
await server.listen();
await mkdir(resultsDir, { recursive: true });

try {
  for (const size of values.sizes.split(',')) {
    for (const browserName of values.browsers.split(',')) {
      const type = BROWSERS[browserName];
      if (type === undefined) throw new Error(`Navigateur inconnu : ${browserName}`);
      const browser = await type.launch();
      const page = await browser.newPage();
      page.on('console', (m) => {
        if (m.text().startsWith('[banc2]')) process.stdout.write(`${browserName} ${m.text()}\n`);
      });
      page.on('pageerror', (err) => process.stderr.write(`${browserName} erreur de page : ${err.message}\n`));
      const loadBefore = loadavg();
      const started = new Date().toISOString();
      await page.goto(`http://localhost:${PORT}/bench/banc2.html?size=${size}&runs=${Number(values.runs)}`);
      await page.waitForFunction(() => window.__banc2Result !== undefined, null, { timeout: 0, polling: 1000 });
      const outcome = (await page.evaluate(() => window.__banc2Result))!;
      const loadAfter = loadavg();
      const record = {
        date,
        started,
        browser: { name: browserName, version: browser.version() },
        machine,
        loadavg: { before: loadBefore, after: loadAfter },
        ...(outcome.ok ? outcome.result : { error: outcome.message, stack: outcome.stack }),
      };
      await browser.close();
      const file = join(resultsDir, `${date}-${size}-banc2-${browserName}${suffix}${outcome.ok ? '' : '-echec'}.json`);
      await writeFile(file, JSON.stringify(record, null, 2) + '\n');
      process.stdout.write(`résultats : ${file} (charge ${loadBefore.map((x) => x.toFixed(1)).join('/')} → ${loadAfter.map((x) => x.toFixed(1)).join('/')})\n`);
    }
  }
} finally {
  await server.close();
}
process.exit(0);
