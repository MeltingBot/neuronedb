// Banc de la récupération dans le navigateur (bench/recover.html?elements=…) : base chiffrée chargée en
// masse comme l'import en masse de ZN, puis copie brute (NeuroneDB.copy, celle que ZN garde avant de
// récupérer) et récupération d'une base saine (NeuroneDB.recover, avec onProgress), chronométrées.
// Sous Node, une base abîmée (bloc de corps ou d'ids) se récupère dans le même temps qu'une base saine.

import { NeuroneDB, type Doc } from '../src/index';
import { element } from './recover-element';

declare global {
  interface Window {
    __recoverResult?: { ok: true; result: unknown } | { ok: false; message: string; stack?: string };
  }
}

const KEY = Uint8Array.from({ length: 32 }, (_, i) => (i * 29 + 5) & 0xff);
const C = 'c';
const n = Number(new URLSearchParams(location.search).get('elements') ?? '1000000');
const out = document.getElementById('log')!;
const log = (text: string) => {
  out.textContent += text + '\n';
  console.log(`[recover] ${text}`);
};
const sizeOf = async (name: string) => (await NeuroneDB.list()).find((b) => b.name === name)?.bytes ?? null;

async function run(): Promise<unknown> {
  for (const name of ['src', 'copie', 'dst']) await NeuroneDB.delete(name);
  const db = await NeuroneDB.open({ name: 'src', key: KEY });
  await db.ensureCollection(C);
  await db.ensurePointIndex(C, 'canvas', { x: 'position.x', y: 'position.y' });
  await db.ensurePointIndex(C, 'geo', { x: 'geo.lng', y: 'geo.lat' });
  await db.ensurePointIndex(C, 'time', { x: 't', y: 't' });
  await db.ensureTextIndex(C, 'text', ['label', 'properties.sup_id', 'properties.sta_nm', 'properties.commune', 'properties.code_insee']);
  let t = performance.now();
  const load = await db.bulkLoad(C);
  for (let start = 0; start < n; start += 10_000) {
    const docs: Doc[] = [];
    for (let i = start; i < Math.min(n, start + 10_000); i++) docs.push(element(i) as Doc);
    await load.add(docs);
  }
  await load.commit();
  await db.close();
  const loadMs = Math.round(performance.now() - t);
  const bytes = await sizeOf('src');
  log(`${n} éléments chargés en ${loadMs} ms, ${bytes} octets`);

  t = performance.now();
  const copied = await NeuroneDB.copy('src', 'copie');
  const copyMs = Math.round(performance.now() - t);
  log(`copie brute : ${copyMs} ms (${copied.files} fichiers, ${copied.bytes} octets)`);
  await NeuroneDB.delete('copie');

  let ticks = 0;
  let last = { done: 0, total: 0 };
  let firstTickMs: number | null = null;
  t = performance.now();
  const report = await NeuroneDB.recover('src', 'dst', {
    key: KEY,
    onProgress: (p) => {
      ticks++;
      firstTickMs ??= Math.round(performance.now() - t);
      last = { done: p.done, total: p.total };
    },
  });
  const recoverMs = Math.round(performance.now() - t);
  const r = report.collections[C]!;
  log(`récupération : ${recoverMs} ms, ${r.recovered} recopiés, ${ticks} avancements (premier à ${firstTickMs} ms, dernier ${last.done} / ${last.total})`);
  await NeuroneDB.delete('src');
  await NeuroneDB.delete('dst');
  return {
    elements: n, loadMs, bytes, copyMs, copyFiles: copied.files, copyBytes: copied.bytes,
    recoverMs, recovered: r.recovered, lost: r.lost, docsPerSecond: Math.round(r.recovered / (recoverMs / 1000)),
    progress: { ticks, firstTickMs, last },
  };
}

run().then(
  (result) => (window.__recoverResult = { ok: true, result }),
  (err: Error) => {
    log(`erreur : ${err.message}`);
    window.__recoverResult = { ok: false, message: err.message, stack: err.stack };
  },
);
