# NeuroneDB

Moteur de base de données NoSQL embarqué dans le navigateur, pour des données d'enquête : documents JSON
sans schéma, avec des index natifs sur le **graphe**, l'**espace** (carte, canevas), le **temps**, le
**texte** et les **vecteurs**. Il tourne dans un Worker, stocke ses données sur OPFS et les chiffre avec
une clé fournie par l'application.

> Statut : **0.0.0, en développement, non diffusé.** Le moteur est écrit et testé sous Node, Chromium et
> Firefox ; il a été essayé sous le WebKit de Playwright (hors mode partagé), pas sous Safari. Son
> intégration dans ZeroNeurone, son premier consommateur, est en cours. Le format de
> stockage est versionné (format 13) ; les bases des formats 9 à 12 se migrent, avec l'accord de
> l'application.

## Ce qu'il fait

- **Documents JSON** `{ id, ... }` par collections, lus par id ou parcourus, écrits par lots : `putMany`,
  `writeMany` (atomique sur plusieurs collections, avec écriture conditionnelle par `expect`), `bulkLoad`
  pour remplir une collection neuve en masse.
- **Requêtes composées** (`query`) : et, ou, non ; égalité, listes, intervalles, présence, texte contenu,
  début, fin, expression régulière (en temps linéaire), texte approché, distance. Une condition porte sur
  un chemin ou une expression de valeur (repli sur un autre champ, choix dans une liste d'objets,
  conversion en nombre, instant, jour…). Le planificateur sert ce qu'il peut par les index et revérifie
  le reste ; `indexOnly` refuse de tout relire.
- **Index** déclarés à l'exécution :
  - de champ, sur un chemin ou une expression, avec ou sans repli des majuscules et des accents, par clé
    pour les listes `[{ key, value }]` ;
  - de morceaux de mots (trigrammes) et de mots, pour `contains`, `starts`, `ends`, `regex` et `fuzzy` ;
  - géographique (`near`, pôles et antiméridien compris) et de points 2D (`inBox`, `gridCount`) ;
  - d'intervalles de temps (`inWindow`) ;
  - plein texte (`search`, avec classement BM25 par `rank`) ;
  - de vecteurs (`similar`, `similarText`) : plus proches voisins de vecteurs calculés par l'application,
    gardés quantifiés (int8), préfiltrés par des ids ou une requête.
- **Graphe** : une collection peut être déclarée d'arêtes (`from`, `to`, date facultative). Les lectures
  acceptent une fenêtre de temps :
  - parcours : voisinage sur plusieurs sauts (`neighbors`, `reach`), plus court chemin (`path`) ;
  - arêtes : entre deux nœuds (`edgesBetween`), dans un ensemble de nœuds (`edgesAmong`), ou de
    plusieurs nœuds en un appel (`entriesOf`) ;
  - synthèse : correspondants d'un nœud avec le sens (`contacts`), histogramme dans le temps
    (`histogram`), nœuds au voisinage proche (`similarNodes`).
- **Comptages** sans relire les documents : `count`, et `countBy` par valeur d'un champ indexé.
- **Abonnements** (`subscribe`) : le résultat d'une requête, renvoyé quand il change, par lot d'écritures.
- **Sauvegarde et réparation** : export en flux d'une image figée (`exportCollection`), lisible sans le
  moteur ; copie brute d'une base (`NeuroneDB.copy`) ; récupération de ce qui reste lisible d'une base
  abîmée (`NeuroneDB.recover`).
