// Fichier chiffré par blocs (BIGDATA.md §6) : le clair est découpé en blocs de taille fixe (le
// dernier peut être plus court), chacun scellé indépendamment. Un bloc se relit seul, sans
// déchiffrer le reste du fichier.
//
// Données associées de chaque bloc : version du format, id du fichier, index du bloc et drapeau
// « dernier bloc ». Un bloc déplacé, échangé entre fichiers ou réordonné est refusé (index, id) ; un
// fichier tronqué de blocs entiers aussi (son nouveau dernier bloc n'a pas été scellé comme dernier),
// de même qu'un fichier allongé (l'ancien dernier bloc l'a été). Le drapeau, à la place du nombre
// total de blocs (format 1), permet de sceller en flux, sans connaître la taille à l'avance.

import { DecryptError, type BlockCipher } from './cipher';

export const SEALED_FORMAT_VERSION = 2;
/** Taille de bloc par défaut : celle des segments du moteur (DESIGN, décision 2). */
export const DEFAULT_BLOCK_BYTES = 64 * 1024;

/** Taille de bloc des prototypes du banc (bench/engines), gardée pour que leurs résultats restent comparables. */
export const PROTOTYPE_BLOCK_BYTES = 256 * 1024;

const encoder = new TextEncoder();

/** Données associées du bloc `index` d'un fichier ; `final` : c'est son dernier bloc. */
export function blockAadFinal(fileId: string, index: number, final: boolean): Uint8Array {
  const id = encoder.encode(fileId);
  const aad = new Uint8Array(4 + 4 + id.length + 4 + 1);
  const v = new DataView(aad.buffer);
  v.setUint32(0, SEALED_FORMAT_VERSION, true);
  v.setUint32(4, id.length, true);
  aad.set(id, 8);
  v.setUint32(8 + id.length, index, true);
  aad[12 + id.length] = final ? 1 : 0;
  return aad;
}

/** Données associées du bloc `index` d'un fichier de `count` blocs. */
export function blockAad(fileId: string, index: number, count: number): Uint8Array {
  return blockAadFinal(fileId, index, index === count - 1);
}

export interface SealedLayout {
  blockBytes: number;
  overhead: number;
  /** Nombre de blocs et taille du clair, déduits de la taille du fichier scellé. */
  count: number;
  plainBytes: number;
}

export function sealedLayout(cipher: BlockCipher, blockBytes: number, sealedBytes: number): SealedLayout {
  const overhead = cipher.nonceBytes + cipher.tagBytes;
  const full = blockBytes + overhead;
  // Un fichier vide est scellé en un bloc vide, pour que sa longueur soit authentifiée aussi.
  const count = Math.max(1, Math.ceil(sealedBytes / full));
  const plainBytes = sealedBytes - count * overhead;
  if (plainBytes < 0 || sealedBytes - (count - 1) * full < overhead) throw new DecryptError('Taille de fichier scellé incohérente');
  return { blockBytes, overhead, count, plainBytes };
}

export async function sealFile(cipher: BlockCipher, fileId: string, plain: Uint8Array, blockBytes = DEFAULT_BLOCK_BYTES): Promise<Uint8Array> {
  const count = Math.max(1, Math.ceil(plain.length / blockBytes));
  const overhead = cipher.nonceBytes + cipher.tagBytes;
  const out = new Uint8Array(plain.length + count * overhead);
  for (let i = 0; i < count; i++) {
    const sealed = await cipher.seal(plain.subarray(i * blockBytes, Math.min(plain.length, (i + 1) * blockBytes)), blockAad(fileId, i, count));
    out.set(sealed, i * (blockBytes + overhead));
  }
  return out;
}

export async function openFile(cipher: BlockCipher, fileId: string, sealed: Uint8Array, blockBytes = DEFAULT_BLOCK_BYTES): Promise<Uint8Array> {
  const l = sealedLayout(cipher, blockBytes, sealed.length);
  const out = new Uint8Array(l.plainBytes);
  for (let i = 0; i < l.count; i++) {
    const from = i * (blockBytes + l.overhead);
    const plainLen = Math.min(blockBytes, l.plainBytes - i * blockBytes);
    await cipher.open(sealed.subarray(from, from + plainLen + l.overhead), blockAad(fileId, i, l.count), out.subarray(i * blockBytes, i * blockBytes + plainLen));
  }
  return out;
}

/** Position et longueur du bloc `i` dans le fichier scellé. */
export function blockRange(l: SealedLayout, i: number): { at: number; sealedLen: number; plainLen: number } {
  const plainLen = Math.min(l.blockBytes, l.plainBytes - i * l.blockBytes);
  return { at: i * (l.blockBytes + l.overhead), sealedLen: plainLen + l.overhead, plainLen };
}
