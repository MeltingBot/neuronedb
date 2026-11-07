# NeuroneDB — Conception

Statut : POC, P0 terminée. Générateur de données (§6) et bancs de référence (§7.1) en place ; résultats dans `bench/results/`. Dernière mise à jour : 2026-11-07.

> **Réorientation en réflexion** : [BIGDATA.md](BIGDATA.md) propose un moteur relationnel-vectoriel (segments en colonnes immuables, algèbre creuse, plongements, statistiques et motifs, noyau Rust/WASM, chiffrement natif de tout le format). Il remet en question la v0 sur SQLite (§4 et §5), le chiffrement par VFS (§5) et « TypeScript d'abord » (§5, Langage). Tant que les bancs de BIGDATA.md §9 n'ont pas tranché, ce document reste la référence.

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

*Remis en question : voir [BIGDATA.md](BIGDATA.md) §1 et §8. Le principe d'une API indépendante du stockage est conservé ; la v0 sur SQLite ne l'est peut-être pas.*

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

*Remis en question : segments immuables et chiffrement natif du format, voir [BIGDATA.md](BIGDATA.md) §2 et §6.*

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

*Remis en question : un noyau Rust/WASM porterait le calcul, voir [BIGDATA.md](BIGDATA.md) §7.*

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

Après la P0, les bancs de validation de [BIGDATA.md](BIGDATA.md) §9 s'intercalent avant la P1 : ils décident entre la v0 décrite ici et le moteur relationnel-vectoriel.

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
- Configurations : **Dexie** 4.4.6, avec index composés `[caller+ts]`, `[callee+ts]`, `[msisdn+ts]`, un index multiEntry de mots et aucun index spatial ; **SQLite WASM seul** 3.53.4, avec `opfs-sahpool`, index B-tree, R*Tree, FTS5, `ANALYZE` après import, `temp_store = MEMORY` et `CROSS JOIN` (§5), dans ses réglages par défaut (cache de 2 Mo) ; **SQLite avec un cache de 64 Mo** ; **SQLite en import en masse** (cache de 64 Mo, tables chargées sans index secondaires, puis index, R*Tree et FTS5 construits en une transaction).
- Q2 est mesuré sur 30 jours et sur toute l'année (seuil de référence), avec les mêmes 20 départs (le membre 0 et 19 personnes tirées au hasard). Q8 est mesuré sans limite et paginé à 1 000 résultats. Q7 ne mesure que le plein texte.