- **Lecture de fichiers Parquet** (`neuronedb/parquet`, point d'entrée à part), pour les imports massifs.

## Comment il est fait

- **Segments immuables en colonnes**, écrits une fois puis publiés par un manifeste, lus à travers un
  **cache borné de blocs déchiffrés** (64 Mio par défaut) : rien de volumineux n'est chargé à l'ouverture.
- **Delta** : petit journal en ajout seul, rejoué en mémoire à l'ouverture, fusionné à la lecture, vidé
  en segment ; compaction par niveaux.
- **Chiffrement AES-256-GCM** (WebCrypto) des données, index et journal compris ; les segments le sont
  par blocs de 64 Kio, compressés d'abord. La clé brute (32 octets) vient de l'application : le
  moteur ne dérive aucune clé et ne gère aucun mot de passe. Sans clé, rien n'est chiffré ; un CRC-32 par
  bloc détecte la corruption.
- **Un onglet par base** (verrou Web Locks) : un second reçoit `BUSY` tout de suite. En **mode partagé**
  (`open({ shared: true })`), les onglets suivants passent par le premier, et l'un
  d'eux prend la relève quand le premier se ferme.
- **Paquet ESM** : rien n'est chargé à l'import, le Worker n'est créé qu'à `open()`, aucun WASM.
- **Erreurs typées** (`NeuroneDBError.code`) : `BUSY`, `WRONG_KEY`, `CONFLICT`, `QUOTA`, `CORRUPT`…
- **Aucune notion métier** : collections, documents, arêtes, positions, instants, textes. L'adaptation à
  une application vit dans l'application.

Schéma d'une base sur le disque : [docs/structure-base.svg](docs/structure-base.svg).

## Exemple

```ts
const { NeuroneDB } = await import('neuronedb');
const db = await NeuroneDB.open({ name: 'enquete-42', key }); // key : Uint8Array de 32 octets, ou rien

// Une collection d'arêtes se déclare avant sa première écriture
await db.ensureCollection('appels', { edges: { from: 'source', to: 'cible', at: 'date' } });
await db.ensureIndex('appels', 'type');
await db.putMany('appels', [
  { id: 'a1', source: '+33600000001', cible: '+33600000002', date: Date.UTC(2024, 2, 5), type: 'sms' },
]);

const [t0, t1] = [Date.UTC(2024, 2, 1), Date.UTC(2024, 3, 1)]; // mars 2024
const { ids } = await db.query('appels', {
  and: [
    { path: 'type', op: 'eq', value: 'sms' },
    { path: 'date', op: 'between', value: [t0, t1] },
  ],
});
const voisins = await db.neighbors('appels', '+33600000001', { depth: 2, window: [t0, t1] });
await db.close();
```

La notice complète de l'API, pour l'application hôte, est dans [docs/INTEGRATION.md](docs/INTEGRATION.md).

## Développer

Node 22 ou plus.

```bash
npm install
npx playwright install chromium firefox   # une fois, pour test:browser et les bancs
npm run typecheck     # TypeScript
npm run test          # tests sous Node (Vitest)
npm run test:browser  # paquet construit, dans Chromium et Firefox : onglets, coupures, mémoire
npm run build         # paquet : dist/index.js, Worker, types
npm run generate      # jeux de données simulés (data/, ignoré par git)
npm run bench         # bancs de mesure, résultats dans bench/results/
npm run dev           # page de banc interactive (port 5179)
```

Les données de test sont **entièrement simulées** (générateur à graine fixe : fadettes, positions,
messages, avec une vérité de terrain injectée) ; aucune donnée réelle n'entre dans le dépôt.

Toutes les commandes et leurs options (WebKit, tests de crash, module Rust) : [docs/DEV.md](docs/DEV.md).

## Arborescence

```
src/
  index.ts        API publique (thread principal)
  client/         appels vers le Worker, validation des documents, mode partagé
  worker/         point d'entrée du Worker
  engine.ts       moteur : collections, exécution des requêtes, graphe, abonnements
  storage/        segments, points, trigrammes, vecteurs, manifeste, cache, compaction, copie, migrations
  delta/          journal en ajout seul
  crypto/         AES-GCM par blocs, hiérarchie de clés
  indexes/        champs, expressions, trigrammes, géographie, plein texte, adjacence
  planner/        requêtes composées, expressions de valeur, expressions régulières
  parquet/        lecture de fichiers Parquet (neuronedb/parquet)
generator/        jeux de données simulés
bench/            bancs (moteur, prototypes, Dexie, SQLite WASM) et leurs résultats
rust/             modules Rust/WASM des bancs, absents du paquet
tests/            unit/ (Node), browser/ (navigateurs), fixtures/ (une base figée par format)
docs/             conception, notice, bancs, suivi (ci-dessous)
```

## Documents

- [docs/DESIGN.md](docs/DESIGN.md) (fait foi) : décisions, requêtes de référence, architecture,
  phases, limites.
- [docs/INTEGRATION.md](docs/INTEGRATION.md) : comment une application ouvre, écrit, interroge, migre.
- [docs/DEV.md](docs/DEV.md) : aide-mémoire de l'API, commandes et options des bancs, jeu de données.
- [docs/BIGDATA.md](docs/BIGDATA.md) : raisonnement et détail des bancs.
- [docs/SUIVI-P4.md](docs/SUIVI-P4.md) : suivi de l'intégration dans ZeroNeurone.
- [docs/RECHERCHE-DECOUVERTE.md](docs/RECHERCHE-DECOUVERTE.md) : mode opératoire de la recherche sur la
  couche découverte (P5).

## Licence

[Apache 2.0](LICENSE). Le paquet construit embarque des bibliothèques sous licence MIT : voir [NOTICE](NOTICE).
