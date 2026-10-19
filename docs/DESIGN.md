# NeuroneDB — Conception

Statut : POC, phase P0. Générateur de données (§6) et bancs de référence (§7.1) en place ; résultats dans `bench/results/`. Dernière mise à jour : 2026-10-19.

## 1. Objectif

NeuroneDB est une base de données **NoSQL embarquée dans le navigateur**, dont les index sont pensés pour des données qui combinent trois dimensions :
- **le graphe** : qui est lié à qui ;
- **l'espace** : où ;
- **le temps** : quand.

S'y ajoutent le **texte** et les **vecteurs** (recherche sémantique).

Les moteurs généralistes traitent bien une seule de ces dimensions à la fois. Une base relationnelle peine sur les parcours à plusieurs sauts, une base graphe sur l'espace et le temps, une base analytique sur le graphe. Or les questions d'analyse (enquête, renseignement, forensique, fraude) croisent presque toujours les trois.

Contraintes de conception :
- **Local d'abord.** Il fonctionne hors ligne, les données restent sur le poste, il est chiffré au repos quand une clé est fournie.
- **Sans schéma imposé.** Documents JSON à propriétés libres. Les index se déclarent à l'exécution.
- **Volumes visés.** Des millions d'événements (dizaines de millions à terme) sur un poste standard, sans jamais tout charger en mémoire.
- **Générique.** Aucune notion métier propre à une application.

Faisabilité : WASM, OPFS (Origin Private File System) et les Workers permettent aujourd'hui des moteurs lourds dans le navigateur. Des modèles d'IA y tournent déjà. Les vraies limites sont la mémoire par onglet et les quotas de stockage, pas la puissance de calcul.

## 2. Requêtes de référence

| # | Requête | Dimensions |
|---|---|---|
| Q1 | Qui a été en contact avec A **et** avec B ? (voisins communs) | graphe |
| Q2 | Voisins à 2 et 3 sauts de A, entre deux dates | graphe + temps |
| Q3 | Plus court chemin entre A et B | graphe |
| Q4 | **Co-présence** : qui était à moins de 500 m de A entre 22 h et 23 h, et a été en contact avec B dans la semaine ? | espace + temps + graphe |
| Q5 | Tout ce qui s'est passé dans cette zone (polygone) pendant ce créneau | espace + temps |
| Q6 | Histogramme d'activité d'un identifiant, par heure et par jour | temps (agrégat) |
| Q7 | Messages sur le même sujet que celui-ci, envoyés par les voisins à 2 sauts de A le mois dernier | texte (sémantique) + graphe + temps |
| Q8 | Documents dont la position 2D tombe dans un rectangle donné (fenêtre d'affichage d'un canvas) | 2D |

Q4 est la requête de référence : en SQL, elle enchaîne une jointure spatiale, une jointure temporelle et une requête récursive.

Q8 montre que l'index 2D ne sert pas qu'à la géographie. Toute application qui affiche un espace 2D (canvas, plan, schéma) peut ne charger que ce qui est visible.

## 3. État de l'art (au 2026-10-19)

| Option | Statut | Ce qu'on en retient |
|---|---|---|
| **Kùzu** (base graphe embarquée, Cypher, WASM) | Dépôt archivé le 2025-10-10 (dernière version 0.11.3), après un rachat révélé en février 2026. Forks RyuGraph et LadybugDB ; build WASM maintenu non confirmé. | Écarté. **Leçon : ne pas dépendre d'un tiers pour le cœur.** |
| **SQLite WASM** (VFS `opfs-sahpool`) | Stable, maintenu par l'équipe SQLite. Build officiel `@sqlite.org/sqlite-wasm` 3.53.4 (`3.53.4-build2`, vérifié le 2026-10-19 avec `PRAGMA compile_options`) : **FTS5, R*Tree, JSON, fonctions mathématiques, `dbstat` et `sqlite_dbpage` présents**, taille de page par défaut 8192. | **Socle de stockage de la v0.** |
| **DuckDB-WASM + spatial** | Extension spatial disponible en WASM. Extension graphe DuckPGQ en WASM non confirmée. | Analytique uniquement. Pas un moteur transactionnel. |
| **RxDB, PouchDB** | NoSQL orienté documents | Aucun index graphe, géographique ou temporel natif. |
| **SurrealDB WASM** | Multi-modèle | Écarté : il dépend d'un moteur tiers. |

