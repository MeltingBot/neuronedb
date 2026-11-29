// Ce que le client du thread principal partage avec le moteur, sans charger le moteur : constantes
// publiques et décodage de la forme compacte d'`adjacent`.

import type { EdgeFields } from './engine';

export const DEFAULT_EDGE_FIELDS: EdgeFields = { from: 'from', to: 'to', at: 'at' };

/** Nom de base valide : 1 à 128 caractères parmi [A-Za-z0-9._-], ni « . » ni « .. » (un répertoire OPFS). */
export function isBaseName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(name) && name !== '.' && name !== '..';
}

/** Plus grand écart à 1970 d'une date de JavaScript, en ms (± 100 000 000 jours). */
export const MAX_DATE = 8.64e15;

/**
 * Horodatage d'une arête sans date : au-delà de toute date de JavaScript (`MAX_DATE`). Une telle arête
 * n'apparaît que dans une fenêtre illimitée : elle est ignorée des requêtes temporelles.
 */
export const UNDATED = Number.MAX_SAFE_INTEGER;

export interface PackedAdjacent {
  counts: Uint32Array;
  neighbors: string[];
}

/** Paires (nœud demandé, voisin) à partir de la forme compacte. */
export function unpackAdjacent(ids: readonly string[], p: PackedAdjacent): [string, string][] {
  const out: [string, string][] = new Array(p.neighbors.length);
  let at = 0;
  for (let k = 0; k < ids.length; k++) for (let j = 0; j < p.counts[k]!; j++) out[at] = [ids[k]!, p.neighbors[at++]!];
  return out;
}

/** entriesOf : entrées par requête par défaut. */
export const ENTRIES_LIMIT = 10_000;
/** entriesOf : entrées rendues au plus par appel, toutes requêtes confondues ; au-delà, l'appel est refusé. */
export const ENTRIES_MAX = 1_000_000;
/** entriesOf : requêtes au plus par appel. */
export const ENTRIES_REQUESTS_MAX = 100_000;
