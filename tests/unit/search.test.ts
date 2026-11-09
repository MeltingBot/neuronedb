// Recherche plein texte (search) contre le modèle logique : mots, débuts de mots, accents et
// majuscules, tableaux de textes, pagination, à travers tout le cycle de vie.

import { describe, expect, it } from 'vitest';
import { createRng, randInt } from '../../generator/rng';
import { Engine, type Doc, type EngineOptions } from '../../src/engine';
import { tokenize } from '../../src/indexes/fulltext/tokenize';
import { MemoryDir } from '../../src/storage/fs';

const KEY = Uint8Array.from({ length: 32 }, (_, i) => (i * 31 + 2) & 0xff);
const WORDS = ['Dupont', 'Durand', 'société', 'Société', 'véhicule', 'Vehicule', 'rendez-vous', 'Marseille', 'livraison', 'Ötzi', 'nuit', 'dépôt', 'dupe'];

function doc(rng: () => number, id: string): Doc {
  const pick = () => WORDS[randInt(rng, WORDS.length)]!;
  const d: Doc = { id, label: `${pick()} ${pick()}` };
  if (randInt(rng, 2) === 0) d.notes = `Note : ${pick()}, ${pick()} et ${pick()}.`;
  if (randInt(rng, 3) === 0) d.alias = [pick(), pick()];
  return d;
}

function modelSearch(model: Map<string, Doc>, text: string, prefix = true): string[] {
  const terms = tokenize(text);
  if (terms.length === 0) return [];
  const last = terms[terms.length - 1]!;
  const pre = prefix && last.length >= 2;
  const exact = pre ? terms.slice(0, -1) : terms;
  return [...model.values()]
    .filter((d) => {
      const words = tokenize([d.label, d.notes, ...((d.alias as string[] | undefined) ?? [])].filter((x) => typeof x === 'string').join(' '));
      return exact.every((t) => words.includes(t)) && (!pre || words.some((w) => w.startsWith(last)));
    })
    .map((d) => d.id)
    .sort();
}

async function searchAll(db: Engine, text: string, limit: number, prefix = true): Promise<string[]> {
  const out: string[] = [];
  let after: string | null = null;
  do {
    const page: { docs: Doc[]; next: string | null } = await db.search('c', 'texte', text, { limit, after, prefix });
    out.push(...page.docs.map((d) => d.id));
    after = page.next;
  } while (after !== null);
  return out;
}

async function expectModel(db: Engine, model: Map<string, Doc>): Promise<void> {
  const queries: [string, boolean][] = [
    ['dupont', true],
    ['SOCIETE', true],
    ['véhicule marseille', true],
    ['du', true], // début de mot : dupont, durand, dupe
    ['rendez vous', false],
    ['ötzi', false],
    ['dep', true], // dépôt, sans accent
    ['inconnu', true],
    ['   ', true],
  ];
  for (const [q, prefix] of queries) {
    // Ordre : par id, ou par (mot, id) quand le début de mot mène ; un document peut alors ressortir d'une page à l'autre.
    const got = await searchAll(db, q, 7, prefix);
    expect([...new Set(got)].sort(), `« ${q} »`).toEqual(modelSearch(model, q, prefix));
  }
}