## 4. Principe : NeuroneDB se définit par son API, pas par son stockage

- **v0 = surcouche de SQLite WASM.** SQLite stocke les données et garantit leur durabilité (journal, reprise après crash), c'est-à-dire la partie la plus risquée d'un moteur. NeuroneDB y ajoute les index spécialisés, le planificateur et l'API.
- **Plus tard, et seulement si les mesures le montrent**, un noyau de stockage maison (arbre LSM sur OPFS) pourra remplacer SQLite **derrière la même API**. Les applications clientes n'auront rien à changer.
- **Points de comparaison** pour vérifier le gain à chaque phase : IndexedDB (via Dexie), et SQLite WASM utilisé seul.

## 5. Architecture v0

### Exécution
- **Tout le moteur tourne dans un Worker.** `FileSystemSyncAccessHandle`, l'accès synchrone à OPFS, n'existe que là.
- Côté thread principal, un client léger (proxy RPC) envoie les requêtes, reçoit les résultats et gère les abonnements.
- Le package ne charge rien au moment de l'import : SQLite WASM (environ 1 Mo) n'est téléchargé qu'à l'appel de `open()`.

### Modèle de données
- **Collections de documents JSON** sans schéma imposé.
- **Arêtes** : un document peut être déclaré comme arête (`from`, `to`, `type`, dates). Il est alors indexé aussi dans l'index de voisinage.
- **Événement** : document horodaté de la forme `(src, dst?, type, t_début, t_fin?, position?)`. Exemples : un appel, un bornage, une transaction, une connexion.
- **Normalisation des identifiants** (E.164, e-mail, IMEI, IBAN, IP…). Des fonctions utilitaires sont exportées, que l'appelant applique avant d'écrire.

### Stockage
- **SQLite WASM sur OPFS.** Le VFS est à choisir en P1 : `opfs-sahpool` du build officiel, ou celui de wa-sqlite.
- **Documents** : une table par collection, avec `id`, le corps JSON et des colonnes extraites pour les champs indexés. Les propriétés libres peuvent être indexées à la demande grâce aux index sur expression (`json_extract`).
- **Chiffrement par page** avec une **clé brute fournie par l'hôte** (32 octets). NeuroneDB ne dérive jamais de clé et ne gère aucun mot de passe. Deux pistes, à comparer en P1 :
  - un VFS qui chiffre chaque page en AEAD, en utilisant les octets réservés par page (« reserved bytes ») pour le nonce et le tag, comme SQLCipher ;
  - un build WASM de SQLite3MultipleCiphers.
  
  Le chiffrement par page couvre **aussi les index et le journal**.
- Écritures dans des transactions. **Schéma versionné** dès la v0, avec des migrations explicites. Une version plus ancienne de NeuroneDB refuse d'ouvrir en écriture une base plus récente.

### Index
1. **Primaires et secondaires** : clé primaire, et index sur expression déclarés à l'exécution (`ensureIndex`).
2. **Voisinage** : table `edges(src, dst, type, t, id)` sans rowid, indexée sur `(src, type, t)` et `(dst, type, t)`. Requêtes Q1 à Q3.
   - **Apport propre de NeuroneDB** : un cache de voisinage compact (format CSR) en mémoire dans le Worker. Il sert les parcours à plusieurs sauts et les nœuds très connectés (standards, antennes, comptes collecteurs), sur lesquels les requêtes SQL récursives s'effondrent.
3. **2D** : tables virtuelles R*Tree, une pour la géographie et une pour les coordonnées arbitraires (canvas). Repli : une colonne de cellule H3, indexée. Requêtes Q4, Q5 et Q8.
4. **Temps** : index sur l'instant, plus un R*Tree à une dimension `(début, fin)` pour les intervalles. Il répond directement à « quels intervalles recoupent cette fenêtre ». Requêtes Q2 et Q4 à Q6.
   - **Précision** : le R*Tree standard stocke des flottants 32 bits. Un horodatage en millisecondes y est décalé de près d'une minute (mesuré : 54 s d'écart). On utilise donc `rtree_i32` avec des **secondes** (exact jusqu'en 2038, ou avec un décalage d'origine au-delà), et on refiltre sur la valeur exacte de la table principale.
   - Même chose pour l'espace : le R*Tree arrondit vers l'extérieur, il donne des **candidats**, et le filtre exact (distance, polygone) s'applique ensuite.
