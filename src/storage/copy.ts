// Copie brute d'une base (`NeuroneDB.copy`) : ses fichiers, octet pour octet, quel que soit leur
// format. Aucune donnée associée ne lie le nom de la base (les blocs le sont à leur nom de fichier, le
// manifeste à son en-tête) : la copie s'ouvre sous un autre nom, avec la même clé. Sert à garder une
// base avant de la migrer. Le manifeste est copié en dernier : une copie interrompue n'en a pas, et
// n'est pas une base.

import { NeuroneDBError } from '../errors';
import { FileBusyError, type Dir } from './fs';

const SLOTS = new Set(['manifest-0', 'manifest-1']);
/** Octets copiés par lecture : la mémoire de la copie reste bornée, quelle que soit la taille des fichiers. */
const CHUNK = 4 * 2 ** 20;

export async function copyBase(src: Dir, dst: Dir): Promise<{ files: number; bytes: number }> {
  const names = await src.list();
  if (!names.some((n) => SLOTS.has(n))) throw new NeuroneDBError('INVALID', 'Copie : base source absente (aucun manifeste)');
  if ((await dst.list()).length > 0) throw new NeuroneDBError('INVALID', 'Copie : la base cible existe déjà');
  const ordered = [...names.filter((n) => !SLOTS.has(n)), ...names.filter((n) => SLOTS.has(n))];
  const buf = new Uint8Array(CHUNK);
  let bytes = 0;
  try {
    for (const name of ordered) {
      const from = await src.open(name, false);
      try {
        const to = await dst.open(name, true);
        try {
          to.truncate(0);
          const size = from.size();
          for (let at = 0; at < size; ) {
            const part = buf.subarray(0, Math.min(CHUNK, size - at));
            if (from.read(part, at) !== part.length) throw new NeuroneDBError('CORRUPT', `Copie : lecture courte de ${name}`);
            let w = 0;
            while (w < part.length) w += to.write(part.subarray(w), at + w);
            at += part.length;
          }
          to.flush();
          bytes += size;
        } finally {
          to.close();
        }
      } finally {
        from.close();
      }
    }
  } catch (err) {
    if (err instanceof FileBusyError) throw new NeuroneDBError('BUSY', `Copie : fichier ${err.message} encore pris`);
    throw err;
  } finally {
    buf.fill(0);
  }
  return { files: ordered.length, bytes };
}
