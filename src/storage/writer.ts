// Écriture d'un fichier en flux, scellé bloc par bloc (format 2 des blocs : drapeau « dernier bloc »,
// sans connaître la taille à l'avance). Même disposition qu'un fichier scellé d'un coup par
// `sealFile` : il se relit par le cache de blocs. Sans clé, le clair est écrit tel quel.

import { blockAadFinal } from '../crypto/blocks';
import type { BlockCipher } from '../crypto/cipher';
import type { KeyRing } from '../crypto/keys';
import type { Dir, SyncFile } from './fs';

const bytesOf = (v: ArrayBufferView) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);

export class StreamWriter {
  private buf: Uint8Array;
  private fill = 0;
  private index = 0;
  private at = 0;
  private plainBytes = 0;
  private closed = false;

  private constructor(
    private readonly file: SyncFile,
    readonly name: string,
    private readonly cipher: BlockCipher | null,
    private readonly blockBytes: number,
  ) {
    this.buf = new Uint8Array(cipher === null ? Math.min(blockBytes, 1 << 16) : blockBytes);
  }

  static async create(dir: Dir, ring: KeyRing | null, blockBytes: number, name: string): Promise<StreamWriter> {
    const file = await dir.open(name, true);
    file.truncate(0);
    return new StreamWriter(file, name, ring === null ? null : await ring.cipher(name), blockBytes);
  }

  /** Octets de clair écrits jusqu'ici. */
  get bytes(): number {
    return this.plainBytes;
  }

  async write(data: Uint8Array): Promise<void> {
    let p = 0;
    while (p < data.length) {
      // Bloc plein et données encore à écrire : ce n'est pas le dernier bloc.
      if (this.fill === this.buf.length) await this.emit(false);
      const n = Math.min(data.length - p, this.buf.length - this.fill);
      this.buf.set(data.subarray(p, p + n), this.fill);
      this.fill += n;
      p += n;
    }
    this.plainBytes += data.length;
  }

  writeView(v: ArrayBufferView): Promise<void> {
    return this.write(bytesOf(v));
  }

  private async emit(final: boolean): Promise<void> {
    const plain = this.buf.subarray(0, this.fill);
    const out = this.cipher === null ? plain : await this.cipher.seal(plain, blockAadFinal(this.name, this.index, final));
    let w = 0;
    while (w < out.length) w += this.file.write(out.subarray(w), this.at + w);
    this.at += out.length;
    this.index++;
    this.fill = 0;
  }

  /** Scelle le dernier bloc (vide si le fichier l'est), force l'écriture et ferme. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.cipher !== null || this.fill > 0) await this.emit(true);
      this.buf.fill(0);
      this.file.flush();
    } finally {
      this.file.close();
    }
  }

  /** Ferme sans finir (abandon) : le fichier, incomplet, est supprimé par l'appelant. */
  abort(): void {
    if (this.closed) return;
    this.closed = true;
    this.buf.fill(0);
    this.file.close();
  }
}