5. **Plein texte** : FTS5.
6. **Vectoriel** : `sqlite-vec` si son build WASM convient, sinon un index HNSW en Rust/WASM dont les données sont stockées dans une table SQLite. Les vecteurs sont quantifiés (int8 ou binaires).
   - Les embeddings sont calculés par un **`EmbeddingProvider` injecté par l'hôte**. NeuroneDB n'embarque aucun modèle. Sans fournisseur, l'index vectoriel reste inactif.
   - Requête Q7.

### Requêtes
- **Une API de composition, pas un langage de requête** :
  - accès aux documents : `get`, `find` ;
  - graphe : `neighbors`, `commonNeighbors`, `path` ;
  - espace et temps : `inArea`, `inViewport`, `inWindow`, `coPresence`, `histogram` ;
  - sémantique : `similar`.
- **Planificateur** : il estime la sélectivité de chaque contrainte (taille de la fenêtre temporelle, surface de la zone, degré du nœud). Il part de l'index le plus sélectif, puis filtre avec les autres. Pour Q7, il réduit d'abord les candidats par le graphe et le temps, puis lance la recherche vectorielle sur ce sous-ensemble.
- **Requêtes réactives** : `subscribe(query, callback)`. Les notifications sont groupées par lot. L'hôte peut s'en servir comme cache d'affichage.
- **Pagination et limites** systématiques. Aucune requête ne renvoie un volume non borné.
- **Ne pas laisser le planificateur de SQLite choisir l'ordre des jointures du graphe.** Mesuré en P0 : pour l'expansion d'un front (table temporaire jointe aux appels sur `(caller, ts)`), SQLite préfère l'index sur `ts` et sonde le front à chaque ligne. Quand la fenêtre couvre toute la période, il lit toute la table (×12 sur Q1 dès le jeu small). Le `CROSS JOIN`, qui impose de partir du front, corrige le plan. Le planificateur de NeuroneDB doit fixer lui-même l'ordre d'exécution, comme prévu.
- **Export en flux** d'une collection, pour que l'hôte puisse produire ses propres archives sans dépendre du format interne.

### Langage
La v0 est écrite surtout en **TypeScript**, au-dessus de SQLite. Rust/WASM n'est utilisé que pour un module dont le besoin est **mesuré** : parcours de graphe sur les nœuds très connectés, HNSW, FST pour un dictionnaire d'identifiants (crates candidates `fst`, `h3o`, une implémentation HNSW ; compilation `wasm32` à vérifier).

## 6. Jeu de données de test : entièrement simulé

- **Volumes** : environ 200k identifiants, 5 M d'événements, 2 M de positions, sur un an. Trois tailles paramétrables (petit, moyen, 5 M).
- **Structure réaliste** : degrés en loi de puissance, positions d'antennes, rythmes jour/nuit.
- **Formats réalistes** :
  - **relevés d'appels** de type opérateur : appelant, appelé, horodatage, durée, type, cellule, IMEI ;
  - **points GPS** de type extraction de téléphone : EXIF, historiques de localisation, bornages.
- **Texte** : environ 1 M de messages courts, générés à partir de modèles de phrases par thème (logistique, rendez-vous, argent, banal).
- **Vérité de terrain injectée** : un réseau caché de 8 personnes qui se retrouvent chaque jeudi soir, un numéro-relais, un changement de téléphone. Les bancs vérifient que les résultats sont **justes**, et pas seulement qu'ils sont rapides.
- **Graine fixe**, pour que chaque tirage soit reproductible.
- **Aucune donnée réelle**, jamais.

### Implémentation (`generator/`, `npm run generate -- --size small|medium|large [--seed …] [--out …]`)

