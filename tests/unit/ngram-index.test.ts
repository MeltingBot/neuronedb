// Index de morceaux de mots (ensureNgramIndex) : contains, starts, ends.
// - Une base avec ces index et une sans, mêmes écritures (segments, delta, retouches, suppressions,
//   compaction, réouverture) : requêtes aléatoires, mêmes ids que l'évaluation directe, page par page.
// - L'index est lu (espion), et sert seulement les pliages qu'il peut servir.
// - Trigrammes en points de code, marques de début et de fin.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRng, randInt, type Rng } from '../../generator/rng';
import { DEFAULT_EDGE_FIELDS, Engine, type Doc } from '../../src/engine';
import { compileQuery, matches, type QueryExpr } from '../../src/planner/query';
import { MemoryDir } from '../../src/storage/fs';
import { NgramIndex } from '../../src/storage/ngrams';
import { gramsNeeded, gramsOf } from '../../src/indexes/ngrams';

const WORDS = ['Émilie', 'emilie', 'ÉMILIE', 'Zoé', 'zoe', 'Martin', 'martin', 'Dupont', 'Ötzi', 'ab', 'a', '', '😀x😀', 'naïve', 'NAÏVE', '12', '777'];
const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[randInt(rng, xs.length)]!;

function randomDoc(rng: Rng, id: string): Doc {
  const d: Doc = { id };
  const text = () => Array.from({ length: 1 + randInt(rng, 3) }, () => pick(rng, WORDS)).join(pick(rng, [' ', '', '-']));
  if (randInt(rng, 6) > 0) d.label = randInt(rng, 8) === 0 ? (randInt(rng, 50) as never) : text();
  if (randInt(rng, 3) > 0) d.tags = Array.from({ length: randInt(rng, 3) }, text);
  if (randInt(rng, 4) === 0) d.alt = text();
  return d;
}

function randomLeaf(rng: Rng, model: Map<string, Doc>): QueryExpr {
  const fold = pick(rng, [undefined, undefined, 'case', 'all'] as const);
  const op = pick(rng, ['contains', 'contains', 'starts', 'ends'] as const);
  // Un morceau d'une valeur présente (long ou court), ou un texte quelconque
  const docs = [...model.values()];
  const source = docs.length > 0 && randInt(rng, 3) > 0 ? String(docs[randInt(rng, docs.length)]!.label ?? pick(rng, WORDS)) : pick(rng, WORDS);
  const cps = Array.from(source);
  const a = randInt(rng, cps.length + 1);
  const b = Math.min(cps.length, a + randInt(rng, 6));
  const value = op === 'starts' ? cps.slice(0, b - a).join('') : op === 'ends' ? cps.slice(cps.length - (b - a)).join('') : cps.slice(a, b).join('');
  switch (randInt(rng, 4)) {
    case 0:
      return { path: 'tags', op, value, ...(fold ? { fold } : {}) };
    case 1: // l'expression de l'index : texte, repli sur alt
      return { path: 'label', fallback: ['alt'], cast: 'text', op, value, ...(fold ? { fold } : {}) };
    default:
      return { path: 'label', op, value, ...(fold ? { fold } : {}) };
  }
}

function randomExpr(rng: Rng, model: Map<string, Doc>, depth: number): QueryExpr {
  const r = randInt(rng, 10);
  if (depth <= 0 || r < 5) return randomLeaf(rng, model);
  if (r < 7) return { and: Array.from({ length: 1 + randInt(rng, 3) }, () => randomExpr(rng, model, depth - 1)) };
  if (r < 9) return { or: Array.from({ length: 1 + randInt(rng, 3) }, () => randomExpr(rng, model, depth - 1)) };
  return { not: randomExpr(rng, model, depth - 1) };
}

async function all(db: Engine, e: QueryExpr, limit: number): Promise<string[]> {
  const out: string[] = [];
  for (let after: string | null = null; ; ) {
    const page: { ids: string[]; next: string | null } = await db.query('c', e, { limit, after });
    out.push(...page.ids);
    if ((after = page.next) === null) return out;
  }
}

async function declare(db: Engine): Promise<void> {
  await db.ensureNgramIndex('c', 'label', { fold: 'case' });
  await db.ensureNgramIndex('c', 'tags', { fold: true });
  await db.ensureNgramIndex('c', 'label', { fallback: ['alt'], cast: ['text'] });
}

afterEach(() => vi.restoreAllMocks());

