// Migration du format, à partir des bases figées de tests/fixtures/format-<n>/ (octets écrits par un
// moteur de ce format, jamais régénérés) : relecture, refus sans accord, étapes, crash, copie brute.

import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openFile, sealFile } from '../../src/crypto/blocks';
import { fileCipher } from '../../src/crypto/keys';
import { Engine, type EngineOptions } from '../../src/engine';
import { fromShape, toShape, NeuroneDBError } from '../../src/errors';
import { copyBase } from '../../src/storage/copy';
import { MemoryDir } from '../../src/storage/fs';
import { FORMAT_VERSION, Manifest } from '../../src/storage/manifest';
import type { Migration } from '../../src/storage/migrations';
import { indexFileNames, opaqueName, type SegmentMeta } from '../../src/storage/segment';
import { FIXTURE_KEY, FIXTURE_OPTS, queryAll } from '../fixtures/base';

const FIXTURES = resolve(import.meta.dirname, '../fixtures');

async function fixture(format: number, variant: 'clair' | 'cle'): Promise<MemoryDir> {
  const dir = new MemoryDir();
  const from = join(FIXTURES, `format-${format}`, variant);
  for (const name of await readdir(from)) dir.store(name, new Uint8Array(await readFile(join(from, name))));
  return dir;
}

const expected = async (format: number) => JSON.parse(await readFile(join(FIXTURES, `format-${format}`, 'expected.json'), 'utf8')) as Record<string, unknown>;

interface Body {
  blockBytes: number;
  journal: string | null;
  collections: Record<string, { segments: SegmentMeta[] }>;
}

/** Fichiers que le corps du manifeste désigne (plus les deux emplacements du manifeste). */
function referenced(body: Body): Set<string> {
  const live = new Set(['manifest-0', 'manifest-1']);
  if (body.journal !== null) live.add(body.journal);
  for (const c of Object.values(body.collections)) {
    for (const s of c.segments) {
      for (const f of Object.values(s.files)) live.add(f);
      for (const i of Object.values(s.indexes ?? {})) for (const f of indexFileNames(i)) live.add(f);
    }
  }
  return live;
}

/** Étape factice de `from` à `from + 1` : réécrit le fichier des masques de chaque segment sous un nouveau nom. */
function rewriteMasks(from: number, opts: { failAfter?: number } = {}): Migration {
  return {
    from,
    describe: 'fichier des masques réécrit sous un nouveau nom',
    async run(raw, { dir, ring }) {
      const body = structuredClone(raw) as Body;
      let written = 0;
      for (const c of Object.values(body.collections)) {
        for (const s of c.segments) {
          if (opts.failAfter !== undefined && written === opts.failAfter) throw new Error('panne simulée pendant la migration');
          const old = s.files.masks;
          const plain = await openFile(await fileCipher(ring, old), old, (dir as MemoryDir).bytes(old), body.blockBytes);
          const name = opaqueName();
          const f = await dir.open(name, true);
          f.write(await sealFile(await fileCipher(ring, name), name, plain, body.blockBytes), 0);
          f.flush();
          f.close();
          s.files.masks = name;
          written++;
        }
      }
      return body;
    },
  };
}

const at = (current: number, migrations: Migration[], extra: EngineOptions = {}): EngineOptions => ({ ...FIXTURE_OPTS, ...extra, formats: { current, migrations } });

