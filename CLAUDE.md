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

- **Statut** : POC, P0 terminée (générateur et bancs de référence, voir `docs/DESIGN.md` §7.1). Le moteur lui-même n'est pas implémenté. Une réorientation est en réflexion dans [docs/BIGDATA.md](docs/BIGDATA.md) : moteur relationnel-vectoriel, noyau Rust/WASM, chiffrement natif. Elle remet en question la v0 sur SQLite décrite plus bas. Le banc 1 de cette note (segments en colonnes contre SQLite, coût du chiffrement des deux côtés) est fait : résultats au §9.1 à §9.6 de BIGDATA.md (§9.4 : delta, §9.5 et §9.6 : cache borné), code des prototypes dans `bench/engines/` et `src/{storage,indexes,crypto}/`.
- **Premier consommateur prévu** : ZeroNeurone (ZN), où il remplacera Dexie à terme, sans changer l'usage de ZN.
- **Licence envisagée** : MIT.

**v0 = surcouche de SQLite WASM.** SQLite stocke et garantit la durabilité. NeuroneDB indexe, planifie les requêtes et expose l'API. NeuroneDB est défini par **son API, pas par son stockage**. Un noyau de stockage maison (arbre LSM sur OPFS) pourra remplacer SQLite plus tard, uniquement si les mesures le justifient (P5), sans changer l'API.

**Document de conception** : [docs/DESIGN.md](docs/DESIGN.md). Il contient les requêtes de référence Q1 à Q8, l'architecture v0, les index, les phases P0 à P6, les critères et les risques. Il fait foi pour le moteur : on le tient à jour à chaque décision.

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
| Y.js reste la source de vérité des données éditées | NeuroneDB se comporte comme une **persistance et un moteur d'index**. Il ne sait rien des CRDT. Il offre des écritures en lot idempotentes (`putMany`, `deleteMany`) et les requêtes. |
| Les stores Zustand deviendront le cache d'une requête | **Requêtes réactives** : `subscribe(query, callback)`, avec des notifications groupées (par lot, pas par ligne). |
| Les vues de ZN doivent charger seulement ce qui est affiché | Requêtes `inViewport` (2D canvas), `inArea` (géo), `inWindow` (temps), avec pagination et limites. |
| Propriétés libres, sans ontologie imposée | Documents JSON sans schéma. Index sur un champ **déclaré à l'exécution** (`ensureIndex(collection, path)`). |
| Embeddings fournis par un plugin (OneNeurone) | Interface `EmbeddingProvider` **injectée par l'hôte**. Sans fournisseur, l'index vectoriel est simplement inactif. NeuroneDB n'embarque aucun modèle. |
| Export et backup ZIP de ZN | `exportCollection` en flux (stream), pour que ZN reste capable de produire un ZIP lisible sans NeuroneDB. |
| Plugins ZN et ZN dans le même onglet | Une instance par base nommée. Plusieurs clients peuvent ouvrir la même base. Le Worker est partagé ou propre à chaque base (à décider en P1). |
| Bundle de ZN | **Package ESM, `sideEffects: false`, rien n'est chargé à l'import.** SQLite WASM (environ 1 Mo) n'est téléchargé qu'à l'appel de `open()`. ZN fera un `import()` dynamique. |
| Stack de ZN | Mêmes versions : TypeScript ~5.9, Vite 7 (mode bibliothèque), Vitest 4, Playwright. Aucune dépendance à React. |

API publique visée (ébauche, à figer en P1) :

```ts
const db = await NeuroneDB.open({ name, key?, embeddingProvider? });
await db.putMany(collection, docs);
await db.deleteMany(collection, ids);
await db.get(collection, id);
await db.find(collection, { where, limit, after });
await db.ensureIndex(collection, path);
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
db.subscribe(query, cb);   // renvoie une fonction de désabonnement
await db.close();
```

## Architecture (v0)

```
neuronedb/
├── src/
│   ├── index.ts           # API publique (client, thread principal) — seul point d'entrée
│   ├── client/            # proxy RPC vers le Worker, abonnements
│   ├── worker/            # point d'entrée du Worker, routage des messages
│   ├── storage/           # SQLite WASM : ouverture, VFS OPFS, transactions, migrations de schéma
│   ├── crypto/            # AEAD par bloc des segments (BIGDATA.md §6) ; delta : SQLite3MC ou journal maison (banc 6)
│   ├── indexes/
│   │   ├── adjacency/     # table edges + cache de voisinage (CSR) pour les parcours multi-sauts
│   │   ├── spatial/       # R*Tree (géo et canvas) ; H3 en repli
│   │   ├── temporal/      # instants + intervalles (R*Tree 1D)
│   │   ├── fulltext/      # FTS5
│   │   └── vector/        # sqlite-vec, ou HNSW en Rust/WASM si nécessaire
│   ├── planner/           # estimation de sélectivité et ordre d'exécution
│   └── types.ts           # types publics
├── generator/             # générateur de jeu de données simulé (fadettes, GPS, messages, vérité de terrain)
├── bench/                 # bancs P0+ : Dexie, SQLite brut, NeuroneDB
├── rust/neuronedb-crypto/  # XChaCha20-Poly1305 en Rust/WASM (exports bruts, .wasm versionné)
├── tests/
│   ├── unit/              # logique pure (Node, SQLite en mémoire)
│   └── browser/           # OPFS, Worker, chiffrement, tests de crash (Vitest browser mode + Playwright)
└── docs/                  # doc publique de l'API (pas le document de conception privé)
```