describe('index de morceaux de mots', () => {
  it('trigrammes en points de code, bornés ; ceux exigés par chaque opération', () => {
    expect([...gramsOf('ab')].sort()).toEqual(['\u0002ab', 'ab\u0003'].sort());
    expect([...gramsOf('😀x😀')]).toEqual(['\u0002😀x', '😀x😀', 'x😀\u0003']);
    expect(gramsNeeded('contains', 'ab')).toBeNull();
    expect(gramsNeeded('contains', 'abc')).toEqual(['abc']);
    expect(gramsNeeded('starts', 'ab')).toEqual(['\u0002ab']);
    expect(gramsNeeded('ends', '77')).toEqual(['77\u0003']);
    expect(gramsNeeded('starts', 'a')).toBeNull();
  });

  it('avec ou sans index, page par page, à travers vidages, compactions et réouverture : les ids de l’évaluation directe', async () => {
    const rng = createRng('ngram', 'planner');
    const opts = { deltaMaxRows: 60, maxSegments: 3, cacheBytes: 1 << 20 };
    const dir = new MemoryDir();
    let indexed = await Engine.open(dir, opts);
    const plain = await Engine.open(new MemoryDir(), opts);
    await indexed.ensureCollection('c');
    await plain.ensureCollection('c');
    await indexed.ensureNgramIndex('c', 'label', { fold: 'case' }); // l'autre moitié sur des segments existants
    const spy = vi.spyOn(NgramIndex.prototype, 'positions');
    const model = new Map<string, Doc>();
    let used = 0;
    for (let round = 0; round < 8; round++) {
      if (round === 2) await declare(indexed);
      if (round === 5) {
        indexed.close();
        indexed = await Engine.open(dir, opts);
      }
      const docs = Array.from({ length: 80 }, () => randomDoc(rng, `d${String(randInt(rng, 300)).padStart(3, '0')}`));
      const gone = Array.from({ length: 8 }, () => `d${String(randInt(rng, 300)).padStart(3, '0')}`);
      // Un petit lot après le vidage : des documents restent dans le delta au moment des requêtes
      const late = Array.from({ length: 6 }, () => randomDoc(rng, `d${String(randInt(rng, 300)).padStart(3, '0')}`));
      for (const db of [indexed, plain]) {
        await db.putMany('c', docs);
        await db.deleteMany('c', gone);
        await db.putMany('c', late);
      }
      for (const d of docs) model.set(d.id, d);
      for (const id of gone) model.delete(id);
      for (const d of late) model.set(d.id, d);
      for (let k = 0; k < 50; k++) {
        const e = randomExpr(rng, model, 2);
        const want = [...model.values()].filter((d) => matches(d, compileQuery(e))).map((d) => d.id).sort();
        spy.mockClear();
        expect(await all(indexed, e, 1 + randInt(rng, 40)), JSON.stringify(e)).toEqual(want);
        used += spy.mock.calls.length;
        expect(await all(plain, e, 1000)).toEqual(want);
      }
    }
    expect(used).toBeGreaterThan(100);
    expect(indexed.stats().collections.c!.segments).toBeGreaterThan(1);
    indexed.close();
    plain.close();
  });

  it('sert les pliages qu’il peut servir ; un texte trop court ou une autre expression : relecture', async () => {
    const db = await Engine.open(new MemoryDir(), { deltaMaxRows: 10 });
    await db.ensureCollection('c');
    await db.ensureNgramIndex('c', 'label', { fold: 'case' });
    await db.putMany('c', [{ id: 'a', label: 'Émile Martin' }, { id: 'b', label: 'emile martin' }, { id: 'c', label: 'Zoé' }]);
    await db.flush();
    const spy = vi.spyOn(NgramIndex.prototype, 'positions');
    const cases: [QueryExpr, string[], boolean][] = [
      [{ path: 'label', op: 'contains', value: 'MARTIN', fold: 'case' }, ['a', 'b'], true],
      [{ path: 'label', op: 'contains', value: 'Émile' }, ['a'], true],
      [{ path: 'label', op: 'starts', value: 'ém', fold: 'case' }, ['a'], true],
      [{ path: 'label', op: 'ends', value: 'oé' }, ['c'], true],
      [{ path: 'label', op: 'contains', value: 'emile', fold: 'all' }, ['a', 'b'], false], // pliage que l'index ne sert pas
      [{ path: 'label', op: 'contains', value: 'ma' }, ['b'], false], // trop court
      [{ path: 'label', cast: 'text', op: 'contains', value: 'martin' }, ['b'], false], // autre expression
    ];
    for (const [e, want, viaIndex] of cases) {
      spy.mockClear();
      expect((await db.query('c', e)).ids.sort(), JSON.stringify(e)).toEqual(want);
      expect(spy.mock.calls.length > 0, JSON.stringify(e)).toBe(viaIndex);
    }
    db.close();
  });

  it('refuse une déclaration mal formée', async () => {
    const db = await Engine.open(new MemoryDir());
    await db.ensureCollection('c');
    await db.ensureCollection('e', { edges: DEFAULT_EDGE_FIELDS });
    await expect(db.ensureNgramIndex('c', '')).rejects.toMatchObject({ code: 'INVALID' });
    await expect(db.ensureNgramIndex('c', 'x', { fold: 'tout' as never })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(db.ensureNgramIndex('c', 'x', { keyed: 'k' } as never)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(db.ensureNgramIndex('e', 'from')).rejects.toMatchObject({ code: 'INVALID' });
    await db.ensureNgramIndex('c', 'x', { fold: true });
    await expect(db.ensureNgramIndex('c', 'x', { fold: 'case' })).rejects.toMatchObject({ code: 'INVALID' });
    db.close();
  });
});
