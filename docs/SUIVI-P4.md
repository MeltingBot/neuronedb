# Suivi de la P4 : NeuroneDB dans ZeroNeurone

Liste tenue à jour au fil du travail. `[x]` fait et vérifié, `[ ]` à faire. Pour chaque case cochée, la
preuve est donnée : tests, mesure, ou commit.

Lieux :
- **NeuroneDB** : ce dépôt, branche `feat/segments-graphe`.
- **ZN** : une copie de travail, `~/RetD/zn-neuronedb`, branche `feat/neuronedb`. Le ZN de production n'est
  jamais modifié ; la copie suit ses versions (`git fetch prod`).

Décisions prises :
- une seule base NeuroneDB pour tous les dossiers ;
- Y.js reste la référence des données éditées et de la collaboration ;
- le format courant s'appelle format 3 (DESIGN, décision 16) ;
- ordre de travail : palier 1, puis palier 2 (gros volumes), puis le moteur de requêtes, puis les analyses
  de graphe, puis le classement de la recherche.

## Fait avant le palier 1 (2026-11-08)

- [x] **Éléments et liens derrière une interface** (`GraphStore`). Dépôts, 15 imports, sauvegarde,
  suppression, plugins et pages passent par elle ; Dexie reste le moteur par défaut. Suite e2e
  identique : 117 tests réussis, 4 sautés.
- [x] **Éléments et liens dans NeuroneDB**, derrière un réglage de développement : même contrat de test
  que Dexie. Suite e2e sous NeuroneDB : 116 tests réussis, 5 sautés.
- [x] **Bascules Dexie ↔ NeuroneDB** sans données périmées : un seul marqueur ; la cible est vidée, puis
  remplie depuis la source. Test e2e de trois bascules.
- [x] **Activation et désactivation du chiffrement** avec NeuroneDB : nouvelle base sous la nouvelle clé.
  Test e2e : aucune donnée en clair dans la base chiffrée.
- [x] **Liens sans extrémité** écartés avec un avertissement, sans faire échouer le reste.
- [x] **Effacement réel après la suppression d'un dossier** : journal vidé, puis compaction.
- [x] **Moteur** : `find` avec `in` ; `findIds` et `count` sans relire les documents ; comptage direct
  (900 000 lignes en 145 ms sous Node). Abonnements `neighbors` filtrés.
- [x] **Comptes de l'accueil** gardés entre deux écritures.
- [x] **Schémas** : `docs/modele-donnees.svg` (NeuroneDB) ; `docs/flux-donnees-zn.svg` dans la copie de ZN.

## Palier 1 : plus de Dexie (sauf la clé)

But : toutes les tables de ZN dans la base NeuroneDB, chiffrées, index compris. Y.js reste la référence
des données éditées ; l'usage de ZN ne change pas.

Tables à porter (nombre de fichiers de ZN qui y accèdent directement) :

- [ ] Interface de stockage étendue aux autres tables. Les dépôts passent par elle, comme pour les
  éléments et les liens.
- [ ] `dossiers` (25 fichiers)
- [ ] `views` (8)
- [ ] `reports` (7)
- [ ] `canvasTabs` (6)
- [ ] `savedQueries` (6)
- [ ] `comments` (6) : zone d'import, migrée vers le Y.Doc
- [ ] `assets` (5) : métadonnées des médias ; les fichiers restent dans OPFS
- [ ] `pluginData` (4)
- [ ] `tagSets` (3)
- [ ] `jsonMappings` (2)
- [ ] `customIcons` (2)
- [ ] `_encryptionMeta` **reste hors de NeuroneDB**, dans une petite base IndexedDB : la DEK enveloppée
  qu'elle contient sert à ouvrir NeuroneDB.
- [ ] Écritures sur plusieurs tables atomiques (`writeMany`) : suppression d'un dossier, restauration
  d'une sauvegarde, import.
- [ ] Contrôle de purge étendu à toutes les tables.
- [ ] Bascules et rechiffrement étendus à toutes les tables.
- [ ] Les 4 tables aujourd'hui en clair (tagSets, savedQueries, customIcons, jsonMappings) chiffrées
  dans NeuroneDB.
- [ ] **API des plugins** : `api.db` donne aujourd'hui la base Dexie brute. Décision à prendre : période
  de compatibilité, ou API neutre seule. Vérifier aussi si les écritures d'un plugin par les
  repositories contournent le Y.Doc.
- [ ] **Passage d'une installation existante** (Dexie → NeuroneDB) à l'ouverture de ZN v3, et retour
  arrière possible.
- [ ] Suite e2e entièrement verte sous Dexie et sous NeuroneDB.
- [ ] Mesures dans le navigateur : ouverture, accueil, comptes, suppression d'un dossier.

## Palier 2 : gros volumes

But : ouvrir et parcourir un dossier de 5 M d'événements sans tout charger. Critères proposés : premier
affichage en moins de 3 s ; aucun blocage du thread principal de plus de 100 ms ; mémoire du thread
principal indépendante du volume.

- [ ] Gros dossier ZN généré pour les mesures (données simulées).
- [ ] Imports en masse directement dans NeuroneDB, sans passer par le Y.Doc ; les retouches de
  l'analyste deviennent une surcouche dans le Y.Doc.
- [ ] Canevas : zone visible suivie (`inBox` et `subscribe`), niveau de détail au-delà d'un seuil.
- [ ] Envoi des seules différences aux abonnés (forme décidée avec le canevas).
- [ ] Timeline : fenêtre suivie (`inWindow`), agrégation par période.
- [ ] Carte : zone suivie.
- [ ] Matrice : défilement lu depuis NeuroneDB.
- [ ] Stores Zustand : cache d'une requête suivie pour les gros dossiers.
- [ ] Critères mesurés et consignés.

## Moteur de requêtes (planificateur, P2 du moteur)

- [ ] Requêtes composées génériques dans NeuroneDB : et, ou, non.
- [ ] Conditions non indexables (`contains`, `matches`, `ends`, `like`) filtrées dans le Worker.
- [ ] `within` (à N liens de…) : parcours depuis plusieurs nœuds.
- [ ] `near` : proximité sur les positions.
- [ ] Traduction des requêtes de ZN vers NeuroneDB.
- [ ] Résultats comparés au moteur actuel de ZN sur les mêmes données, puis bascule.

## Analyses de graphe

- [ ] Parcours qui filtrent les arêtes (chemins sous contraintes).
- [ ] Composantes connexes, points d'articulation.
- [ ] Communautés (Louvain).
- [ ] Centralité d'intermédiarité : exacte sur un petit graphe, sur échantillon au-delà.
- [ ] Résultats comparés à graphology sur les mêmes données, puis bascule. Les mises en page restent
  dans ZN.

## Recherche (P3 du moteur)

- [ ] Classement BM25 avec un poids par champ (libellé ×3, tags ×2, comme aujourd'hui).
- [ ] Tolérance aux fautes (mots proches dans le dictionnaire de l'index).
- [ ] Résultats comparés à MiniSearch, puis bascule.

## Transverse

- [ ] Reporter l'étape « éléments et liens derrière une interface » dans le ZN de production (décision
  de l'utilisateur).
- [ ] Échec intermittent de `canvas-link-multiplicity` (aussi sous Dexie, sans lien avec le stockage) :
  à signaler côté ZN.
