// Base de référence des tests de format : arêtes et documents, les quatre sortes d'index, plusieurs
// segments, masques (retouches et suppressions vidées) et un journal non vide. Sert à figer une base
// par format (tests/fixtures/format-<n>/, écrites par make-fixture.ts) et à vérifier qu'elle se relit.

import { createRng, randInt } from '../../generator/rng';
import { DEFAULT_EDGE_FIELDS, Engine, type Doc, type EngineOptions } from '../../src/engine';
import type { Dir } from '../../src/storage/fs';

export const FIXTURE_KEY = Uint8Array.from({ length: 32 }, (_, i) => (i * 53 + 3) & 0xff);
export const FIXTURE_OPTS: EngineOptions = { blockBytes: 1024, deltaMaxRows: 1000, maxSegments: 4 };
const T0 = 1_700_000_000_000;
const DAY = 86_400_000;

export async function buildBase(dir: Dir, key: Uint8Array | null, opts: EngineOptions = {}): Promise<void> {
  const rng = createRng('fixture', 'base');
  const db = await Engine.open(dir, { ...FIXTURE_OPTS, ...opts, key });
  await db.ensureCollection('liens', { edges: DEFAULT_EDGE_FIELDS });
  await db.ensureIndex('liens', 'type');
  await db.ensureIntervalIndex('liens', 'quand', { start: 'at' });
  const edge = (i: number): Doc => ({ id: `e${String(i).padStart(3, '0')}`, from: `n${randInt(rng, 25)}`, to: `n${randInt(rng, 25)}`, ...(i % 9 === 0 ? {} : { at: T0 + 1000 * randInt(rng, 300) }), type: ['appel', 'sms'][randInt(rng, 2)]! });
  const l = await db.bulkLoad('liens', { edges: DEFAULT_EDGE_FIELDS });
  await l.add([...Array.from({ length: 120 }, (_, i) => edge(i)), { id: 'e-1938', from: 'n1', to: 'n2', at: -1_000_000_000_000, type: 'appel' }, { id: 'e-2128', from: 'n2', to: 'n3', at: 5_000_000_000_000, type: 'sms' }]);
  await l.commit();
  await db.putMany('liens', Array.from({ length: 20 }, (_, i) => edge(5 * i)));
  await db.deleteMany('liens', ['e001', 'e002', 'e050']);
  await db.flush();
  await db.ensureCollection('fiches');
  await db.ensureIndex('fiches', 'nom', { fold: true });
  await db.ensurePointIndex('fiches', 'canevas', { x: 'pos.x', y: 'pos.y' });
  await db.ensureIntervalIndex('fiches', 'periode', { start: 'debut', end: 'fin' });
  await db.ensureTextIndex('fiches', 'texte', ['nom', 'notes']);
  const fiche = (i: number): Doc => ({
    id: `f${String(i).padStart(3, '0')}`,
    nom: ['Émilie Dupont', 'Zoé Durand', 'Société Marseille', 'Ötzi'][randInt(rng, 4)]!,
    notes: `relevé ${randInt(rng, 20)}, véhicule`,
    pos: { x: randInt(rng, 400) - 200, y: randInt(rng, 400) - 200 },
    ...(i % 7 === 0 ? {} : { debut: T0 + DAY * randInt(rng, 60), fin: T0 + DAY * (60 + randInt(rng, 60)) }),
    tags: ['a', 'b', 'c'].slice(0, 1 + randInt(rng, 3)),
  });
  await db.putMany('fiches', Array.from({ length: 80 }, (_, i) => fiche(i)));
  await db.flush();
  await db.putMany('fiches', [...Array.from({ length: 10 }, (_, i) => fiche(3 * i)), { id: 'sans-corps-utile', nom: 'X' }]); // dans le journal
  await db.deleteMany('fiches', ['f004']);
  db.close();
}

const ids = (docs: Doc[]) => docs.map((d) => d.id);

/** Résultats de toutes les requêtes publiques sur la base de référence (ordres non garantis triés). */
export async function queryAll(db: Engine): Promise<Record<string, unknown>> {
  return {
    get: await db.getMany('liens', ['e000', 'e001', 'e005', 'e009', 'e119', 'e-1938', 'e-2128', 'absent']),
    getFiches: await db.getMany('fiches', ['f000', 'f003', 'f004', 'f079', 'sans-corps-utile']),
    find: ids((await db.find('liens', { where: { type: 'sms' } })).docs),
    findFold: ids((await db.find('fiches', { where: { nom: 'emilie dupont' } })).docs),
    inWindow: ids((await db.inWindow('liens', 'quand', [T0 + 50_000, T0 + 150_000])).docs),
    avant1970: (await db.adjacent('liens', ['n1'], [-2e12, 0])).map((p) => p.join('>')).sort(),
    apres2106: ids((await db.inWindow('liens', 'quand', [4e12, 6e12])).docs),
    inWindowFiches: ids((await db.inWindow('fiches', 'periode', [T0 + DAY * 30, T0 + DAY * 40])).docs),
    inBox: ids((await db.inBox('fiches', 'canevas', { minX: -100, minY: -100, maxX: 100, maxY: 100 })).docs).sort(),
    search: ids((await db.search('fiches', 'texte', 'vehicule rel')).docs),
    adjacent: (await db.adjacent('liens', ['n1', 'n2'])).map((p) => p.join('>')).sort(),
    neighbors: (await db.neighbors('liens', 'n3', { depth: 2 })).sort(),
    path: await db.path('liens', 'n4', 'n20'),
  };
}
