# CLAUDE.md — NeuroneDB

Guide de développement de NeuroneDB, à l'usage de Claude Code.

## En bref

**NeuroneDB** est un moteur de base de données NoSQL embarqué dans le navigateur. Ses index natifs couvrent le graphe, l'espace 2D (géographie et canevas), le temps, le texte et les vecteurs. Il tourne dans un Worker, stocke ses données sur OPFS et les chiffre avec une clé fournie par l'application hôte.

- **Statut** : version 0.0.0, non diffusée. **P1 terminée** : le moteur de `src/` est écrit et testé sous Node et dans les navigateurs. En cours : intégration dans ZN (P4), depuis une session sur ZN, suivie dans `docs/SUIVI-P4.md`. Limites assumées : DESIGN §10.
- **v0 = option B** : segments immuables en colonnes, publiés par un manifeste et lus par un cache borné de blocs déchiffrés ; AES-256-GCM (WebCrypto) par blocs compressés ; un delta chiffré en ajout seul, rejoué à l'ouverture puis vidé en segment. NeuroneDB est défini **par son API, pas par son stockage** : le format est versionné.
- **Premier consommateur** : ZeroNeurone (ZN), où il remplacera Dexie. Licence : Apache 2.0 (`LICENSE`, `NOTICE` : bibliothèques embarquées dans `dist/`, à tenir à jour si une dépendance embarquée change).

## Où trouver quoi

| Fichier | Contenu |
|---|---|
| `docs/DESIGN.md` | **Fait foi.** Décisions, requêtes Q1 à Q8, architecture, phases P0 à P6, critères, risques, limites. À tenir à jour à chaque décision. |
| `docs/INTEGRATION.md` | Notice d'usage pour l'hôte (ZN). À tenir à jour avec l'API. |
| `docs/DEV.md` | Aide-mémoire de l'API, besoins de ZN, arborescence, toutes les commandes et options des bancs, jeu de données, étapes de la P4. |
| `docs/BIGDATA.md` | Raisonnement et détail des bancs. |
| `docs/SUIVI-P4.md` | Suivi de l'intégration dans ZN. |
| `docs/RECHERCHE-DECOUVERTE.md` | Mode opératoire de la recherche sur la couche découverte (Q9 à Q14, P5). |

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

## Contraintes venues de ZN (détail : `docs/DEV.md`)

- `open({ key })` accepte une **clé brute** de 32 octets, ou aucune clé. **NeuroneDB ne dérive jamais de clé et ne gère aucun mot de passe.**
- Y.js reste la source de vérité : NeuroneDB est une persistance et un moteur d'index, sans notion de CRDT. Écritures en lot idempotentes.
- **Package ESM, `sideEffects: false`, rien n'est chargé à l'import** ; le Worker n'est créé qu'à `open()`. Aucun WASM.
- Une base n'est ouverte que par un onglet : le second reçoit `BUSY` tout de suite, sauf en mode partagé (`open({ shared: true })`, DESIGN décision 36), où il passe par l'onglet meneur.
- Mêmes versions que ZN : TypeScript ~5.9, Vite 7 (mode bibliothèque), Vitest 4, Playwright. Aucune dépendance à React.

## Principes d'architecture

- **Tout le moteur tourne dans un Worker.** `FileSystemSyncAccessHandle` n'existe que là. Le thread principal ne fait qu'envoyer des requêtes et recevoir des résultats.
- **Le format des segments et le schéma du delta sont versionnés** dès la première ligne, avec des migrations explicites. Une ancienne version de NeuroneDB ne doit **jamais** écrire dans une base plus récente : elle refuse de l'ouvrir en écriture.
- **Lire par blocs, jamais tout charger** : les requêtes passent par le cache borné ; la mémoire allouée doit être bornée elle aussi.
- **TypeScript d'abord** (décision du 2026-11-07). Rust/WASM seulement pour un module dont le besoin est **mesuré**. `rust/neuronedb-crypto` (XChaCha20) est un module de banc : le chiffre de production est AES-GCM via WebCrypto.
- **Les identifiants sont normalisés par l'appelant**, ou par une fonction utilitaire exportée, avant l'indexation (E.164, e-mail, IMEI…).

## Commandes courantes

```bash
npm run typecheck     # tsc --noEmit
npm run test          # vitest (unitaires, Node)
npm run test:browser  # paquet construit, Chromium et Firefox, sans intervention
npm run build         # paquet : dist/index.js, Worker, types
npm run dev           # page de banc interactive, port 5179
```

Bancs, tests de crash, WebKit, fixtures de format, module Rust : `docs/DEV.md`.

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
- Utiliser une donnée réelle, ni dans le dépôt ni dans les tests : le jeu de données est entièrement simulé.
- Laisser des `console.log` de debug.
- Inventer des chiffres de performance ou d'effort : on écrit « non mesuré » à la place.
- Introduire une dépendance lourde au chargement initial du package.

## Lien avec le monorepo

Ce dossier est un **projet séparé**, avec son propre dépôt git. Il n'est **pas** dans les `workspaces` de `neurone/package.json` tant que ZN ne l'utilise pas. Étapes de l'intégration (P4) : `docs/DEV.md`.
