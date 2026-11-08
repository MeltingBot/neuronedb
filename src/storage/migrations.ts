// Migrations du format (DESIGN, décision 14). Une base d'un format plus ancien ne s'ouvre qu'avec
// l'accord de l'hôte (`open({ upgrade: true })`) : sans lui, FORMAT avec `{ found, current, upgradable }`.
//
// Chaque étape passe la base de `from` à `from + 1` : elle lit l'ancien corps du manifeste, écrit les
// fichiers nouveaux dont elle a besoin (noms opaques neufs), et rend le nouveau corps ; le moteur le
// publie aussitôt à la version `from + 1`. La publication du manifeste est atomique (deux
// emplacements) : un crash avant elle laisse la base à l'ancienne version, encore migrable, et les
// fichiers écrits deviennent des orphelins supprimés à l'ouverture suivante ; un crash entre deux
// étapes laisse une base à une version intermédiaire, d'où la migration reprend.
//
// Le journal a sa propre version : une étape qui ne change pas son format le garde tel quel ; une étape
// qui le change le convertit (relecture, puis nouveau journal désigné par le nouveau corps).

import type { KeyRing } from '../crypto/keys';
import type { Dir } from './fs';

export interface MigrationContext {
  dir: Dir;
  ring: KeyRing | null;
}

export interface Migration {
  /** Version de départ ; l'étape mène à `from + 1`. */
  from: number;
  /** Ce que fait l'étape, en une phrase. */
  describe: string;
  run(body: unknown, ctx: MigrationContext): Promise<unknown>;
}

/** Format le plus ancien qu'une migration sait encore lire : le format 3 est le premier diffusé. */
export const OLDEST_MIGRATABLE = 3;

/** Étapes du format, dans l'ordre. */
export const MIGRATIONS: readonly Migration[] = [
  {
    // Le format 4 ajoute aux déclarations d'index de champ une expression (`expr` : repli, choix,
    // conversions, index par clé) et le pliage sans les majuscules (`fold: 'case'`) : un moteur du
    // format 3 les prendrait pour des index simples et les fausserait en écrivant. Une base au format 3
    // n'en contient aucun : rien à convertir, seule la version change (le moteur du format 3 refuse
    // alors la base).
    from: 3,
    describe: 'index sur expression, par clé, pliage sans les majuscules : déclarations nouvelles, rien à convertir',
    run: async (body) => body,
  },
  {
    // Le format 5 ajoute l'index de morceaux de mots (`kind: 'ngram'`, ses propres fichiers), qu'un
    // moteur du format 4 ne saurait ni ouvrir ni garder (ses fichiers seraient purgés comme orphelins).
    // Une base au format 4 n'en contient aucun : rien à convertir.
    from: 4,
    describe: 'index de morceaux de mots : sorte d’index nouvelle, rien à convertir',
    run: async (body) => body,
  },
  {
    // Le format 6 ajoute l'index de mots (`kind: 'words'`, les fichiers d'un index de morceaux de mots),
    // qu'un moteur du format 5 ne saurait ni construire ni garder. Une base au format 5 n'en a aucun.
    from: 5,
    describe: 'index de mots : sorte d’index nouvelle, rien à convertir',
    run: async (body) => body,
  },
  {
    // Le format 7 ajoute l'index géographique (`kind: 'geo'`, un index de points à plusieurs points par
    // document, `multi`) qu'un moteur du format 6 prendrait pour un autre index. Une base au format 6
    // n'en a aucun.
    from: 6,
    describe: 'index géographique : sorte d’index nouvelle, rien à convertir',
    run: async (body) => body,
  },
  {
    // Le format 8 ajoute aux index d'intervalles une expression (repli du début, conversions, un
    // intervalle par objet d'une liste) qu'un moteur du format 7 ignorerait (il lirait des nombres aux
    // chemins bruts) et fausserait en écrivant. Une base au format 7 n'en a aucune.
    from: 7,
    describe: 'index d’intervalles sur expression : déclarations nouvelles, rien à convertir',
    run: async (body) => body,
  },
];

/** Étapes de `found` à `current`, ou null s'il en manque une. */
export function migrationPath(found: number, current: number, list: readonly Migration[], oldest = OLDEST_MIGRATABLE): Migration[] | null {
  if (found < oldest) return null;
  const path: Migration[] = [];
  for (let v = found; v < current; v++) {
    const step = list.find((m) => m.from === v);
    if (step === undefined) return null;
    path.push(step);
  }
  return path;
}
