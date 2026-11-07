// Chargement de SQLite3MultipleCiphers (vendor/), à la demande : rien n'est téléchargé à l'import du
// package, seulement à l'ouverture d'une base. Un module par Worker (ou par processus de test).

import type { Sqlite3Static } from '@sqlite.org/sqlite-wasm';

interface McCapi {
  sqlite3mc_vfs_create(vfs: string, makeDefault: number): number;
}

let loading: Promise<Sqlite3Static> | null = null;

/**
 * Charge le module. `wasm` : octets du binaire, pour un environnement sans `fetch` de fichiers (tests
 * sous Node) ; sinon le binaire est cherché à côté du module, comme le fait le build officiel.
 */
export function loadSqlite(wasm?: Uint8Array): Promise<Sqlite3Static> {
  loading ??= (async () => {
    const init = (await import('../../vendor/sqlite3mc-2.6.1-simd128/sqlite3.mjs')).default;
    const opts =
      wasm === undefined
        ? undefined
        : {
            instantiateWasm(imports: WebAssembly.Imports, onSuccess: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
              void WebAssembly.instantiate(wasm as BufferSource, imports).then((r: WebAssembly.WebAssemblyInstantiatedSource) => onSuccess(r.instance, r.module));
              return {};
            },
            // Le build tente d'installer ses VFS OPFS au démarrage ; hors navigateur, il se contente d'un avertissement.
            print: () => {},
            printErr: () => {},
          };
    return (init as unknown as (o?: object) => Promise<Sqlite3Static>)(opts);
  })();
  return loading;
}

const wrapped = new Set<string>();

/** Pose la couche de chiffrement de SQLite3MC sur un VFS existant ; rend le nom du VFS chiffré. */
export function cipherVfs(sqlite3: Sqlite3Static, base: string): string {
  if (!wrapped.has(base)) {
    const rc = (sqlite3.capi as unknown as McCapi).sqlite3mc_vfs_create(base, 0);
    if (rc !== 0) throw new Error(`sqlite3mc_vfs_create(${base}) : code ${rc}`);
    wrapped.add(base);
  }
  return `multipleciphers-${base}`;
}

/**
 * VFS du delta d'une base, dans un Worker : `opfs-sahpool` sous `neuronedb/<base>/delta`, à son propre
 * nom (un pool par base), puis la couche de chiffrement par-dessus. Les handles du pool sont pris en
 * exclusivité (un seul client par base, DESIGN §5).
 */
export async function opfsDeltaVfs(sqlite3: Sqlite3Static, base: string): Promise<string> {
  const name = `neuronedb-${base}`;
  if (!wrapped.has(name)) {
    // Un échec (fichiers pris par un autre onglet) n'est pas gardé : l'appelant peut réessayer.
    await sqlite3.installOpfsSAHPoolVfs({ name, directory: `neuronedb/${base}/delta`, initialCapacity: 4, forceReinitIfPreviouslyFailed: true } as Parameters<
      Sqlite3Static['installOpfsSAHPoolVfs']
    >[0]);
  }
  return cipherVfs(sqlite3, name);
}

/** Vrai si l'erreur vient de fichiers OPFS déjà pris en exclusivité (autre onglet, Worker pas encore libéré). */
export function isBusyError(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  return name === 'NoModificationAllowedError' || /NoModificationAllowed|another open Access Handle|locked|busy/i.test(String((err as Error)?.message ?? err));
}
