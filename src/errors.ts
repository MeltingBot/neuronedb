// Erreurs publiques : typées par un code stable, pour que l'hôte les reconnaisse aussi après le
// passage entre le Worker et le thread principal (le nom et le code voyagent, pas la classe).

export type ErrorCode =
  /** La clé fournie ne déchiffre pas la base, ou une base chiffrée est ouverte sans clé. */
  | 'WRONG_KEY'
  /** Les fichiers de la base sont encore pris (autre onglet, ou Worker terminé pas encore libéré). */
  | 'BUSY'
  /**
   * Données illisibles sur le disque : bloc refusé, manifeste invalide, valeur lue incohérente. Rendu
   * seulement quand une donnée lue a été vérifiée et refusée ; une erreur du moteur est INTERNAL.
   */
  | 'CORRUPT'
  /** Format plus récent (ou antérieur, sans migration) que cette version de NeuroneDB : ouverture refusée. */
  | 'FORMAT'
  /** Base fermée, ou opération appelée hors de son ordre. */
  | 'CLOSED'
  /** Argument invalide, ou limite du format dépassée. */
  | 'INVALID'
  /** Erreur du moteur lui-même (bug) : les données ne sont pas en cause. Le message garde le détail. */
  | 'INTERNAL';

export class NeuroneDBError extends Error {
  override readonly name: string = 'NeuroneDBError';
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export class WrongKeyError extends NeuroneDBError {
  override readonly name = 'WrongKeyError';
  constructor(message = 'Clé refusée') {
    super('WRONG_KEY', message);
  }
}

/** Forme sérialisable d'une erreur, pour la traversée Worker → client. */
export interface ErrorShape {
  name: string;
  code: ErrorCode;
  message: string;
}

export function toShape(err: unknown): ErrorShape {
  if (err instanceof NeuroneDBError) return { name: err.name, code: err.code, message: err.message };
  const e = err instanceof Error ? err : new Error(String(err));
  return { name: 'NeuroneDBError', code: 'INTERNAL', message: `${e.name}: ${e.message}` };
}

export function fromShape(s: ErrorShape): NeuroneDBError {
  if (s.code === 'WRONG_KEY') return new WrongKeyError(s.message);
  return new NeuroneDBError(s.code, s.message);
}
