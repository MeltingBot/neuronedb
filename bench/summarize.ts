// Résume les fichiers de bench/results/ en tableaux Markdown : npm run bench:summary -- [préfixe de fichier]

import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { BenchResult } from './worker';

interface ResultFile extends BenchResult {
  date: string;
  browser: { name: string; version: string };
}

const dir = resolve(import.meta.dirname, 'results');
const prefix = process.argv[2] ?? '';
const files = (await readdir(dir)).filter((f) => f.startsWith(prefix) && f.endsWith('.json') && !f.includes('comparaison')).sort();
const results: ResultFile[] = [];
for (const f of files) results.push(JSON.parse(await readFile(join(dir, f), 'utf8')) as ResultFile);

const fmt = (x: number | null | undefined) => (x === null || x === undefined ? '–' : x < 10 ? x.toFixed(1) : String(Math.round(x)));
const col = (r: ResultFile) => `${r.engine.name} ${r.browser.name} ${r.dataset.size}`;

const lines: string[] = [];
lines.push(`| Mesure | ${results.map(col).join(' | ')} |`);
lines.push(`|---|${results.map(() => '---').join('|')}|`);
const row = (label: string, cell: (r: ResultFile) => string) => lines.push(`| ${label} | ${results.map(cell).join(' | ')} |`);

row('Import (lignes/s, appels)', (r) => String(r.import.find((i) => i.kind === 'calls')?.rowsPerSecond ?? '–'));
row('Import total (s)', (r) => (r.import.reduce((s, i) => s + i.ms, 0) / 1000).toFixed(1));
row('Taille de la base SQLite (Mo)', (r) => {
  const b = r.engine.notes['db_bytes'];
  return typeof b === 'number' ? String(Math.round(b / 2 ** 20)) : '–';
});
row('Stockage estimé par le navigateur (Mo)', (r) => (r.storageBytes === null ? '–' : String(Math.round(r.storageBytes / 2 ** 20))));
for (const op of results[0]?.ops ?? []) row(`${op.op}, p50 (ms)`, (r) => fmt(r.ops.find((o) => o.op === op.op)?.p50));
for (const [i, q] of (results[0]?.queries ?? []).entries()) {
  row(`${q.query} ${q.label}, p95 (ms)`, (r) => {
    const m = r.queries[i];
    if (m === undefined) return '–';
    if (m.error !== undefined) return 'erreur';
    const flag = m.correct === false ? ' ✗' : '';
    const partial = m.notes.length > 0 ? ` (${m.runs} cas)` : '';
    return `${fmt(m.p95)}${flag}${partial}`;
  });
}
process.stdout.write(lines.join('\n') + '\n');
