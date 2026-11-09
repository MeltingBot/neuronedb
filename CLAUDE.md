# CLAUDE.md — NeuroneDB

Guide de développement de NeuroneDB, à l'usage de Claude Code.

## En bref

**NeuroneDB** est un moteur de base de données NoSQL embarqué dans le navigateur. Ses index natifs couvrent :
- le **graphe** (voisinage, chemins),
- l'**espace 2D** (géographie, et aussi les coordonnées d'un canvas),
- le **temps** (instants et intervalles),
- le **texte**,
- les **vecteurs**.

Il tourne dans un Worker, stocke ses données sur OPFS et les chiffre avec une clé fournie par l'application qui l'utilise.

- **Statut** : version 0.0.0, non diffusée. **P1 terminée** : le moteur de `src/` est écrit (documents JSON, `find`, graphe, `path`, points, périodes, plein texte, journal chiffré, mémoire bornée, compaction), testé sous Node (`npm run test`) et dans les navigateurs (`npm run test:browser`). Limites assumées : `docs/DESIGN.md` §10. Prochaine étape : intégration dans ZN (P4, depuis une session sur ZN) ; la migration de format est en place (DESIGN, décision 14). Prototypes des bancs dans `bench/engines/`.
- **Premier consommateur prévu** : ZeroNeurone (ZN), où il remplacera Dexie à terme, sans changer l'usage de ZN.
- **Licence envisagée** : MIT.

**v0 = option B** (DESIGN §4, §5) : **segments immuables en colonnes**, écrits une fois puis publiés par un manifeste, et lus à travers un **cache borné de blocs déchiffrés** (64 Mio par défaut, réglable) ; chiffrement **AES-256-GCM via WebCrypto**, par blocs de 64 Kio **compressés avant d'être scellés** (format 9, DESIGN décision 18) ; un petit **delta**, journal chiffré en ajout seul (notre code), rejoué en mémoire à l'ouverture, fusionné à la lecture puis vidé en segment. NeuroneDB est défini par **son API, pas par son stockage** : le format est versionné et peut évoluer derrière l'API.

**Document de conception** : [docs/DESIGN.md](docs/DESIGN.md). Il contient les décisions, les requêtes de référence Q1 à Q8, l'architecture v0 (option B), les index, les phases P0 à P6, les critères (avec les mesures du prototype) et les risques. [docs/BIGDATA.md](docs/BIGDATA.md) garde le raisonnement et le détail des bancs. Il fait foi pour le moteur : on le tient à jour à chaque décision. [docs/INTEGRATION.md](docs/INTEGRATION.md) est la notice d'usage pour l'hôte (ZN) : à tenir à jour avec l'API.