describe('search', () => {
  for (const key of [null, KEY]) {
    it(`${key === null ? 'en clair' : 'chiffré'} : identique au modèle à travers tout le cycle de vie`, async () => {
      const rng = createRng('search', key === null ? 'clair' : 'clé');
      const dir = new MemoryDir();
      const opts: EngineOptions = { key, blockBytes: 256, cacheBytes: 16_384, deltaMaxRows: 80, maxSegments: 3, bulkChunkDocs: 250 };
      let db = await Engine.open(dir, opts);
      await db.ensureCollection('c');
      await db.ensureTextIndex('c', 'texte', ['label', 'notes', 'alias']);
      const model = new Map<string, Doc>();
      const base = Array.from({ length: 700 }, (_, i) => doc(rng, `d${String((i * 37) % 700).padStart(3, '0')}-${i}`));
      const l = await db.bulkLoad('c');
      await l.add(base);
      await l.commit();
      for (const d of base) model.set(d.id, d);
      await expectModel(db, model);
      let fresh = 0;
      for (let round = 0; round < 6; round++) {
        const ids = [...model.keys()];
        const puts = [...Array.from({ length: 40 }, () => doc(rng, `n${fresh++}`)), ...Array.from({ length: 30 }, () => doc(rng, ids[randInt(rng, ids.length)]!))];
        await db.putMany('c', puts);
        for (const d of puts) model.set(d.id, d);
        const now = [...model.keys()];
        const dels = Array.from({ length: 20 }, () => now[randInt(rng, now.length)]!);
        await db.deleteMany('c', dels);
        for (const id of dels) model.delete(id);
        await expectModel(db, model);
        if (round % 2 === 1) {
          db.close();
          db = await Engine.open(dir, opts);
          await expectModel(db, model);
        }
      }
      await db.compact('c');
      await expectModel(db, model);
      db.close();
    }, 60_000); // blocs de 256 octets et petit cache : beaucoup de déchiffrements
  }

  it('déclaration : index déclaré après les données ; erreurs', async () => {
    const db = await Engine.open(new MemoryDir());
    await db.putMany('c', [{ id: 'a', label: 'Émilie Dupont' }, { id: 'b', label: 'Zoé' }]);
    await db.flush();
    await db.ensureTextIndex('c', 'texte', ['label']);
    expect((await db.search('c', 'texte', 'emilie')).docs.map((d) => d.id)).toEqual(['a']);
    await expect(db.ensureTextIndex('c', 'texte', ['autre'])).rejects.toMatchObject({ code: 'INVALID' });
    await expect(db.ensureTextIndex('c', 'x', [])).rejects.toMatchObject({ code: 'INVALID' });
    await expect(db.search('c', 'absent', 'a')).rejects.toMatchObject({ code: 'INVALID' });
    // Un mot très fréquent : lu en flux, page par page (jamais de refus), dans l'ordre des ids.
    await db.putMany('c', Array.from({ length: 50 }, (_, i) => ({ id: `f${String(i).padStart(2, '0')}`, label: 'fréquent rare' + (i < 3 ? ' unique' : '') })));
    await db.flush();
    const p1 = await db.search('c', 'texte', 'frequent', { limit: 20, prefix: false });
    expect(p1.docs.map((d) => d.id)).toEqual(Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, '0')}`));
    const p2 = await db.search('c', 'texte', 'frequent', { limit: 40, prefix: false, after: p1.next });
    expect(p2.docs).toHaveLength(30);
    expect(p2.next).toBeNull();
    expect((await db.search('c', 'texte', 'frequent unique', { prefix: false })).docs.map((d) => d.id)).toEqual(['f00', 'f01', 'f02']); // le plus rare mène
    db.close();
  });
  it('dropIndex retire un index plein texte ; redéclaré sur d\'autres champs, il répond sur eux, segments et delta, après réouverture', async () => {
    const dir = new MemoryDir();
    let db = await Engine.open(dir, { deltaMaxRows: 1000 });
    await db.ensureCollection('c');
    await db.ensureTextIndex('c', 'texte', ['label']);
    await db.putMany('c', [{ id: 'a', label: 'Site A', p: { commune: 'Vendat' } }, { id: 'b', label: 'Site B', p: { commune: 'Rennes' } }]);
    await db.flush();
    await db.putMany('c', [{ id: 'c', label: 'Site C', p: { commune: 'Vendat' } }]);
    expect((await db.search('c', 'texte', 'vendat')).docs).toEqual([]);
    await expect(db.ensureTextIndex('c', 'texte', ['label', 'p.commune'])).rejects.toMatchObject({ code: 'INVALID' });
    const before = (await dir.list()).length;
    expect(await db.dropIndex('c', 'texte', { kind: 'text' })).toBe(true);
    expect(await db.dropIndex('c', 'texte', { kind: 'text' })).toBe(false);
    expect((await dir.list()).length).toBeLessThan(before);
    await expect(db.search('c', 'texte', 'site')).rejects.toMatchObject({ code: 'INVALID' });
    await db.ensureTextIndex('c', 'texte', ['label', 'p.commune']);
    expect((await db.search('c', 'texte', 'vendat')).docs.map((d) => d.id)).toEqual(['a', 'c']);
    expect((await db.search('c', 'texte', 'site b')).docs.map((d) => d.id)).toEqual(['b']);
    db.close();
    db = await Engine.open(dir);
    expect((await db.search('c', 'texte', 'vend')).docs.map((d) => d.id)).toEqual(['a', 'c']);
    db.close();
  });
});