**Résultats de référence, jeu large** (5 M d'appels, 2 M de positions, 1 M de messages), 2026-10-19, Linux 7.0, Playwright 1.64.1 : Chromium 156.0.8078.4 et Firefox 157.0. Fichiers `bench/results/2026-10-19-large-*`. p95 en ms sauf mention. « Masse » = SQLite avec cache de 64 Mo et import en masse (index construits après le chargement), requêtes mesurées dans une session neuve. Les requêtes de Chromium ont été rejouées sur les bases déjà importées (`--reuse`), avec le même code pour toutes les configurations.

| Mesure | Dexie Chr. | Dexie Fx | SQLite défaut Chr. | SQLite cache Chr. | SQLite cache Fx | **Masse Chr.** | **Masse Fx** |
|---|---|---|---|---|---|---|---|
| Import complet, index compris | 1 626 s | 933 s | 2 634 s | 1 972 s | 3 563 s | **179 s** | **157 s** |
| Taille de la base | 1 669 Mo (est.) | 3 591 Mo (est.) | 1 503 Mo | 1 503 Mo | 1 503 Mo | 1 520 Mo | 1 520 Mo |
| Q1 voisins communs, toute l'année | 40 | 3 | 20 | 27 | 19 | 16 | 3 |
| Q2 2 sauts, 30 jours | 36 | 4 | 21 | 26 | 21 | 18 | 8 |
| Q2 3 sauts, 30 jours | 459 | 66 | 52 | 51 | 48 | 109 | 43 |
| **Q2 2 sauts, toute l'année (seuil de référence)** | 312 | 218 | 198 | 232 | 528 | **164** | 388 |
| Q3 plus court chemin, 4 sauts au plus | 10 223 | 2 202 | 3 132 | 3 173 | 11 510 | 3 694 | 10 128 |
| Q4 co-présence | 24 | 14 | 3,3 | 3,1 | 4 | 2,9 | 3 |
| Q5 zone et créneau | 11 | 10 | 2,7 | 2,1 | 2 | 2,1 | 1 |
| Q6 histogramme | 7,7 | 2 | 0,5 | 0,3 | 1 | 0,4 | 1 |
| Q7 plein texte, 2 sauts, 30 jours | 1 558 | 1 104 | 66 | 61 | 244 | 58 | 256 |
| Q8 fenêtre 2D, toute l'année, sans limite | 20 361 (6 cas) | 14 870 (9 cas) | 317 | 308 | 495 | 281 | 558 |
| Q8 fenêtre 2D, 1 000 premiers résultats | 2 958 | 1 745 | 15 | 6,4 | 17 | 5,3 | 25 |

Toutes les requêtes sont justes (vérité de terrain), et les configurations d'un même navigateur donnent les mêmes résultats. Les opérations courantes (écriture de 20 000 documents, mises à jour, suppressions) varient d'un facteur 3 à 5 d'un passage à l'autre sur le jeu large : elles sont dans les fichiers mais ne sont pas assez stables pour être comparées. Il faudra plus de répétitions.

**Constats.**
- **L'import en masse règle l'import.** Index construits après le chargement : 2 min 40 à 3 min pour tout le jeu large (55 000 à 98 000 lignes/s au chargement), contre 15 à 27 min pour Dexie et 33 à 59 min pour SQLite avec index maintenus ligne par ligne. Avec ces index maintenus, SQLite s'effondre quand ils dépassent le cache (de 9 000 lignes/s au premier million d'appels à moins de 2 700 ensuite), et IndexedDB est alors plus rapide sur les deux navigateurs. Le critère « import de 5 M en quelques minutes » est atteint par l'import en masse.
- **Il faut rouvrir la connexion après la construction des index.** Mesurées dans la session qui vient de les construire (tri de 5 M d'entrées avec `temp_store = MEMORY`), les requêtes sont 1,5 à 7 fois plus lentes : Q2 sur l'année à 1 170 ms au lieu de 164, Q7 à 177 ms au lieu de 58 (`bench/results/meme-session-2026-10-19-large-sqlite-bulk-chromium.json`). Dans une session neuve, la même base est la plus rapide des configurations SQLite.
- **Le seuil de référence n'est atteint par aucune référence.** Q2 à 2 sauts sur toute l'année : 164 ms au mieux (SQLite en masse, Chromium), 198 à 528 ms pour les autres SQLite, 218 à 312 ms pour Dexie. C'est l'objectif de la P2 : cache de voisinage en mémoire (CSR), plutôt que des lectures d'index nœud par nœud.
- **Q3 dépasse largement le seuil** (2,2 à 11,5 s pour 500 ms) : un parcours en largeur à 4 sauts sur toute l'année touche une grande partie du graphe. Il faut un parcours bidirectionnel et le cache de voisinage.
- **Q8 tient le seuil dès qu'il est paginé** : 5 à 25 ms avec SQLite pour 1 000 résultats, contre 280 à 560 ms sans limite (2 400 à 35 000 positions par fenêtre). Dexie, sans index spatial, reste à 1,7 à 3 s même paginé.
- **SQLite est 5 à 30 fois plus rapide que Dexie sur l'espace et le texte** (Q4, Q5, Q7, Q8). Sur le graphe, l'écart est faible, et **Dexie sous Firefox est même le plus rapide** sur Q1, Q2 et Q3 (Q3 : 2,2 s contre 10 s pour SQLite). Ce n'est pas encore expliqué : soit IndexedDB parallélise mieux les petites lectures par nœud sous Firefox, soit SQLite WASM y est plus lent en général (toutes ses requêtes le sont 2 à 4 fois, par rapport à Chromium).
- **Les estimations de stockage du navigateur ne sont pas fiables** : Chromium annonce 2 432 Mo pour un fichier OPFS de 1 503 Mo, Firefox annonce 3 591 Mo pour Dexie. On compare la taille réelle des fichiers (inventaire OPFS dans les résultats).
- Firefox arrondit `performance.now()` à la milliseconde sans isolation cross-origin : ses chiffres de quelques ms ne sont pas exploitables.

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

Seul le seuil de référence est validé. Les autres sont à ajuster après la P0. Mesures de référence (Dexie et SQLite seul) : §7.1. **Aucune référence n'atteint le seuil de Q2 sur toute l'année (164 ms au mieux).** **Non mesurés** : mémoire du Worker, surcoût du chiffrement, Q7 sémantique.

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
