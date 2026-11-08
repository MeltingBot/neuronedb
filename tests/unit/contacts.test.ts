// contacts : les correspondants d'un nœud, avec le nombre d'arêtes et la première et la dernière date,
// égaux au comptage brut sur l'état courant (segments, delta, arêtes déplacées ou supprimées, arêtes
// sans date, fenêtres).

import { describe, expect, it } from 'vitest';
import { createRng, randInt } from '../../generator/rng';
import { DEFAULT_EDGE_FIELDS, Engine, type Doc } from '../../src/engine';
import { MemoryDir } from '../../src/storage/fs';

const KEY = Uint8Array.from({ length: 32 }, (_, i) => (i * 17 + 3) & 0xff);
type Contact = { id: string; count: number; first: number | null; last: number | null };

function brute(model: Map<string, Doc>, id: string, w: [number, number] | null): Contact[] {
  const per = new Map<string, { count: number; first: number; last: number }>();
  for (const d of model.values()) {
    const from = d.from as string;
    const to = d.to as string;
    if (from !== id && to !== id) continue;
    const at = d.at as number | undefined;
    if (w !== null && (at === undefined || at < w[0] || at > w[1])) continue;
    const add = (v: string) => {
      let s = per.get(v);
      if (s === undefined) per.set(v, (s = { count: 0, first: Infinity, last: -Infinity }));
      s.count++;
      if (at !== undefined) {
        s.first = Math.min(s.first, at);
        s.last = Math.max(s.last, at);
      }
    };
    if (from === id) add(to);
    else add(from); // une boucle (from = to = id) est une seule arête
  }
  return [...per]
    .map(([v, s]) => ({ id: v, count: s.count, first: Number.isFinite(s.first) ? s.first : null, last: Number.isFinite(s.last) ? s.last : null }))
    .sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

describe('contacts', () => {
  for (const key of [null, KEY]) {
    it(`${key === null ? 'en clair' : 'chiffré'} : égal au comptage brut, segments, delta, masques et fenêtres compris`, async () => {
      const rng = createRng('contacts', String(key === null));
      const db = await Engine.open(new MemoryDir(), { key, deltaMaxRows: 200, maxSegments: 3, cacheBytes: 1 << 20 });
      await db.ensureCollection('calls', { edges: DEFAULT_EDGE_FIELDS });
      const model = new Map<string, Doc>();
      const make = (id: string): Doc => {
        const d: Doc = { id, from: `n${randInt(rng, 12)}`, to: `n${randInt(rng, 12)}` };
        if (randInt(rng, 10) > 0) d.at = -5000 + randInt(rng, 10_000);
        return d;
      };
      for (let round = 0; round < 10; round++) {
        const docs = Array.from({ length: 150 }, () => make(`c${randInt(rng, 1500)}`));
        await db.putMany('calls', docs);
        for (const d of docs) model.set(d.id, d);
        const gone = Array.from({ length: 15 }, () => `c${randInt(rng, 1500)}`);
        await db.deleteMany('calls', gone);
        for (const id of gone) model.delete(id);
        for (const node of ['n0', 'n3', 'n11', 'absent']) {
          for (const w of [null, [-1000, 2000] as [number, number]]) {
            const got = await db.contacts('calls', node, w === null ? {} : { window: w });
            const want = brute(model, node, w);
            expect(got.total).toBe(want.length);
            expect(got.contacts).toEqual(want);
          }
        }
      }
      expect(db.stats().collections.calls!.segments).toBeGreaterThan(1);
      db.close();
    });
  }

  it('limite, refus', async () => {
    const db = await Engine.open(new MemoryDir());
    await db.ensureCollection('calls', { edges: DEFAULT_EDGE_FIELDS });
    await db.putMany('calls', Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, from: 'a', to: `b${i % 10}`, at: i })));
    const r = await db.contacts('calls', 'a', { limit: 3 });
    expect(r.total).toBe(10);
    expect(r.contacts.map((c) => c.count)).toEqual([3, 3, 3]);
    expect(r.contacts[0]).toEqual({ id: 'b0', count: 3, first: 0, last: 20 });
    await db.ensureCollection('docs');
    await expect(db.contacts('docs', 'a')).rejects.toMatchObject({ code: 'INVALID' });
    await expect(db.contacts('calls', 'a', { limit: 0 })).rejects.toMatchObject({ code: 'INVALID' });
    db.close();
  });
});
