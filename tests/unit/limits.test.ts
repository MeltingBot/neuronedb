// Limites du format : offsets 64 bits des blocs de chaînes, plafond de lignes par segment, lots du
// chargement en masse bornés en octets, version du format, et codes d'erreur (CORRUPT pour une donnée
// lue et refusée, INTERNAL pour une erreur du moteur).

import { describe, expect, it, vi } from 'vitest';
import { Engine } from '../../src/engine';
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

  it('offsets altérés sur le disque : CORRUPT à la lecture, jamais un résultat faux', async () => {
    const dir = new MemoryDir();
    const db = await Engine.open(dir);
    const l = await db.bulkLoad('c');
    await l.add(Array.from({ length: 100 }, (_, i) => ({ id: `d${String(i).padStart(3, '0')}`, n: i })));
    await l.commit();
    const files = segmentsOf(db, 'c')[0]!.files;
    expect(dir.bytes(files.bodyOffsets).length).toBe(101 * OFFSET_BYTES);
    const clean = new Uint8Array(dir.bytes(files.bodyOffsets));
    const forged = new Float64Array(clean.buffer.slice(0));
    for (const [at, v] of [
      [5, 2 ** 40], // au-delà du fichier
      [5, 0.5], // pas un entier
      [6, 1], // décroissant
    ] as const) {
      const f = Float64Array.from(forged);
      f[at] = v;
      dir.store(files.bodyOffsets, new Uint8Array(f.buffer));
      const fresh = await Engine.open(dir); // cache vide : l'offset altéré est relu
      await expect(fresh.get('c', 'd005')).rejects.toMatchObject({ code: 'CORRUPT' });
      fresh.close();
    }
    dir.store(files.bodyOffsets, clean);
    const again = await Engine.open(dir);
    expect(await again.get('c', 'd005')).toEqual({ id: 'd005', n: 5 });
    again.close();
    db.close();
  });

  it('format 1 (offsets u32) : refusé, FORMAT', async () => {
    const dir = new MemoryDir();
    (await Engine.open(dir)).close();
    for (const slot of await dir.list()) {
      if (!slot.startsWith('manifest-')) continue;
      const text = new TextDecoder().decode(dir.bytes(slot));
      dir.store(slot, new TextEncoder().encode(text.replace('"formatVersion":2', '"formatVersion":1')));
    }
    await expect(Engine.open(dir)).rejects.toMatchObject({ code: 'FORMAT' });
  });

  it('exception brute du moteur : INTERNAL (pas INVALID, ni CORRUPT), message gardé', () => {
    expect(toShape(new TypeError('x is undefined'))).toEqual({ name: 'NeuroneDBError', code: 'INTERNAL', message: 'TypeError: x is undefined' });
    expect(toShape(new NeuroneDBError('CORRUPT', 'bloc refusé')).code).toBe('CORRUPT');
  });
});