describe('Format et migrations', () => {
  for (const variant of ['clair', 'cle'] as const) {
    const key = variant === 'cle' ? FIXTURE_KEY : null;

    it(`${variant} : la base figée au format ${FORMAT_VERSION} se relit à l'identique, et reste inscriptible`, async () => {
      const dir = await fixture(FORMAT_VERSION, variant);
      const db = await Engine.open(dir, { ...FIXTURE_OPTS, key });
      expect(await queryAll(db)).toEqual(await expected(FORMAT_VERSION));
      await db.putMany('fiches', [{ id: 'nouvelle', nom: 'Émilie' }]);
      await db.flush();
      await db.compact('fiches');
      expect(await db.get('fiches', 'nouvelle')).toEqual({ id: 'nouvelle', nom: 'Émilie' });
      db.close();
    });

    it(`${variant} : sans accord, refus (FORMAT, upgradable) et base intacte ; avec accord, migrée et identique`, async () => {
      const dir = await fixture(3, variant);
      const before = new Map((await dir.list()).map((n) => [n, new Uint8Array(dir.bytes(n))]));
      const steps = [rewriteMasks(3)];
      await expect(Engine.open(dir, at(4, steps, { key }))).rejects.toMatchObject({ code: 'FORMAT', info: { found: 3, current: 4, upgradable: true } });
      expect(new Map((await dir.list()).map((n) => [n, dir.bytes(n)]))).toEqual(before); // rien n'a été écrit

      const db = await Engine.open(dir, at(4, steps, { key, upgrade: true }));
      expect(await queryAll(db)).toEqual(await expected(3));
      db.close();
      const m = (await Manifest.open<Body>(dir, key, 4))!;
      expect(m.formatVersion).toBe(4);
      expect(new Set(await dir.list())).toEqual(referenced(m.body)); // anciens fichiers des masques supprimés
      // Rouverte au format 4 sans accord (rien à migrer) ; refusée par un moteur du format 3.
      const again = await Engine.open(dir, at(4, steps, { key }));
      expect(await queryAll(again)).toEqual(await expected(3));
      again.close();
      await expect(Engine.open(dir, { ...FIXTURE_OPTS, key })).rejects.toMatchObject({ code: 'FORMAT', info: { found: 4, current: 3, upgradable: false } });
    });
  }

  it('panne pendant une étape : la base reste au format de départ, encore migrable, sans fichier en trop', async () => {
    const dir = await fixture(3, 'clair');
    await expect(Engine.open(dir, at(4, [rewriteMasks(3, { failAfter: 2 })], { upgrade: true }))).rejects.toThrow(/panne simulée/);
    expect((await Manifest.open<Body>(dir, null, 4))!.formatVersion).toBe(3);
    await expect(Engine.open(dir, at(4, [rewriteMasks(3)]))).rejects.toMatchObject({ code: 'FORMAT', info: { upgradable: true } });
    const db = await Engine.open(dir, at(4, [rewriteMasks(3)], { upgrade: true }));
    expect(await queryAll(db)).toEqual(await expected(3));
    db.close();
    const m = (await Manifest.open<Body>(dir, null, 4))!;
    expect(new Set(await dir.list())).toEqual(referenced(m.body)); // fichiers de l'étape interrompue purgés
  });

  it('deux étapes, panne entre elles : la migration reprend de la version intermédiaire', async () => {
    const dir = await fixture(3, 'cle');
    const key = FIXTURE_KEY;
    await expect(Engine.open(dir, at(5, [rewriteMasks(3), rewriteMasks(4, { failAfter: 1 })], { key, upgrade: true }))).rejects.toThrow(/panne simulée/);
    expect((await Manifest.open<Body>(dir, key, 5))!.formatVersion).toBe(4);
    await expect(Engine.open(dir, at(5, [rewriteMasks(3), rewriteMasks(4)], { key }))).rejects.toMatchObject({ code: 'FORMAT', info: { found: 4, current: 5, upgradable: true } });
    const db = await Engine.open(dir, at(5, [rewriteMasks(3), rewriteMasks(4)], { key, upgrade: true }));
    expect(await queryAll(db)).toEqual(await expected(3));
    db.close();
    expect((await Manifest.open<Body>(dir, key, 5))!.formatVersion).toBe(5);
  });

  it('étape manquante : FORMAT, sans migration possible', async () => {
    const dir = await fixture(3, 'clair');
    await expect(Engine.open(dir, at(5, [rewriteMasks(4)], { upgrade: true }))).rejects.toMatchObject({ code: 'FORMAT', info: { found: 3, current: 5, upgradable: false } });
  });

  it('copie brute (copyBase) : s’ouvre avec la même clé ; source absente ou cible existante refusées ; copie interrompue sans manifeste', async () => {
    const src = await fixture(3, 'cle');
    const copy = new MemoryDir();
    const r = await copyBase(src, copy);
    expect(r.files).toBe((await src.list()).length);
    const db = await Engine.open(copy, { ...FIXTURE_OPTS, key: FIXTURE_KEY });
    expect(await queryAll(db)).toEqual(await expected(3));
    db.close();
    await expect(copyBase(new MemoryDir(), new MemoryDir())).rejects.toMatchObject({ code: 'INVALID' });
    await expect(copyBase(src, copy)).rejects.toMatchObject({ code: 'INVALID' });
    // Panne d'écriture pendant la copie : rien ne reste de la cible.
    const cut = new MemoryDir();
    cut.writeBudget = 20_000;
    await expect(copyBase(src, cut)).rejects.toThrow();
    expect(await cut.list()).toEqual([]);
    // Restes d'une copie coupée sans nettoyage (sans manifeste) : la tentative suivante les remplace.
    cut.writeBudget = null;
    cut.store('reste', new Uint8Array(10));
    await copyBase(src, cut);
    expect(new Set(await cut.list())).toEqual(new Set(await src.list()));
    // Espace insuffisant : refus avant d'écrire.
    const small = new MemoryDir();
    await expect(copyBase(src, small, async () => 1000)).rejects.toMatchObject({ code: 'INVALID', message: expect.stringMatching(/espace insuffisant/) });
    expect(await small.list()).toEqual([]);
  });

  it('FORMAT et son détail traversent le Worker (forme sérialisée)', () => {
    const err = fromShape(toShape(new NeuroneDBError('FORMAT', 'migration requise', { found: 3, current: 4, upgradable: true })));
    expect(err).toMatchObject({ code: 'FORMAT', info: { found: 3, current: 4, upgradable: true } });
    expect(toShape(new NeuroneDBError('CORRUPT', 'x'))).not.toHaveProperty('info');
  });
});
