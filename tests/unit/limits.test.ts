// Limites du format : offsets 64 bits des blocs de chaînes, plafond de lignes par segment, lots du
// chargement en masse bornés en octets, version du format, et codes d'erreur (CORRUPT pour une donnée
// lue et refusée, INTERNAL pour une erreur du moteur).

import { describe, expect, it, vi } from 'vitest';
import { openFile, sealFile } from '../../src/crypto/blocks';
import { CHECKSUM } from '../../src/crypto/cipher';
import { DEFAULT_SEGMENT_BLOCK_BYTES as BB, Engine } from '../../src/engine';
import { NeuroneDBError, toShape } from '../../src/errors';
import { MemoryDir } from '../../src/storage/fs';
import { checkOffsets, checkRows, MAX_ROWS, OFFSET_BYTES, type SegmentMeta } from '../../src/storage/segment';

/** Segments publiés d'une collection (lecture interne, pour altérer leurs fichiers). */
const segmentsOf = (db: Engine, c: string) => (db as unknown as { body: { collections: Record<string, { segments: SegmentMeta[] }> } }).body.collections[c]!.segments;

describe('Limites du format', () => {
  it('offsets : entiers au-delà de 4 Gio acceptés, valeurs incohérentes refusées (CORRUPT)', () => {
    const big = 2 ** 32 + 17;
    expect(() => checkOffsets(Float64Array.of(0, 2 ** 32 - 1, big), big)).not.toThrow();
    for (const bad of [Float64Array.of(0, 5, 3), Float64Array.of(0, 1.5), Float64Array.of(0, NaN), Float64Array.of(-1, 2), Float64Array.of(0, 11)]) {
      expect(() => checkOffsets(bad, 10)).toThrow(expect.objectContaining({ code: 'CORRUPT' }));
    }
    expect(() => checkOffsets(Float64Array.of(4, 6, 0, 2), 10, true)).not.toThrow(); // paires : chacune croissante
    expect(() => checkOffsets(Float64Array.of(6, 4), 10, true)).toThrow(expect.objectContaining({ code: 'CORRUPT' }));
  });

  it('plafond de lignes par segment : refus typé avant toute écriture', () => {
    expect(() => checkRows(MAX_ROWS, MAX_ROWS)).not.toThrow();
    expect(() => checkRows(MAX_ROWS + 1, 0)).toThrow(expect.objectContaining({ code: 'INVALID' }));
    expect(() => checkRows(0, MAX_ROWS + 1)).toThrow(expect.objectContaining({ code: 'INVALID' }));
    expect(2 * MAX_ROWS).toBeLessThan(0xffffffff); // entrées du CSR et sentinelle de la compaction en u32
  });

  it('chargement en masse : un lot de gros documents est coupé selon son volume', async () => {
    const db = await Engine.open(new MemoryDir(), { bulkChunkDocs: 1000, bulkChunkBytes: 10_000 });
    const compact = vi.spyOn(db, 'compact');
    const l = await db.bulkLoad('c');
    const docs = Array.from({ length: 30 }, (_, i) => ({ id: `d${String(i).padStart(2, '0')}`, texte: 'x'.repeat(1000) }));
    await l.add(docs);
    const r = await l.commit();
    expect(compact).toHaveBeenCalledTimes(1); // plusieurs lots, réunis à la validation
    expect(r).toMatchObject({ docs: 30, segments: 1 });
    expect((await db.getMany('c', ['d00', 'd29'])).map((d) => d?.texte)).toEqual(['x'.repeat(1000), 'x'.repeat(1000)]);
    db.close();
  });

  it('offsets altérés (CRC recalculé) : le décodeur rend CORRUPT, jamais un résultat faux', async () => {
    const dir = new MemoryDir();
    const db = await Engine.open(dir);
    const l = await db.bulkLoad('c');
    await l.add(Array.from({ length: 100 }, (_, i) => ({ id: `d${String(i).padStart(3, '0')}`, n: i })));
    await l.commit();
    const files = segmentsOf(db, 'c')[0]!.files;
    const name = files.bodyOffsets;
    const clean = new Uint8Array(dir.bytes(name));
    const plain = await openFile(CHECKSUM, name, clean, BB);
    expect(plain.length).toBe(101 * OFFSET_BYTES);
    const forged = new Float64Array(plain.buffer.slice(0));
    for (const [at, v] of [
      [5, 2 ** 40], // au-delà du fichier
      [5, 0.5], // pas un entier
      [6, 1], // décroissant
    ] as const) {
      const f = Float64Array.from(forged);
      f[at] = v;
      dir.store(name, await sealFile(CHECKSUM, name, new Uint8Array(f.buffer), BB)); // bloc valide, valeur fausse
      const fresh = await Engine.open(dir); // cache vide : l'offset altéré est relu
      await expect(fresh.get('c', 'd005')).rejects.toMatchObject({ code: 'CORRUPT' });
      fresh.close();
    }
    dir.store(name, clean);
    const again = await Engine.open(dir);
    expect(await again.get('c', 'd005')).toEqual({ id: 'd005', n: 5 });
    again.close();
    db.close();
  });

  it('sans clé : un octet altéré dans un corps, un fichier tronqué ou échangé, CORRUPT (plus de résultat faux en silence)', async () => {
    const dir = new MemoryDir();
    const db = await Engine.open(dir);
    const l = await db.bulkLoad('c');
    await l.add(Array.from({ length: 50 }, (_, i) => ({ id: `d${String(i).padStart(2, '0')}`, nom: `Dupont ${i}` })));
    await l.commit();
    const files = segmentsOf(db, 'c')[0]!.files;
    db.close();
    const body = new Uint8Array(dir.bytes(files.bodyBytes));
    const at = new TextDecoder().decode(body).indexOf('Dupont 7"');
    expect(at).toBeGreaterThan(0);
    const cases: [string, Uint8Array][] = [
      [files.bodyBytes, Uint8Array.from(body, (b, i) => (i === at + 7 ? b ^ 0x01 : b))], // « 7 » devient « 6 »
      [files.bodyBytes, body.subarray(0, body.length - 1)],
      [files.bodyBytes, dir.bytes(files.docBytes)], // contenu d'un autre fichier
    ];
    for (const [name, bytes] of cases) {
      dir.store(name, bytes);
      try {
        const fresh = await Engine.open(dir);
        await expect(fresh.get('c', 'd07')).rejects.toMatchObject({ code: 'CORRUPT' });
        fresh.close();
      } catch (err) {
        expect(err).toMatchObject({ code: 'CORRUPT' }); // refusé dès l'ouverture (taille incohérente)
      }
      dir.store(name, body);
    }
    const again = await Engine.open(dir);
    expect(await again.get('c', 'd07')).toEqual({ id: 'd07', nom: 'Dupont 7' });
    again.close();
  });

  it("collection d'arêtes entièrement supprimée, compactée puis rouverte : la base reste lisible", async () => {
    const dir = new MemoryDir();
    let db = await Engine.open(dir);
    await db.ensureCollection('liens', { edges: { from: 'a', to: 'b', at: 't' } });
    await db.putMany('liens', [{ id: 'x', a: 'n1', b: 'n2', t: 5 }, { id: 'y', a: 'n2', b: 'n3' }]);
    await db.flush();
    await db.deleteMany('liens', ['x', 'y']);
    await db.flush();
    await db.compact('liens');
    db.close();
    db = await Engine.open(dir); // description du segment vide valide (bornes finies)
    expect(await db.getMany('liens', ['x', 'y'])).toEqual([null, null]);
    expect(await db.adjacent('liens', ['n1', 'n2'])).toEqual([]);
    db.close();
  });

  it('formats 1 (offsets u32) et 2 (sans CRC en clair) : refusés, FORMAT', async () => {
    const dir = new MemoryDir();
    (await Engine.open(dir)).close();
    const slots = (await dir.list()).filter((n) => n.startsWith('manifest-'));
    const saved = slots.map((n) => new Uint8Array(dir.bytes(n)));
    for (const old of [1, 2]) {
      slots.forEach((n, i) => dir.store(n, new TextEncoder().encode(new TextDecoder().decode(saved[i]).replace('"formatVersion":3', `"formatVersion":${old}`))));
      await expect(Engine.open(dir)).rejects.toMatchObject({ code: 'FORMAT' });
    }
  });

  it('exception brute du moteur : INTERNAL (pas INVALID, ni CORRUPT), message gardé', () => {
    expect(toShape(new TypeError('x is undefined'))).toEqual({ name: 'NeuroneDBError', code: 'INTERNAL', message: 'TypeError: x is undefined' });
    expect(toShape(new NeuroneDBError('CORRUPT', 'bloc refusé')).code).toBe('CORRUPT');
  });
});