Principes :
- **Tout le moteur tourne dans un Worker.** `FileSystemSyncAccessHandle` n'existe que là. Le thread principal ne fait qu'envoyer des requêtes et recevoir des résultats.
- **Le schéma SQLite est versionné** dès la première ligne, avec des migrations explicites. Une ancienne version de NeuroneDB ne doit **jamais** écrire dans une base plus récente : elle refuse de l'ouvrir en écriture.
- **TypeScript d'abord.** Rust/WASM seulement pour un module dont le besoin est **mesuré** (parcours de graphe sur les nœuds très connectés, HNSW, FST). Un seul module Rust existe aujourd'hui : `rust/neuronedb-crypto` (XChaCha20-Poly1305 par bloc, BIGDATA.md §6), parce que WebCrypto n'offre pas ce chiffre. Tout autre module Rust attend une mesure qui le justifie (banc 2 du §9).
- **Les identifiants sont normalisés par l'appelant**, ou par une fonction utilitaire exportée, avant l'indexation (E.164, e-mail, IMEI…).

## Phases (détail dans docs/DESIGN.md)

| Phase | Contenu | Condition pour continuer |
|---|---|---|
| **P0** | Générateur de données simulées + bancs de mesure Dexie et SQLite WASM brut (opérations courantes, requêtes Q1 à Q8) | Chiffres de référence obtenus |
| **P1** | Stockage v0 : VFS OPFS, chiffrement des pages, schéma, API de base, tests de crash | Gain net par rapport à Dexie chiffré |
| **P2** | Index voisinage, temps et 2D, planificateur, cache de voisinage | Q2 (2 sauts sur 5 M d'événements) en moins de 100 ms (p95) |
| **P3** | FTS5 + vecteurs + `EmbeddingProvider` | Seuils de Q7 |
| **P4** | Intégration dans ZN (côté ZN, dans une autre session) | Usage de ZN identique, dossier de 5 M d'événements navigable |
| P5 | Noyau de stockage maison | Seulement si SQLite est le facteur limitant mesuré |
| P6 | Réplication | Recherche |

Seuil de référence validé : **2 sauts en moins de 100 ms (p95) sur 5 M d'événements.** Les autres seuils sont des propositions, à ajuster après la P0.

## Jeu de données (entièrement simulé)

- Volumes paramétrables (petit, moyen, 5 M d'événements), **graine fixe** pour reproduire les tirages.
- **Formats réalistes** : fadettes d'opérateurs (appelant, appelé, horodatage, durée, type, cellule, IMEI) et points GPS (EXIF, historiques de localisation, bornages).
- Messages courts générés à partir de modèles de phrases par thème, pour la recherche sémantique.
- **Vérité de terrain injectée** (réseau caché, numéro-relais, changement de téléphone). Les bancs vérifient que les résultats sont justes, pas seulement qu'ils sont rapides.
- **Aucune donnée réelle**, jamais, ni dans le dépôt ni dans les tests.

## Commandes

```bash
npm run typecheck     # tsc --noEmit
npm run test          # vitest (unitaires, Node) ; charge rust/neuronedb-crypto/neuronedb_crypto.wasm
npm run generate      # génération des jeux de données simulés
npm run bench         # bancs de mesure, résultats dans bench/results/ (--size, --engines, --browsers, --label, --cache, --block, --cleanup)
npm run bench:summary # synthèse des résultats
npm run bench:delta   # banc 6 : delta SQLite3MC, écritures et tests de crash (BIGDATA.md §9.4)
npm run dev           # page de banc interactive, port 5179
npm run build:crypto  # recompile le module Rust/WASM (XChaCha20-Poly1305, SIMD128)
npm run test:crypto   # tests natifs du module Rust
```

À créer : `npm run build` (tsc + vite en mode bibliothèque) et `npm run test:browser` (Vitest browser mode : OPFS, Worker, crash).

- `--label` s'ajoute aux noms des fichiers de résultats : sans lui, deux passages du même jour s'écrasent.
- `--cache 16,64,256` (moteurs `segments-*-paged`) : budgets du cache de blocs en clair, en Mio ; la base est importée une fois puis réutilisée. `--block 64,256` : tailles des blocs de scellement, en Kio (une base par taille). `--cleanup` supprime le profil du navigateur après chaque moteur : un profil du jeu large pèse de 0,4 à 3 Go.
- Le binaire `rust/neuronedb-crypto/neuronedb_crypto.wasm` est **versionné**, pour que les tests et les bancs tournent sans chaîne Rust. On ne le régénère (`npm run build:crypto`) qu'après une modification du crate. Il faut pour cela `rustup target add wasm32-unknown-unknown`. Les options de compilation (`+simd128`) sont dans `rust/neuronedb-crypto/.cargo/config.toml`.
- `bench/vendor/sqlite3mc-2.6.1-simd128/` : build officiel de SQLite3MultipleCiphers, réservé aux bancs (provenance et sommes dans son README).

## Règles de dev

### Toujours
- **Mesurer avant d'optimiser.** Toute affirmation de performance s'appuie sur un banc reproductible, dont les résultats sont versionnés dans `bench/results/` avec le navigateur, la machine et la version.
- **Tester la durabilité** de tout ce qui touche au stockage ou au chiffrement : fermeture brutale pendant une transaction, quota atteint, réouverture, mauvaise clé.
- **Toujours passer par des transactions** pour les écritures en lot.
- Gérer les erreurs sans faire tomber l'hôte : messages d'erreur typés côté client, jamais de rejet non capturé.
- **Vérifier la version des dépendances WASM** (`@sqlite.org/sqlite-wasm` ou wa-sqlite, `sqlite-vec`) et leur compatibilité avec OPFS sur Chrome, Firefox et Safari avant de les adopter.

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
