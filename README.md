<div align="center">

# NeuroneDB

**La base de données d'enquête qui tient dans un onglet.**<br>
Documents JSON sans schéma, chiffrés sur le poste, interrogés par le graphe, l'espace, le temps, le texte et les vecteurs.

![Version 1.0.0](https://img.shields.io/badge/version-1.0.0-2563eb)
[![Licence : Apache 2.0](https://img.shields.io/badge/licence-Apache_2.0-2563eb)](LICENSE)
![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9-3178c6?logo=typescript&logoColor=white)
![Module ESM](https://img.shields.io/badge/module-ESM-2563eb)
![Aucun WASM](https://img.shields.io/badge/WASM-aucun-2563eb)
[![Chiffrement : AES-256-GCM](https://img.shields.io/badge/chiffrement-AES--256--GCM-15803d)](#sous-le-capot)

[Exemple](#exemple) · [Fonctions](#ce-quil-sait-faire) · [Installation](#installation) · [Notice de l'API](docs/INTEGRATION.md) · [Conception](docs/DESIGN.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/index-sombre.svg">
  <img src="docs/index-clair.svg" alt="Un même document retrouvé par cinq index : graphe, espace, temps, texte, vecteurs" width="100%">
</picture>

</div>

## Exemple

Quels SMS ont été échangés en mars 2024, et quels numéros sont à deux sauts au plus de celui-ci ?

```ts
const { NeuroneDB } = await import('neuronedb');
const db = await NeuroneDB.open({ name: 'enquete-42', key }); // clé de 32 octets, facultative

await db.ensureCollection('appels', { edges: { from: 'source', to: 'cible', at: 'date' } });
await db.ensureIndex('appels', 'type');
await db.putMany('appels', [
  { id: 'a1', source: '+33600000001', cible: '+33600000002', date: Date.UTC(2024, 2, 5), type: 'sms' },
]);

const mars = [Date.UTC(2024, 2, 1), Date.UTC(2024, 3, 1)] as const;
const { ids } = await db.query('appels', {
  and: [
    { path: 'type', op: 'eq', value: 'sms' },
    { path: 'date', op: 'between', value: [...mars] },
  ],
});
const relies = await db.neighbors('appels', '+33600000001', { depth: 2, window: mars });

await db.close();
```

## Ce qu'il sait faire

| | Besoin | Appels |
|---|---|---|
| **Graphe** | Voisins sur plusieurs sauts, plus court chemin | `neighbors` `reach` `path` |
| | Correspondants d'un nœud, arêtes entre deux nœuds | `contacts` `edgesBetween` |
| **Espace** | Points dans un rectangle, densité par case | `inBox` `gridCount` |
| | Points dans un rayon | `query` avec `near` |
| **Temps** | Ce qui chevauche une période | `inWindow` |
| | Activité d'un nœud par tranche de temps | `histogram` |
| **Texte** | Recherche plein texte, classée par pertinence | `search` |
| | Fragment, motif, orthographe approchée | `query` avec `contains` `regex` `fuzzy` |
| **Vecteurs** | Plus proches voisins de vecteurs fournis par l'application | `similar` `similarText` |
| **Tout combiner** | Et, ou, non, sur n'importe quel champ | `query` |
| **Compter** | Nombre de documents, répartition par valeur | `count` `countBy` |
| **Écrire** | Lots atomiques, chargement en masse, fichiers Parquet | `writeMany` `bulkLoad` `neuronedb/parquet` |
| **Suivre** | Résultat renvoyé dès qu'il change | `subscribe` |
| **Sauvegarder** | Export en flux, copie, récupération d'une base abîmée | `exportCollection` `copy` `recover` |

Paramètres, limites et erreurs de chaque appel : [notice de l'API](docs/INTEGRATION.md).

## Sous le capot

- **Rien ne bloque la page.** Le moteur tourne dans un Worker, créé seulement à `open()`.
- **La mémoire reste bornée.** Les données sont lues par blocs, à travers un cache de 64 Mio réglable.
- **Tout reste sur le poste.** Les fichiers vivent dans OPFS, le stockage privé du navigateur.
- **La clé appartient à l'application.** Avec une clé, données, index et journal sont chiffrés. Le moteur
  ne dérive aucune clé et ne voit aucun mot de passe.
- **Une base, un onglet, ou plusieurs.** Le second onglet est refusé, sauf en mode partagé
  (`open({ shared: true })`).
- **Le format est versionné.** Une base plus ancienne (formats 9 à 12) ne migre qu'avec l'accord de
  l'application.

Schéma complet d'une base sur le disque : [structure-base.svg](docs/structure-base.svg).

## Installation

Le paquet se construit depuis le dépôt (Node 22 ou plus) :

```bash
npm install && npm run build && npm pack   # neuronedb-1.0.0.tgz
```

Puis, dans l'application : `npm install chemin/vers/neuronedb-1.0.0.tgz`.

Navigateurs : Chrome, Edge et les autres navigateurs Chromium, Firefox. Safari n'est pas encore validé.

## Développer

```bash
npm run dev         # page de banc interactive
npm run typecheck
npm run test
npm run build
```

Autres commandes et options : [DEV.md](docs/DEV.md). Les données de test sont **entièrement simulées** :
aucune donnée réelle n'entre dans le dépôt.

<details>
<summary>Arborescence du dépôt</summary>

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
```

</details>

## Documentation

| Document | Pour |
|---|---|
| [INTEGRATION.md](docs/INTEGRATION.md) | utiliser NeuroneDB dans une application |
| [DESIGN.md](docs/DESIGN.md) | comprendre les décisions, l'architecture et les limites (fait foi) |
| [DEV.md](docs/DEV.md) | retrouver une commande, une option de banc, l'aide-mémoire de l'API |
| [BIGDATA.md](docs/BIGDATA.md) | lire les bancs et leurs résultats |
| [SUIVI-P4.md](docs/SUIVI-P4.md) | suivre l'intégration dans ZeroNeurone |
| [RECHERCHE-DECOUVERTE.md](docs/RECHERCHE-DECOUVERTE.md) | suivre la recherche sur la couche découverte |

## Licence

[Apache 2.0](LICENSE). Le paquet construit embarque des bibliothèques sous licence MIT : voir [NOTICE](NOTICE).
