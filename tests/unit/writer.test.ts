import { describe, expect, it } from 'vitest';
import { openFile } from '../../src/crypto/blocks';
import { CHECKSUM } from '../../src/crypto/cipher';
import { KeyRing } from '../../src/crypto/keys';
import { MemoryDir } from '../../src/storage/fs';
import { StreamWriter } from '../../src/storage/writer';

const B = 256;
const data = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 13 + 1) & 0xff);

describe('StreamWriter', () => {
  it('scellé en flux : relu par openFile, pour toutes les tailles et tous les découpages', async () => {
    const { ring } = await KeyRing.create(Uint8Array.from({ length: 32 }, (_, i) => i));
    const dir = new MemoryDir();
    for (const n of [0, 1, B - 1, B, B + 1, 3 * B, 3 * B + 5]) {
      for (const step of [1, 7, B, 1000]) {
        const plain = data(n);
        const w = await StreamWriter.create(dir, ring, B, `f${n}-${step}`);
        for (let p = 0; p < n; p += step) await w.write(plain.subarray(p, Math.min(n, p + step)));
        await w.close();
        expect(w.bytes).toBe(n);
        const sealed = dir.bytes(`f${n}-${step}`);
        expect(await openFile(await ring.cipher(`f${n}-${step}`), `f${n}-${step}`, sealed, B)).toEqual(plain);
      }
    }
  });

  it('sans clé : le clair par blocs, chacun suivi de son CRC-32', async () => {
    const dir = new MemoryDir();
    const plain = data(70_000);
    const w = await StreamWriter.create(dir, null, B, 'p');
    for (let p = 0; p < plain.length; p += 9999) await w.write(plain.subarray(p, p + 9999));
    await w.close();
    const raw = dir.bytes('p');
    expect(raw.length).toBe(plain.length + 4 * Math.ceil(plain.length / B));
    expect(raw.subarray(0, B)).toEqual(plain.subarray(0, B)); // en clair : rien n'est chiffré
    expect(await openFile(CHECKSUM, 'p', raw, B)).toEqual(plain);
  });
});