- **Format de sortie : NDJSON découpé en fichiers de 500 000 lignes** (`calls-0000.ndjson`…), plus `manifest.json` (graine, période, compteurs, liste des fichiers) et `ground-truth.json`. Un banc peut ainsi importer en flux sans jamais tout charger. Les types sont dans `generator/types.ts`.
- **Plages d'identifiants qui ne peuvent pas être réelles** : MSISDN sous l'indicatif `+999` (réservé par l'UIT, attribué à aucun pays), IMEI de 15 chiffres avec clé de Luhn et TAC commençant par `00` (terminaux de test), cellules sous MCC/MNC `001-01` (réseau de test).
- **Période** : l'année 2025, horodatages en millisecondes UTC.
- **Volumes** (fond, le scénario caché ajoute quelques centaines d'enregistrements) :

  | Taille | Identifiants | Cellules | Appels | Positions | Messages |
  |---|---|---|---|---|---|
  | small | 2 000 | 450 | 50 000 | 20 000 | 10 000 |
  | medium | 20 000 | 1 800 | 500 000 | 200 000 | 100 000 |
  | large | 200 000 | 9 000 | 5 000 000 | 2 000 000 | 1 000 000 |

- **Structure** : communautés de 30 personnes (60 % des contacts), attachement préférentiel pour le reste (degrés entrants en loi de puissance), 5 à 20 numéros de service très connectés, domicile et travail rattachés à des sites d'antennes, rythme horaire et hebdomadaire.
- **Vérité de terrain** : 8 membres sans aucun appel direct entre eux, qui passent par un numéro-relais ; 48 rendez-vous le jeudi soir (21 h 15 à 23 h 10 UTC) au même endroit, avec des présents et des absents connus ; un membre change de numéro le 2025-07-14 en gardant son IMEI et ses contacts ; les identifiants des messages du réseau. Les tests `tests/unit/generator.test.ts` vérifient chacun de ces faits sur le jeu small, ainsi que la reproductibilité (même graine → mêmes octets).
- **Mesures du générateur** (Node 24.21, Linux, 2026-10-19) : small 0,2 s, medium 2 s, large 26 s pour 1,2 Go sur disque et 500 Mo de mémoire au maximum. Sur le jeu large : degré médian d'une personne 11, p99 74, maximum 8 467 ; services autour de 6 400 ; voisinage à 2 sauts p50 6 730 nœuds, p95 28 422, maximum 105 333 (échantillon de 200 nœuds).

## 7. Phases

Règle : on ne passe à la phase suivante que si la précédente justifie de continuer.

| Phase | Contenu | Condition pour continuer |
|---|---|---|
| **P0** | Générateur de données + bancs de référence : IndexedDB (Dexie) et SQLite WASM seul, sur les opérations courantes (écriture en lot de 20k documents, ouverture, mise à jour et suppression de 500) et sur Q1 à Q8. Pour Q7, sans fournisseur d'embeddings, la P0 mesure seulement la partie plein texte (FTS5) combinée au graphe et au temps ; la partie sémantique est mesurée en P3. | Chiffres de référence obtenus |
| **P1** | Stockage v0 : VFS OPFS, chiffrement par page, schéma, API de base, **tests de crash** (fermeture pendant une transaction, quota atteint, mauvaise clé, réouverture) | Gain net par rapport à IndexedDB chiffré |
| **P2** | Index voisinage, temps et 2D, planificateur, cache de voisinage | Seuil de référence Q2 atteint |
| **P3** | FTS5, vecteurs, `EmbeddingProvider` | Seuils de Q7 atteints |
| **P4** | Intégration dans une première application hôte | Usage de l'hôte inchangé, base de 5 M d'événements navigable |
| P5 | Noyau de stockage maison (LSM sur OPFS) | Uniquement si SQLite est mesuré comme le facteur limitant |
| P6 | Réplication par journal d'opérations | Recherche |

### 7.1 Bancs P0 (`bench/`, `npm run bench -- --size … --engines sqlite,sqlite-cache,dexie --browsers chromium,firefox`)

**Méthode.**
- Tout tourne dans un Worker, sur un profil de navigateur neuf et persistant (Playwright). Import NDJSON en flux, par lots de 10 000 lignes, une transaction par lot, index créés **avant** l'import.
- Les algorithmes de Q1 à Q8 sont communs aux moteurs (`bench/queries.ts`). Chaque moteur ne fournit que des accès élémentaires avec ses propres index. Parcours de graphe niveau par niveau, front découpé en paquets de 2 000.
- 1 cas de chauffe, puis 20 cas aux paramètres tirés avec une graine fixe (5 pour Q3). Budget de 120 s par requête : au-delà, la série s'arrête et le nombre de cas est noté.
- **Justesse** : chaque requête vérifie un fait de la vérité de terrain, et les empreintes des résultats sont comparées entre moteurs. Sur small, medium et large, **les trois configurations donnent les mêmes résultats et tous les contrôles passent.**
- Configurations : **Dexie** 4.4.6, avec index composés `[caller+ts]`, `[callee+ts]`, `[msisdn+ts]`, un index multiEntry de mots et aucun index spatial ; **SQLite WASM seul** 3.53.4, avec `opfs-sahpool`, index B-tree, R*Tree, FTS5, `ANALYZE` après import, `temp_store = MEMORY` et `CROSS JOIN` (§5), dans ses réglages par défaut (cache de 2 Mo) ; **SQLite avec un cache de 64 Mo**.
- Limites : Q2 porte sur une fenêtre de 30 jours (le cas difficile, 2 sauts sur toute l'année depuis un nœud très connecté, reste à ajouter) ; Q8 n'est pas paginé et renvoie de 2 400 à 35 000 positions par fenêtre ; Q7 ne mesure que le plein texte.

**Résultats de référence, jeu large** (5 M d'appels, 2 M de positions, 1 M de messages). Chromium 156.0.8078.4 (Playwright 1.64.1), Linux 7.0, 2026-10-19, fichiers `bench/results/2026-10-19-large-*`. p95 en ms, sauf mention.

| Mesure | Dexie | SQLite (défaut) | SQLite (cache 64 Mo) |
|---|---|---|---|
| Import des 5 M d'appels | 983 s | 2 015 s | 1 457 s |
| Import complet | 1 626 s | 2 631 s | 1 969 s |
| Taille sur disque | 1 669 Mo (estimation) | 1 503 Mo (fichier) | 1 503 Mo (fichier) |
| Écriture de 20 000 documents en 1 lot (p50) | 8 223 | 3 632 | 2 474 |
| Ouverture + première lecture (p50) | 1,6 | 1,2 | 1,1 |
| Mise à jour de 500 par id (p50) | 183 | 5,8 | 7,3 |
| Suppression de 500 par id (p50) | 77 | 71 | 70 |
| Q1 voisins communs, toute l'année | 38 | 17 | 12 |
| Q2 2 sauts, 30 jours | 31 | 17 | 15 |
| Q2 3 sauts, 30 jours | 420 | 50 | 38 |
| Q3 plus court chemin, 4 sauts au plus | 11 451 | 2 915 | 2 941 |
| Q4 co-présence | 30 | 1,3 | 1,6 |
| Q5 zone et créneau | 11 | 0,5 | 0,6 |
| Q6 histogramme | 6,4 | 0,3 | 0,6 |
| Q7 plein texte, 2 sauts, 30 jours | 1 640 | 69 | 81 |
| Q8 fenêtre 2D, toute l'année | 18 846 (6 cas sur 20) | 251 | 203 |

**Constats.**
- **Import : IndexedDB (Chromium, LevelDB) est le plus rapide à cette taille.** SQLite avec ses index maintenus ligne par ligne s'effondre quand les index dépassent le cache : de 9 000 lignes/s au premier million d'appels à moins de 2 700 lignes/s ensuite. Le cache de 64 Mo repousse le mur sans le supprimer. Sur medium (500 000 appels), SQLite importait au contraire plus vite que Dexie. L'import en masse (index créés après le chargement) n'a pas encore été mesuré : c'est le premier point à mesurer pour la P1.
- **Requêtes : SQLite est de 2 à 80 fois plus rapide que Dexie**, et l'écart grandit avec ce que Dexie doit filtrer en JavaScript : espace sans index (Q8 ×80), texte filtré après coup (Q7 ×20), front de graphe interrogé nœud par nœud (Q2 à 3 sauts ×8).
- **Au-dessus des seuils proposés, même avec SQLite** : Q3 (2,9 s pour 500 ms), à cause de la croissance du front à 4 sauts sur toute l'année, ce qui plaide pour le cache de voisinage en mémoire (P2) et un parcours bidirectionnel ; Q8 (200 à 250 ms pour 100 ms), qui renvoie un volume non borné et doit être paginé avant d'être jugé.
- **Les estimations de stockage du navigateur ne sont pas fiables pour OPFS** : Chromium annonce 2 432 Mo pour un fichier de 1 503 Mo (inventaire OPFS dans les résultats), Firefox annonce moins que le fichier sur medium. On compare la taille réelle des fichiers.
- **Firefox** : medium mesuré (`bench/results/2026-10-19-medium-*-firefox.json`), large pas encore. Firefox arrondit `performance.now()` à la milliseconde sans isolation cross-origin : ses chiffres de moins de quelques ms ne sont pas exploitables.

## 8. Critères de validation

| Critère | Seuil |
|---|---|
| **Q2, 2 sauts sur 5 M d'événements (seuil de référence, validé)** | **p95 < 100 ms** |
| Q1, Q5, Q8 | p95 < 100 ms (proposé) |
| Q3, Q4 | p95 < 500 ms (proposé) |
| Q7 après filtrage par le graphe et le temps | p95 < 300 ms, et les scénarios injectés dans les 20 premiers résultats (proposé) |
| Opérations courantes (P1, chiffré contre IndexedDB chiffré) | meilleures qu'IndexedDB (proposé) |
| Import de 5 M d'événements, index compris | quelques minutes, dans le Worker (proposé) |
| Mémoire du Worker | < 500 Mo (proposé) |
| Surcoût du chiffrement | < 30 % (proposé) |

Seul le seuil de référence est validé. Les autres sont à ajuster après la P0. Mesures de référence (Dexie et SQLite seul) : §7.1. Le seuil de référence de Q2 n'est pas encore testé dans son cas difficile (toute l'année, nœud très connecté). **Non mesurés** : mémoire du Worker, surcoût du chiffrement, Q7 sémantique, import en masse.

## 9. Risques

- **Fiabilité des données.** SQLite garantit la durabilité, mais **le VFS de chiffrement est notre code**, et un bug à cet endroit peut corrompre des pages. Les tests de crash sont donc obligatoires dès la P1. Ce risque devient majeur si la P5 est lancée.
- **Mémoire par onglet.** Les moteurs embarqués plantent quand ils dépassent les limites du navigateur. Il faut lire par blocs et ne jamais tout charger.
- **Quotas OPFS, Safari.** Les quotas varient selon les navigateurs, et les données peuvent être évincées sans `navigator.storage.persist()`.
- **Compatibilité entre versions.** Format versionné, et une version ancienne ne doit jamais corrompre une base plus récente.
- **Effort.** La v0 est surtout du code bien spécifié et mesurable. Un noyau maison (P5) resterait long, parce que valider la durabilité demande du temps réel d'exécution. Aucune durée n'est chiffrée avant la P0.
- **Compatibilité des navigateurs.** OPFS et `SyncAccessHandle` ne se comportent pas de la même façon sous Chrome, Firefox et Safari. Il faut mesurer sur chacun.

## Sources

- Kùzu : [README kuzudb/kuzu](https://cdn.jsdelivr.net/gh/kuzudb/kuzu@master/README.md), [PyPI kuzu](https://pypi.org/project/kuzu/), [RyuGraph](https://blog.ryugraph.io/posts/introducing-predictable-labs-and-ryugraph)
- DuckDB-WASM : [Extensions for DuckDB-Wasm](https://duckdb.org/2023/12/18/duckdb-extensions-in-wasm.html), [doc des extensions WASM](https://www.duckdb.org/docs/current/clients/wasm/extensions.html)
- SQLite WASM : [building.md](https://sqlite.org/wasm/doc/trunk/building.md)
- IA dans le navigateur : [guide Intel](https://www.intel.com/content/www/us/en/developer/articles/technical/web-developers-guide-to-in-browser-llms.html)