*Contexte facultatif* (local, privé, ignoré par git, absent d'un clone) : `../zeroneurone/doc_perso/etudes/neuronedb-poc.md` décrit l'intégration côté ZN (Y.js, vues pilotées par requête, plugins). On n'en recopie jamais d'éléments privés dans ce dépôt.

## Règle n°1 : indépendance totale vis-à-vis de ZN

```
ZN        → importe NeuroneDB (dépendance npm, chargée à la demande)
NeuroneDB → n'importe JAMAIS rien de ZN, ni d'aucun plugin
```

- **Aucune notion propre à ZN dans le code** : pas de « dossier », d'« élément », de « tag » ou d'« onglet ». NeuroneDB manipule des **collections**, des **documents**, des **arêtes**, des **positions 2D**, des **instants et intervalles**, du **texte** et des **vecteurs**.
- **L'adaptateur vers ZN vit dans ZN** : `zeroneurone/src/db/adapters/neuronedb*`, derrière l'interface `StorageAdapter` de ZN. On ne l'écrit pas ici.
- **On ne modifie jamais un fichier hors de `neuronedb/`.** Les changements côté ZN se font dans une session ouverte sur ZN.
- Tout ce qui facilite l'intégration passe par l'**API publique** et ses types, pas par des raccourcis.

## Ce qui facilite l'intégration future dans ZN

Ces contraintes viennent de l'architecture actuelle de ZN, et il faut les respecter dès la v0.

| Besoin de ZN | Ce que NeuroneDB doit offrir |
|---|---|
| Chiffrement déjà géré par ZN (DEK 32 octets dérivée par PBKDF2 ou WebAuthn PRF, `encryptionService.ts`) | `open({ key })` accepte une **clé brute** (`Uint8Array` de 32 octets). **NeuroneDB ne dérive jamais de clé et ne gère aucun mot de passe.** Il doit aussi fonctionner sans clé, car le chiffrement est optionnel dans ZN. |
| Y.js reste la source de vérité des données éditées | NeuroneDB se comporte comme une **persistance et un moteur d'index**. Il ne sait rien des CRDT. Il offre des écritures en lot idempotentes (`putMany`, `deleteMany`) et les requêtes. ZN groupe ses écritures (une validation par vidage de Y.js) : le chiffrement du delta coûte +27 à +42 % sur des petits lots validés un par un (BIGDATA §9.4). |
| Les stores Zustand deviendront le cache d'une requête | **Requêtes réactives** : `subscribe(query, callback)`, avec des notifications groupées (par lot, pas par ligne). |
| Les vues de ZN doivent charger seulement ce qui est affiché | Requêtes `inViewport` (2D canvas), `inArea` (géo), `inWindow` (temps), avec pagination et limites. |
| Propriétés libres, sans ontologie imposée | Documents JSON sans schéma. Index sur un champ **déclaré à l'exécution** (`ensureIndex(collection, path)`). |
| Embeddings fournis par un plugin (OneNeurone) | Interface `EmbeddingProvider` **injectée par l'hôte**. Sans fournisseur, l'index vectoriel est simplement inactif. NeuroneDB n'embarque aucun modèle. |
| Export et backup ZIP de ZN | `exportCollection` en flux (stream), pour que ZN reste capable de produire un ZIP lisible sans NeuroneDB. |
| Plugins ZN et ZN dans le même onglet | Une instance par base nommée, **partagée** par ZN et ses plugins : les handles synchrones d'OPFS sont exclusifs, donc un seul client ouvre réellement la base. **Un second onglet est refusé tout de suite** (`BUSY`, verrou Web Locks) : ZN bascule alors sur son mode collaboratif. |
| Bundle de ZN | **Package ESM, `sideEffects: false`, rien n'est chargé à l'import.** Le client fait 14 Ko (5 Ko compressé) ; le Worker du moteur n'est créé qu'à `open()`. Aucun WASM. ZN fera un `import()` dynamique. |
| Stack de ZN | Mêmes versions : TypeScript ~5.9, Vite 7 (mode bibliothèque), Vitest 4, Playwright. Aucune dépendance à React. |

API publique **implémentée** (P1, `src/index.ts`) :

```ts
const db = await NeuroneDB.open({ name, key?, cacheBytes?, blockBytes?, busyTimeoutMs?, deltaMaxRows?, bulkChunkDocs?, maxSegments?, compress?, upgrade? });
await NeuroneDB.copy(name, copie);                   // copie brute d'une base fermée, quel que soit son format (avant une migration)
await NeuroneDB.list(); await NeuroneDB.delete(name); // bases présentes [{ name, bytes }] ; suppression d'une base fermée (irréversible)
await db.ensureCollection('liens', { edges: { from: 'source', to: 'cible', at: 'date' } }); // avant la 1re écriture
const load = await db.bulkLoad('calls', { edges: DEFAULT_EDGE_FIELDS }); // collection neuve ; documents simples sans `edges`
await load.add([{ id, from, to, at }]);             // documents JSON `{ id, ... }`, par lots
await load.commit({ onProgress });                  // un segment par lot de bulkChunkDocs, publiés d'un coup puis compactés ; avancement { step, done, total }
await db.putMany('calls', docs);                    // une transaction du delta par appel (grouper les écritures)
await db.deleteMany('calls', ids);
await db.writeMany([{ collection: 'liens', delete: ids }, { collection: 'fiches', put: docs }]); // plusieurs collections, une transaction
await db.get('calls', id); await db.getMany('calls', ids);
await db.flush();                                   // sinon automatique au-delà de deltaMaxRows (50 000)
await db.compact('calls');                          // un seul segment, à lancer au repos ; après un vidage, compaction par niveaux (maxSegments, 8)
await db.dropCollection('calls');                   // supprime la collection, ses index et ses fichiers (irréversible) ; false si absente
await db.ensureIndex('fiches', 'pays');             // index de champ (chemin pointé), requis par find
await db.ensureIndex('fiches', 'nom', { fold: true }); // textes sans accents ni majuscules (« Émilie » = « emilie ») ; fold: 'case' : sans les majuscules seulement
await db.ensureIndex('fiches', 'date', { fallback: ['periode.debut'], cast: ['instant'] }); // index sur une expression ; keyed: 'k' : par clé d'une liste d'objets
await db.dropIndex('fiches', 'nom');                  // retire un index de champ (pour changer son pliage) ; { kind: 'text' } : index plein texte, par son nom
await db.ensureNgramIndex('fiches', 'nom', { fold: true }); // trigrammes : query contains / starts / ends / regex / fuzzy (fold: true) par l'index
await db.ensureWordIndex('fiches', 'nom');           // mots : fuzzy par le vocabulaire (avec les trigrammes fold: true)
await db.ensureGeoIndex('fiches', 'geo', { fallback: ['zone.centre'] }); // points : near exact par l'index
await db.find('fiches', { where: { pays: 'FR' }, limit, after });   // ou { pays: { in: ['FR', 'BE'] } }, { date: { gte, lt } } ; rend { docs, next }
await db.findIds('fiches', { where: { pays: 'FR' }, limit, after }); // ids seuls, sans relire les documents (égalité ou in) ; { ids, next }
await db.count('fiches', { where: { pays: { in: ['FR', 'BE'] } } }); // nombre, sans relire les documents (égalité ou in)
await db.ensurePointIndex('elements', 'canevas', { x: 'position.x', y: 'position.y' }); // + where: { path: 'kind', equals: 'Relais' } : filtré (format 10)
await db.inBox('elements', 'canevas', { minX, minY, maxX, maxY }, { limit }); // { docs, truncated }
await db.ensureIntervalIndex('elements', 'chrono', { start: 'debut', end: 'fin' }); // + fallback, cast: ['instant'], each: 'evenements'
await db.inWindow('elements', 'chrono', [t0, t1], { limit, after });       // chevauchement ; { docs, next }
await db.ensureTextIndex('elements', 'texte', ['label', 'notes']);
await db.search('elements', 'texte', 'dupont marseil', { limit, after }); // tous les mots, dernier = début ; { docs, next }
await db.adjacent('calls', ids, { window });        // collection d'arêtes : paires (nœud, voisin)
await db.neighbors('calls', id, { depth, window, limit });
await db.path('calls', a, b, { maxDepth, window });  // plus court chemin (nœuds, extrémités comprises) ou null
await db.edgesAmong('calls', ids, { window });      // arêtes entre ces nœuds (sous-graphe induit), ids triés
await db.scan('fiches', { limit, after });          // parcours complet sans index, ordre des ids ; { docs, next }
for await (const docs of db.exportCollection('fiches', { batch })) {} // export en flux (lots), cohérent (image figée), pour un ZIP
await db.collections();                             // [{ name, edges, indexes }] : de quoi recréer les collections
const stop = await db.subscribe({ op: 'inBox', collection, name, rect }, (r) => {}, (err) => {}); // initial, puis à chaque changement (par lot)
await db.stats();                                   // cache, résident, collections, delta
await db.close();
```

Dates d'arêtes (`at`) : ms entières, toute la plage des dates de JavaScript (avant 1970 comprises). Une arête sans date (`at` absent) n'apparaît que dans une requête sans limite de temps (`UNDATED`).

Erreurs typées (`NeuroneDBError.code`) : `WRONG_KEY`, `BUSY`, `CORRUPT` (donnée lue et refusée), `FORMAT`, `CLOSED`, `INVALID` (argument, ou limite du format : 2^31 − 1 documents ou nœuds par segment), `QUOTA` (stockage du navigateur plein ; `info.committed` dit si l'opération est quand même gardée, rien d'autre ne reste sur le disque), `INTERNAL` (erreur du moteur, pas des données). `FORMAT` porte `info: { found, current, upgradable }` : une base plus ancienne migrable s'ouvre avec `open({ upgrade: true })` (irréversible).

API publique visée (le reste, à figer pendant la P1 et la P2) :

```ts
const db = await NeuroneDB.open({ name, key?, embeddingProvider? });
// Requêtes spécialisées, composables par le planificateur
db.neighbors(id, { depth, type, window });
db.commonNeighbors(a, b, opts);
db.path(a, b, opts);
db.inViewport(collection, rect, opts);
db.inArea(polygon, opts);
db.inWindow(range, opts);
db.coPresence(id, { radius, window });
db.histogram(id, { bucket });
db.similar(text | vector, { within });
await db.close();
```

## Architecture (v0, option B)

```
neuronedb/
├── src/
│   ├── index.ts           # API publique (client, thread principal) — seul point d'entrée
│   ├── client/            # proxy RPC vers le Worker, abonnements
│   ├── worker/            # point d'entrée du Worker, routage des messages
│   ├── storage/           # segments, index triés et de points, manifeste, cache borné de blocs, migrations, copie
│   ├── delta/             # journal chiffré en ajout seul (le delta), rejoué à l'ouverture, tourné à chaque vidage
│   ├── crypto/            # AES-256-GCM par blocs (WebCrypto), hiérarchie de clés
│   ├── indexes/
│   │   ├── adjacency/     # CSR temporel symétrique, parcours multi-sauts
│   │   ├── spatial/       # index de Hilbert par blocs (géo et canvas)
│   │   ├── fulltext/      # tokenisation (FTS5 unicode61) ; l'index plein texte est un index trié mot‖id
│   │   └── vector/        # colonnes quantifiées, parcours préfiltré (P3)
│   ├── planner/           # statistiques exactes des segments et ordre d'exécution
│   └── types.ts           # types publics
├── generator/             # générateur de jeu de données simulé (fadettes, GPS, messages, vérité de terrain)
├── bench/                 # bancs : Dexie, SQLite, prototypes segments (et leurs briques : colonnes, CSR v3, index inversé et temporel)
├── rust/neuronedb-crypto/  # XChaCha20-Poly1305 en Rust/WASM : module de banc, non utilisé en production
├── tests/
│   ├── unit/              # logique pure (Node)
│   └── browser/           # OPFS, Worker, chiffrement, tests de crash (Vitest browser mode + Playwright)
└── docs/                  # DESIGN.md (fait foi), BIGDATA.md (raisonnement et bancs)
```

Principes :
- **Tout le moteur tourne dans un Worker.** `FileSystemSyncAccessHandle` n'existe que là. Le thread principal ne fait qu'envoyer des requêtes et recevoir des résultats.
- **Le format des segments et le schéma du delta sont versionnés** dès la première ligne, avec des migrations explicites. Une ancienne version de NeuroneDB ne doit **jamais** écrire dans une base plus récente : elle refuse de l'ouvrir en écriture.
- **Lire par blocs, jamais tout charger** : les requêtes passent par le cache borné ; la mémoire allouée doit être bornée elle aussi (P1).
- **TypeScript d'abord** (décision du 2026-11-07). Rust/WASM seulement pour un module dont le besoin est **mesuré** (banc 2 de BIGDATA §9 : parcours de graphe sur les nœuds très connectés, HNSW, FST). Rust reste la piste prioritaire si un besoin apparaît, pour sa solidité. `rust/neuronedb-crypto` (XChaCha20) est un module de banc : le chiffre de production est AES-GCM via WebCrypto.
- **Les identifiants sont normalisés par l'appelant**, ou par une fonction utilitaire exportée, avant l'indexation (E.164, e-mail, IMEI…).

## Phases (détail dans docs/DESIGN.md)

| Phase | Contenu | Condition pour continuer |
|---|---|---|
| **P0** (faite) | Générateur de données simulées + bancs Dexie et SQLite WASM brut | Chiffres de référence obtenus |
| **Bancs de validation** (faits) | BIGDATA §9.1 à §9.6 : segments, chiffrement, delta et tests de crash, cache borné, ordre de Hilbert, taille des blocs | Décisions en tête du DESIGN |
| **P1** | Socle du moteur dans `src/` : API de base et Worker, segments et cache borné (mémoire allouée bornée), AES-GCM par blocs, manifeste, delta (journal chiffré maison) avec fusion et vidage, hiérarchie de clés, tests de crash | Q1 à Q8 identiques aux prototypes, seuils tenus chiffré avec 64 Mio de cache, mémoire mesurée |
| **P2** | Planificateur, `subscribe`, partitions et compaction, fenêtres paginées ; banc 2 (TS contre Rust) si un parcours reste lent | Seuils tenus sur 5 M d'événements avec écritures dans le delta |
| **P3** | Vecteurs, `EmbeddingProvider`, Q7 sémantique, BM25 | Seuils de Q7 |
| **P4** | Intégration dans ZN (côté ZN, dans une autre session) | Usage de ZN identique, dossier de 5 M d'événements navigable |
| P5 | Couche découverte, statistiques et motifs (BIGDATA §4.2 à §4.4) | Q9 à Q14 retrouvés |
| P6 | Réplication | Recherche |

Seuil de référence validé : **2 sauts en moins de 100 ms (p95) sur 5 M d'événements.** Le prototype retenu le tient (2,6 à 11 ms, DESIGN §8). Les autres seuils sont des propositions.

## Jeu de données (entièrement simulé)

- Volumes paramétrables (petit, moyen, 5 M d'événements), **graine fixe** pour reproduire les tirages.
- **Formats réalistes** : fadettes d'opérateurs (appelant, appelé, horodatage, durée, type, cellule, IMEI) et points GPS (EXIF, historiques de localisation, bornages).
- Messages courts générés à partir de modèles de phrases par thème, pour la recherche sémantique.
- **Vérité de terrain injectée** (réseau caché, numéro-relais, changement de téléphone). Les bancs vérifient que les résultats sont justes, pas seulement qu'ils sont rapides.
- **Aucune donnée réelle**, jamais, ni dans le dépôt ni dans les tests.

## Commandes

```bash
npm run build         # paquet : dist/index.js, Worker, types (dist/types)
npm run typecheck     # tsc --noEmit
npm run test          # vitest (unitaires, Node) ; charge rust/neuronedb-crypto/neuronedb_crypto.wasm
npm run test:browser  # paquet construit, onglets, coupures courtes, mémoire du Worker (Chromium), dans Chromium et Firefox (sans intervention ; -- --memory-out <fichier> garde les mesures)
# WebKit : --browsers chromium,firefox,webkit (bibliothèque système libavif16 ; lancé sans les variables du snap VS Code, profil persistant)
npx tsx tests/fixtures/make-fixture.ts  # fige une base au format courant (tests/fixtures/format-<n>/), une fois par changement de format
npm run generate      # génération des jeux de données simulés
npm run bench         # bancs de mesure, résultats dans bench/results/ (--size, --engines, --browsers, --label, --cache, --block, --cleanup)
npm run bench:summary # synthèse des résultats
npm run bench:ops     # écritures courantes : NeuroneDB contre IndexedDB (en clair, chiffré, durabilité stricte)
npm run bench:crash   # tests de crash du moteur : SIGKILL ou onglet fermé pendant écritures, vidages, compactions (--browsers, --kills, --how)
npm run dev           # page de banc interactive, port 5179
npm run build:crypto  # recompile le module Rust/WASM (XChaCha20-Poly1305, SIMD128)
npm run test:crypto   # tests natifs du module Rust
```



- `--label` s'ajoute aux noms des fichiers de résultats : sans lui, deux passages du même jour s'écrasent.
- `--cache 16,64,256` (moteurs `segments-*-paged`) : budgets du cache de blocs en clair, en Mio ; la base est importée une fois puis réutilisée. `--block 64,256` : tailles des blocs de scellement, en Kio (une base par taille). `--cleanup` supprime le profil du navigateur après chaque moteur : un profil du jeu large pèse de 0,4 à 3 Go.
- Le binaire `rust/neuronedb-crypto/neuronedb_crypto.wasm` est **versionné**, pour que les tests et les bancs tournent sans chaîne Rust. On ne le régénère (`npm run build:crypto`) qu'après une modification du crate. Il faut pour cela `rustup target add wasm32-unknown-unknown`. Les options de compilation (`+simd128`) sont dans `rust/neuronedb-crypto/.cargo/config.toml`.
- SQLite3MultipleCiphers (option D1 du delta, abandonnée, DESIGN décision 5) : retiré du dépôt avec son banc (2026-11-08) ; ses résultats restent dans `bench/results/`.

## Règles de dev

### Toujours
- **Mesurer avant d'optimiser.** Toute affirmation de performance s'appuie sur un banc reproductible, dont les résultats sont versionnés dans `bench/results/` avec le navigateur, la machine et la version.
- **Tester la durabilité** de tout ce qui touche au stockage ou au chiffrement : fermeture brutale pendant une transaction, quota atteint, réouverture, mauvaise clé.
- **Toujours passer par des transactions** pour les écritures en lot.
- Gérer les erreurs sans faire tomber l'hôte : messages d'erreur typés côté client, jamais de rejet non capturé.
- **Vérifier la version des dépendances WASM** (aujourd'hui, seulement celles des bancs : `@sqlite.org/sqlite-wasm`) et leur compatibilité avec OPFS sur Chrome, Firefox et Safari avant de les adopter ou de les mettre à jour.

### Jamais
- Importer du code de ZN ou d'un plugin.
- Dériver ou stocker une clé, un mot de passe ou un secret.
- Écrire une donnée en clair sur le disque quand une clé est fournie (y compris les index et le journal).
- Laisser des `console.log` de debug.
- Inventer des chiffres de performance ou d'effort : on écrit « non mesuré » à la place.
- Introduire une dépendance lourde au chargement initial du package.

## Lien avec le monorepo

- Ce dossier est un **projet séparé**, avec son propre dépôt git (comme `goneurone-web` ou `oneneurone-web`). Il n'est **pas** dans les `workspaces` de `neurone/package.json` tant que ZN ne l'utilise pas.
- **Intégration à venir (P4)**, à faire depuis une session sur ZN :
  1. ajouter `"neuronedb"` aux `workspaces` racine, ou le consommer comme package publié ;
  2. dans ZN : `const { NeuroneDB } = await import('neuronedb')` derrière `StorageAdapter`, Dexie restant disponible pendant la transition ;
  3. passer la DEK de ZN à `open({ key })` ;
  4. brancher le fournisseur d'embeddings de OneNeurone via les `pluginServices` de ZN.
- Le document `../zeroneurone/doc_perso/etudes/perf-stockage-gros-dossiers.md` décrit l'interface `StorageAdapter` côté ZN et les optimisations du moteur actuel, à faire avant ou en parallèle.
