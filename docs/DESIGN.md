# NeuroneDB — Conception

Statut : version 0.0.0, non diffusée. P0, bancs de validation et **P1 terminés** : le moteur de `src/` (documents JSON, graphe, points, périodes, plein texte, journal chiffré, compaction) est écrit, testé sous Node et dans Chromium et Firefox (§7, État de la P1) ; ses limites assumées sont au §10. Prochaine étape : l'intégration dans ZN (P4), précédée d'une migration de format avant toute diffusion. Dernière mise à jour : 2026-11-07.

> **Décisions (2026-11-07)**, chacune appuyée sur un banc de BIGDATA.md :
> 1. **Option B** : segments immuables en colonnes, plus un petit delta modifiable. La v0 sur SQLite (A′) est écartée : Q2 sur l'année en 164 à 528 ms, 1,5 Go sur disque, import en masse obligatoire (§7.1 ; BIGDATA §9.1 à §9.3, §9.5).
> 2. **Format de segment dérivé du format v3 des bancs** : positions rangées dans l'ordre de Hilbert, matérialisation tardive, blocs de **64 Kio** (BIGDATA §9.2, §9.6).
> 3. **Cache borné de blocs déchiffrés** : rien de volumineux n'est déchiffré à l'ouverture. Budget **réglable par l'hôte**, **64 Mio par défaut** (BIGDATA §9.5, §9.6).
> 4. **Chiffre : AES-256-GCM via WebCrypto**, à la place de XChaCha20-Poly1305 prévu au BIGDATA §6. Sous cache borné, il coûte 2 à 4 fois moins (BIGDATA §9.6). Clé brute fournie par l'hôte, inchangé.
> 5. **Delta : journal chiffré en ajout seul, notre code (option D2 du BIGDATA §2)**, décidé le 2026-11-07 à la place de SQLite3MultipleCiphers (option D1, retenue d'abord, BIGDATA §9.4). Le moteur ne lisait jamais le delta par SQL (miroir en mémoire) : SQLite ne servait qu'à écrire un lot de façon atomique et durable, tout relire à l'ouverture et purger. Gains : environ 1,5 Mo de moins à télécharger (550 Kio compressés), une dépendance tierce et un second format sur disque en moins, un seul chiffre (AES-GCM, clés non extractibles), plus de VFS `opfs-sahpool`. Validé par les tests sous Node et le banc de crash (§7, État de la P1).
> 6. **Critère du chiffrement** : surcoût relatif inférieur à 30 % ; à défaut, comparaison en absolu avec A′ chiffrée, au même budget de mémoire (BIGDATA §9). L'option B le passe (BIGDATA §9.5, §9.6).
> 7. **TypeScript d'abord** ; Rust/WASM seulement pour un module dont le besoin est mesuré (banc 2 de BIGDATA §9, non lancé). Le noyau Rust du BIGDATA §7 reste la piste prioritaire si un besoin apparaît : Rust offre des garanties de solidité (types, tests natifs, fuzzing) qu'on ne s'interdit pas.
>
> 8. **Tout est document** (2026-11-07) : une collection contient des documents JSON `{ id, ... }`, d'id fourni par l'appelant. Une collection peut être déclarée **d'arêtes** (champs `from`, `to` et, facultatif, `at`, nommés par l'hôte) avant sa première écriture : ses documents gardent tout leur corps et sont en plus indexés dans le voisinage. La déclaration se fait par collection, pas par document ; un champ `type` reste un champ ordinaire. **Une arête sans date n'apparaît que dans une requête sans limite de temps** et elle est ignorée des requêtes temporelles, comme dans ZN, où les éléments sans date sont absents de la timeline (confirmé par l'utilisateur).
> 9. **`find` exige un index déclaré** (`ensureIndex(collection, path)`) : pas de balayage complet caché.
>
> 10. **Index déclarés : une seule liste typée** (2026-11-07) : `{ kind: 'field', path, fold }`, `{ kind: 'interval', name, start, end? }`, `{ kind: 'point', name, x, y }`, `{ kind: 'text', name, paths }` dans la déclaration de la collection ; dans chaque segment, une entrée par clé interne (`field:<chemin>`, `interval:<nom>`, `point:<nom>`) avec ses fichiers annexes.
>
> 11. **Un seul onglet par base** (2026-11-07, choix de l'utilisateur) : un second onglet est refusé, et l'hôte bascule sur son propre mode de partage (ZN : son mode collaboratif). Le client prend un verrou Web Locks par base, sans attendre, gardé jusqu'à `close()` et libéré par le navigateur si l'onglet se ferme ou plante : le second onglet reçoit `BUSY` tout de suite (0 à 1 ms, Chromium et Firefox), au lieu d'attendre la fin de `busyTimeoutMs`.
>
> 12. **Limites du format et codes d'erreur** (2026-11-07, durcissement « A ») : offsets des blocs de chaînes (dictionnaire, ids, corps, index triés) en **64 bits** (f64, exacts jusqu'à 2^53 octets) : en u32, ils débordaient en silence au-delà de 4 Gio par fichier, cas plausible pour les corps ou l'index plein texte de millions de documents après compaction. Positions, ids denses et entrées du CSR restent en u32, sous un **plafond de 2^31 − 1 documents ou nœuds par segment**, vérifié avant toute écriture (refus `INVALID`). **Format 2** ; le format 1 est refusé (`FORMAT`). Les valeurs lues sur le disque sont vérifiées par leur décodeur (`CORRUPT`) ; une erreur du moteur lui-même rend le nouveau code **`INTERNAL`** (une lecture hors d'un fichier dans le cache, une exception brute), pour qu'un bug ne passe pas pour une base corrompue.
>
> 13. **Sans clé, un CRC-32 par bloc** (2026-11-07, choix de l'utilisateur) : les fichiers des segments et des index suivent la disposition par blocs des fichiers chiffrés, chaque bloc suivi d'un CRC-32 (4 octets) de ses données associées (version, id du fichier, index, dernier bloc) et de son clair. Toute corruption, troncature ou échange de blocs ou de fichiers rend `CORRUPT`, comme avec clé ; ce n'est pas une protection contre une altération volontaire. Coût sous Node, blocs de 64 Kio : CRC-32 par tranches de 8 octets à 635 Mio/s, contre 110 Mio/s pour l'ouverture AES-GCM par WebCrypto (non mesuré dans le navigateur). **Format 3** ; les formats 1 et 2 sont refusés (`FORMAT`).
>
> Points ouverts, non mesurés : partitions et compaction, fusion du delta avec les segments à la lecture, vidage du delta en segment, hiérarchie de clés et noms de fichiers opaques, mémoire allouée bornée (§5), plusieurs clients sur une même base (§5).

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
| **SQLite WASM** (VFS `opfs-sahpool`) | Stable, maintenu par l'équipe SQLite. Build officiel `@sqlite.org/sqlite-wasm` 3.53.4 (`3.53.4-build2`, vérifié le 2026-10-19 avec `PRAGMA compile_options`) : **FTS5, R*Tree, JSON, fonctions mathématiques, `dbstat` et `sqlite_dbpage` présents**, taille de page par défaut 8192. | Socle de la version précédente de ce document. **Dans la v0 : le delta seulement**, dans le build SQLite3MultipleCiphers (§5). |
| **DuckDB-WASM + spatial** | Extension spatial disponible en WASM. Extension graphe DuckPGQ en WASM non confirmée. | Analytique uniquement. Pas un moteur transactionnel. |
| **RxDB, PouchDB** | NoSQL orienté documents | Aucun index graphe, géographique ou temporel natif. |
| **SurrealDB WASM** | Multi-modèle | Écarté : il dépend d'un moteur tiers. |

## 4. Principe : NeuroneDB se définit par son API, pas par son stockage

- L'API publique est le contrat ; le format sur disque peut évoluer derrière elle (versionné, avec migrations). Les applications clientes n'ont rien à changer.
- **Le stockage est le nôtre** : segments en colonnes immuables, écrits une fois puis publiés par un manifeste. L'immutabilité retire l'essentiel du risque de durabilité. La seule partie modifiable, le delta, confie sa durabilité à SQLite (SQLite3MultipleCiphers).
- Cette décision fait entrer dans la v0 ce que la version précédente de ce document réservait à la P5 (« noyau maison ») : les mesures de la P0 en remplissaient la condition, car SQLite était le facteur limitant sur le graphe, le volume et l'import (§7.1).
- **Points de comparaison** conservés dans `bench/` : IndexedDB (Dexie), SQLite WASM seul, et A′ chiffrée (SQLite3MultipleCiphers avec un graphe CSR en mémoire), la référence chiffrée à battre.

## 5. Architecture v0 (option B)

Le détail et les mesures sont dans [BIGDATA.md](BIGDATA.md) (§2 à §6, §9). Cette section fixe ce que la v0 implémente.

### Exécution
- **Tout le moteur tourne dans un Worker.** `FileSystemSyncAccessHandle`, l'accès synchrone à OPFS, n'existe que là.
- Côté thread principal, un client léger (proxy RPC) envoie les requêtes, reçoit les résultats et gère les abonnements.
- Le package ne charge rien au moment de l'import : le client fait 7 Ko (2,9 Ko compressés) ; le Worker du moteur (126 Ko non minifiés) n'est créé qu'à `open()`. Aucun WASM.
- **Un seul client par base** (décision 11). Les handles synchrones d'OPFS (segments, manifeste, journal) sont pris en exclusivité ; un verrou Web Locks par base refuse tout de suite un second onglet (`BUSY`). Les plugins de ZN, dans le même onglet, partagent l'instance de l'hôte. Plusieurs clients du même onglet (l'hôte et ses plugins) passent donc par la même instance. Plusieurs onglets sur une même base : non traité, à étudier.

### Modèle de données
- **Collections de documents JSON** sans schéma imposé.
- **Arêtes** : un document peut être déclaré comme arête (`from`, `to`, `type`, dates). Il est alors indexé aussi dans l'index de voisinage.
- **Événement** : document horodaté de la forme `(src, dst?, type, t_début, t_fin?, position?)`. Exemples : un appel, un bornage, une transaction, une connexion.
- **Normalisation des identifiants** (E.164, e-mail, IMEI, IBAN, IP…). Des fonctions utilitaires sont exportées, que l'appelant applique avant d'écrire.

### Stockage
- **Segments immuables en colonnes** (BIGDATA §2, §3), écrits à l'import ou au vidage du delta, puis publiés par un **manifeste** sur deux emplacements alternés, avec un numéro de génération. Un crash ne laisse que des fichiers orphelins, supprimés à l'ouverture.
- **Format** dérivé du format v3 des bancs (`bench/engines/segments.ts`) :
  - colonnes typées, avec des codecs légers (u8, u16, u32, point fixe à 6 décimales vérifié à l'aller-retour) ;
  - positions rangées dans l'ordre de Hilbert, la ligne d'import étant conservée pour les identifiants ;
  - CSR temporel symétrique pour le voisinage, index (entité, temps), index inversé pour le texte ;
  - matérialisation tardive : on ne lit les colonnes non indexées qu'à la fin d'une requête.
- **Ce que le format de production ajoute au format des bancs** (non mesuré) : partitions par période et compaction ; identifiants de documents quelconques (pas seulement un numéro de ligne) ; dictionnaire des identifiants paginé (FST ou équivalent) au lieu d'un JSON chargé en clair ; colonnes extraites des champs déclarés par `ensureIndex` ; statistiques par segment.
- **Delta** : un journal en ajout seul (`src/delta/journal.ts`), un fichier par génération de vidage, référencé par le manifeste. Chaque `putMany` ou `deleteMany` y ajoute un enregistrement (séquence, documents, suppressions, masques), écrit d'un seul appel puis forcé sur le disque avant d'être annoncé. Les lectures passent par un miroir en mémoire, reconstruit en rejouant le journal à l'ouverture. Au-delà d'un seuil, le delta est vidé dans un nouveau segment et un nouveau journal est ouvert.
  - Les écritures sont groupées par l'hôte : une validation par lot, par exemple une par vidage de Y.js, plutôt qu'une par document (chaque lot coûte un forçage sur le disque).
- **Schéma et format versionnés** dès la v0, avec des migrations explicites. Une version plus ancienne de NeuroneDB refuse d'ouvrir en écriture une base plus récente.

### Chiffrement
- **Clé brute de 32 octets fournie par l'hôte.** NeuroneDB ne dérive jamais de clé à partir d'un mot de passe et ne gère aucun mot de passe. Sans clé, le même format est écrit en clair, chaque bloc suivi d'un CRC-32 (décision 13).
- **Segments et manifeste** : AES-256-GCM via WebCrypto, par blocs de 64 Kio scellés indépendamment (`nonce ‖ chiffré ‖ étiquette`). Les données associées sont la version du format, l'id du fichier, l'index du bloc et le nombre de blocs. Un bloc déplacé, échangé ou un fichier tronqué de blocs entiers est refusé (`src/crypto/blocks.ts`).
- **Delta** : chaque enregistrement du journal est scellé en AES-256-GCM sous la sous-clé du fichier, avec la version, le nom du fichier et la séquence en données associées ; sans clé, un CRC32 détecte une écriture interrompue.
- **Hiérarchie de clés** (BIGDATA §6) : une clé de données aléatoire propre à la base, enveloppée par la clé de l'hôte, et des sous-clés par fichier et pour le delta (HKDF via WebCrypto). Elle permet un `rekey` en temps constant. Non implémentée.
- **Ce qui reste visible sur le disque** : les tailles de fichiers ; les noms des fichiers de segments, tant qu'ils ne sont pas opaques (BIGDATA §9.3, §9.4).

### Mémoire
- **Cache borné de blocs déchiffrés** : une requête annonce les plages qu'elle va lire. Les blocs manquants sont lus et déchiffrés en lot, épinglés le temps d'une étape, puis évincés au-delà du budget et effacés. Le budget est réglable à l'ouverture, avec 64 Mio par défaut. Une étape peut le dépasser le temps d'épingler ses blocs : 92 à 95 Mo au plus pour 64 Mio sur le jeu large (BIGDATA §9.6).
- **Reste en clair en permanence** : les petites structures qui servent à planifier les lectures (offsets, rectangles de Hilbert, termes de l'index inversé), environ 5 Mo sur le jeu large, plus le dictionnaire des identifiants tant qu'il n'est pas paginé.
- **Mémoire allouée** : le prototype allouait un tampon à la taille de chaque fichier, et ne bornait donc que le clair. Le moteur de `src/` pagine dans une **arène de taille fixe** (budget ÷ taille des blocs emplacements, 64,9 Mo pour 64 Mio) : la mémoire du cache ne dépend plus de la taille des fichiers. Reste non borné : le chargement en masse (§7, État de la P1).

### Index
1. **Primaires et secondaires** : clé primaire, et index déclarés à l'exécution (`ensureIndex`), qui deviennent des colonnes extraites des segments.
2. **Voisinage** : CSR temporel symétrique (voisins triés par horodatage), parcours niveau par niveau. Requêtes Q1 à Q3. Les nœuds très connectés sont connus à la construction.
3. **2D** : index de Hilbert par blocs de 128 points, avec rectangle englobant exact, sur des lignes rangées dans le même ordre. Il sert à la géographie comme aux coordonnées d'un canvas. Requêtes Q4, Q5 et Q8. Un R-tree dynamique en mémoire servira les coordonnées modifiables du delta.
4. **Temps** : horodatages exacts en secondes (u32) plus millisecondes (u16), dans le CSR et l'index (entité, temps). Les intervalles `(début, fin)` sont à concevoir.
5. **Plein texte** : index inversé, avec la tokenisation de FTS5 `unicode61`. Le classement BM25 est à faire.
6. **Vectoriel** : colonnes quantifiées et parcours exhaustif préfiltré (BIGDATA §4.2), avec des embeddings calculés par un **`EmbeddingProvider` injecté par l'hôte**. NeuroneDB n'embarque aucun modèle. Sans fournisseur, l'index vectoriel reste inactif. Requête Q7 : non mesurée.

### Requêtes
- **Une API de composition, pas un langage de requête** :
  - accès aux documents : `get`, `find` ;
  - graphe : `neighbors`, `commonNeighbors`, `path` ;
  - espace et temps : `inArea`, `inViewport`, `inWindow`, `coPresence`, `histogram` ;
  - sémantique : `similar`.
- **Planificateur** : il part de l'index le plus sélectif, avec des statistiques exactes tirées des segments. Pour Q7, il réduit d'abord les candidats par le graphe et le temps, puis lance la recherche vectorielle sur ce sous-ensemble.
- **Requêtes réactives** : `subscribe(query, callback)`. Les notifications sont groupées par lot. L'hôte peut s'en servir comme cache d'affichage.
- **Pagination et limites** systématiques. Aucune requête ne renvoie un volume non borné.
- **Export en flux** d'une collection, pour que l'hôte puisse produire ses propres archives sans dépendre du format interne.

### Langage
- **TypeScript d'abord** : tout ce qui a été mesuré dans les bancs l'est en TypeScript sur des tableaux typés.
- Rust/WASM seulement pour un module dont le besoin est **mesuré** (banc 2 de BIGDATA §9 : A/B TypeScript contre Rust sur le noyau du graphe). Le module `rust/neuronedb-crypto` (XChaCha20) reste un module de banc : il n'est plus nécessaire en production, puisque le chiffre est AES-GCM.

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
| **P0** (faite) | Générateur de données + bancs de référence : IndexedDB (Dexie) et SQLite WASM seul, sur les opérations courantes et sur Q1 à Q8 (§7.1) | Chiffres de référence obtenus |
| **Bancs de validation** (faits) | BIGDATA §9.1 à §9.6 : segments contre SQLite, coût du chiffrement des deux côtés, delta et tests de crash, cache borné, ordre de Hilbert et taille des blocs | Décisions du début de ce document |
| **P1** | **Socle du moteur dans `src/`** : API publique (`open`, `close`, `putMany`, `deleteMany`, `get`, `find`) et client RPC vers le Worker ; format de segment, cache borné dans une arène de taille fixe (mémoire allouée bornée), chiffrement AES-GCM par blocs ; manifeste ; delta SQLite3MC, et sa fusion avec les segments à la lecture ; vidage du delta en segment ; hiérarchie de clés et noms de fichiers opaques. **Tests de crash** du manifeste et du vidage, mauvaise clé, réouverture. Les bancs mesurent ensuite le moteur de `src/`, et non plus des prototypes | Q1 à Q8 identiques aux prototypes ; seuils du §8 tenus, chiffré, avec 64 Mio de cache ; mémoire du Worker mesurée |
| **P2** | Planificateur et statistiques exactes ; `subscribe` ; partitions et compaction ; requêtes par fenêtre (`inViewport`, `inWindow`) paginées ; banc 2 (TypeScript contre Rust) si un parcours reste au-delà de son seuil | Seuils du §8 tenus sur 5 M d'événements, avec des écritures dans le delta |
| **P3** | Vecteurs, `EmbeddingProvider`, Q7 sémantique ; BM25 | Seuils de Q7 atteints |
| **P4** | Intégration dans une première application hôte (côté hôte) | Usage de l'hôte inchangé, base de 5 M d'événements navigable |
| P5 | Couche découverte, statistiques et motifs (BIGDATA §4.2 à §4.4, bancs 3, 5 et 7) | Q9 à Q14 retrouvés |
| P6 | Réplication par journal d'opérations | Recherche |

**État de la P1** (2026-11-07)
- **Première tranche, faite** (`src/`) : API `open`, `bulkLoad` (arêtes), `adjacent`, `neighbors`, `stats` et `close`, avec un client RPC et un Worker ; répertoire de fichiers synchrones (OPFS, ou mémoire pour les tests) ; manifeste sur deux emplacements ; hiérarchie de clés (clé de données enveloppée, sous-clés HKDF par fichier) ; noms de fichiers opaques ; AES-256-GCM par blocs de 64 Kio ; cache borné dans une **arène de taille fixe** (la mémoire du cache ne dépend plus de la taille des fichiers) ; segment d'arêtes (dictionnaire rangé par id et par ordre trié, CSR temporel) ; suppression des fichiers orphelins à l'ouverture ; attente bornée des fichiers encore pris (`BUSY`). Tests sous Node : `tests/unit/engine.test.ts`.
- **Écarts connus de la tranche** :
  - le chargement en masse n'est pas borné en mémoire : les arêtes et le CSR sont construits en mémoire avant l'écriture ;
  - sans clé, les blocs n'ont pas de somme de contrôle (prévue au BIGDATA §6) ; seul le manifeste a une empreinte SHA-256 ;
  - l'en-tête du manifeste est en clair : version du format, génération, chiffrement, clé de données enveloppée ;
  - restent résidents en clair : les offsets du CSR, une chaîne sur 64 de l'index trié des identifiants, et un **cache d'identifiants** borné (65 536 correspondances nom ↔ id par collection, réglable). Ce cache évite de rechercher à nouveau dans le dictionnaire les noms qu'un parcours vient de matérialiser ;
  - une collection n'est chargée qu'une fois (pas encore de delta) ; seules les extrémités et l'horodatage des arêtes sont stockés.
- **Mesures de la tranche 1** (jeu large, 5 M d'appels, 64 Mio de cache, blocs de 64 Kio ; `bench/results/2026-11-07-large-neuronedb*-p1.json`) : mêmes empreintes que `segments` sur Q1 à Q3, dans les deux navigateurs, avec et sans clé ; mauvaise clé refusée ; avec clé, seul l'en-tête du manifeste reste lisible (`"formatVersion"`). 109 Mo sur disque. Import de 5 M d'appels : 8 s (Chromium), 13 à 14 s (Firefox). Arène du cache : 64,9 Mo.

  | Requête (avec clé ; sans clé entre parenthèses) | Chromium 156 | Firefox 157 | `segments` en mémoire, Chromium |
  |---|---|---|---|
  | Q2, 2 sauts sur l'année, p95 | 10 ms (8,5) | 16 ms (15) | 5 ms |
  | Q1 voisins communs, p95 | 2,1 ms (1,5) | 4 ms (2) | 0,1 ms |
  | Q3, **pire des 5 cas fixes** | **340 ms** (136) | **498 ms** (282) | 52 ms |
  | Q3, cas par cas | 2, 27, 72, 151, 340 | 2, 53, 141, 214, 498 | |
  | Q2 depuis un numéro de service, p50 | 333 ms (130) | 505 ms (259) | 43 ms |

  Le banc ne tire que 5 chemins pour Q3 (`drawGraphCases`) : son « p95 » est le pire des 5, et le seuil se juge cas par cas. Ces mesures sont faites **à chaud** : Q1 et Q2 tournent avant Q3 sur la même base ouverte et remplissent les caches. Un second passage (`*-p1-froid.json`) mesure aussi Q3 **à froid**, base fermée puis rouverte avant chaque cas, sans chauffe (le cache de pages du système reste chaud). Pire des 5 cas, en ms :

  | | Chromium, clé | Chromium, sans clé | Firefox, clé | Firefox, sans clé |
  |---|---|---|---|---|
  | 1er passage, à chaud | 340 | 136 | 498 | 282 |
  | 2e passage, à chaud | 380 | 141 | 878 | 696 |
  | 2e passage, à froid | 411 | 224 | 895 | 609 |

  **Q3 tient le seuil proposé de 500 ms sous Chromium, à froid comme à chaud. Sous Firefox, il ne le tient pas de façon fiable** : d'un passage à l'autre, les mêmes cas varient du simple au double, voire plus, et le froid n'ajoute que 0 à 60 %. Le coût restant des parcours lourds vient de la matérialisation des identifiants (recherche dans le dictionnaire paginé et déchiffrement), pas du CSR.
- **Leçon de la tranche** : le cache d'identifiants évinçait d'abord par `Map.entries().next()`. Sur une `Map` dont on supprime des entrées, ce parcours saute les trous laissés par les suppressions et devient quadratique : 5,9 s contre 80 ms pour 540 000 insertions (Node 24), et Q3 à 2 s au lieu de 750 ms. L'éviction passe désormais par un anneau d'ids. Son gain vient des identifiants qui reviennent d'une requête à l'autre (voisins des nœuds très connectés) : Q3 au pire passe de 750 à 340 ms sous Chromium avec clé. Avec des accès toujours nouveaux, il coûte environ 25 % sous Node.
- **Décisions pour la tranche 2, le delta** (2026-11-07) :
  - **le delta passe avant l'optimisation de Q3 sous Firefox** : la fusion change le chemin de lecture, et Q3 sera optimisé sur le chemin définitif. Q3 sous Firefox reste un écart ouvert de la P1 ;
  - **chaque arête est un document avec un id obligatoire**, fourni par l'appelant. Le segment stocke une colonne d'ids paginée et triée. Le format de segment v1 change donc avant toute diffusion ; le surcoût sur disque sera mesuré ;
  - **chaque vidage écrit un nouveau segment** (§5, Stockage). La lecture fusionne les segments et le delta. Les suppressions de documents d'anciens segments sont des marques de suppression. La compaction reste en P2.
- **Tranche 2, étape 1 : ids des arêtes** (`bench/results/2026-11-07-large-neuronedb*-p1-ids.json`). `bulkLoad.add` exige un `id` par arête ; un id en double est refusé à la validation (`INVALID`, détecté après le tri, sans ensemble en mémoire) ; `get(collection, id)`. Le segment range les ids triés (chaînes paginées, une sur 64 résidente) et, pour chaque id, la **position de son entrée dans le CSR** (u32) : l'extrémité et l'horodatage s'y lisent, l'origine se retrouve dans les offsets résidents. Une copie des extrémités et de l'horodatage par id (14 octets par arête) portait le disque à 245 Mo ; la position le ramène à **194 Mo, contre 109 Mo sans ids (+78 %)**, pour des ids de 9 caractères. Le tri des ids est évité s'ils arrivent déjà croissants (le jeu simulé) ; sinon, il coûte de l'ordre de 8 s sur 5 M d'ids (Chromium). Les chaînes sont encodées en une passe dans un seul tampon : l'écriture d'un segment de 5 M d'arêtes passe de 4,1 à 1,1 s sous Node. Mêmes empreintes que `segments`, dans les deux navigateurs, avec et sans clé ; Q3 inchangé, au bruit près. Levier non exploité : compresser les ids triés par préfixe commun.
- **Tranche 2, étapes 2 à 4 : delta, fusion, vidage** (`src/delta/`, `src/engine.ts`, tests `tests/unit/delta.test.ts`) :
  - **API** : `putMany(collection, arêtes)` et `deleteMany(collection, ids)`, une transaction du delta par appel (dans un lot, le dernier document d'un id l'emporte ; un id inconnu est ignoré) ; `flush()` ; vidage automatique au-delà de `deltaMaxRows` lignes (50 000 par défaut). Une collection peut naître d'un `putMany` ; `bulkLoad` reste réservé à une collection neuve.
  - **Delta** : SQLite3MC (`vendor/`), schéma `meta` / `docs` / `masks` versionné par `user_version`, journal *rollback*, `synchronous = FULL`, ChaCha20 avec une sous-clé brute dérivée par HKDF (`neuronedb/subkey/v1/raw/delta`). Dans le Worker : un pool `opfs-sahpool` par base, sous `neuronedb/<nom>/delta` (la purge des orphelins ne touche que les fichiers du répertoire de la base). Le manifeste range l'id du delta : un delta manquant ou d'une autre base rend `CORRUPT`, et non une base vide ; une base à delta ouverte sans lui rend `INVALID`. Le delta ne sert qu'à la durabilité : les lectures passent par un **miroir en mémoire** (documents et voisinage), reconstruit à l'ouverture et borné par `deltaMaxRows`. C'est une exception bornée à « ne jamais tout charger ».
  - **Masques** : une retouche ou une suppression d'un document rangé dans un segment pose un masque (segment visé, id, extrémités en ids denses, horodatage). Le parcours saute, dans la liste de chaque nœud, autant d'entrées (voisin, horodatage) que de masques : deux arêtes de même triplet restent distinctes, et une boucle compte deux entrées. Au vidage, les masques du delta sont écrits dans le nouveau segment (fichier `masks`) ; ils restent résidents jusqu'à la compaction (comptés dans `residentBytes`).
  - **Vidage** : un nouveau segment par collection touchée (même un segment sans arête, s'il ne porte que des masques), publié avec `flushedSeq`, puis purge des lignes du delta de seq ≤ `flushedSeq`. L'ouverture rejoue la purge. Le compteur seq est rangé dans le delta et ne redescend jamais sous `flushedSeq`.
  - **Lecture** : un seul segment sans delta ni masque garde le chemin rapide de la tranche 1 (ids denses) ; sinon, union par identifiants des segments (masques déduits) et du miroir. Dans ce cas, les voisins d'un nœud ne sont plus rangés par horodatage.
  - **Tests** (Node, vrai SQLite3MC sur le système de fichiers en mémoire du module) : écritures aléatoires (nouveaux ids, retouches de documents de segments et du delta, boucles, triplets en double, ids répétés dans un lot, suppressions), vidages automatiques et explicites, réouvertures, comparées à un modèle logique (voisins, parcours, `get`, nombre d'arêtes), avec et sans clé ; panne pendant l'écriture d'un segment de vidage, et entre la publication et la purge ; delta manquant ou étranger. Deux mutations du code (masques ignorés au parcours, purge non rejouée) font échouer ces tests.
  - **Écarts** : la chaîne hexadécimale du `PRAGMA key` reste en mémoire (chaîne JS) ; le chemin logique du delta (`/delta.sqlite3`) est écrit en clair par `opfs-sahpool` ; les masques et les segments s'accumulent jusqu'à la compaction (P2).
- **Plusieurs segments** (option `--segments` du banc : 5 000 appels réels réécrits à l'identique par segment, puis vidés ; le graphe logique ne change pas). Mêmes empreintes que la référence avec 5 et 20 segments supplémentaires (25 000 à 100 000 masques). Q3 à froid, pire des 5 cas, avec clé, pour 1, 6 et 21 segments : **395, 513, 596 ms** (Chromium) et **486, 623, 709 ms** (Firefox) ; Q2 sur l'année reste sous 25 ms. Sous Node, le surcoût venait de deux causes : les recherches de noms absents des petits segments (99 % des recherches dans ce cas), écartées par un **filtre de Bloom** résident par segment (10 bits par nœud, environ 1 % de faux positifs ; 106 → 21 ms sur 21 segments), et une clé texte construite pour chaque entrée d'un nœud masqué, remplacée par une recherche numérique (surcoût des masques +70 % → +14 %). Dans le banc, le filtre ne change rien de net (−5 à +9 % sur Q3, au bruit près) : les segments ajoutés y contiennent des numéros réels. Les masques numériques n'ont pas encore été mesurés dans le navigateur. Résultats : `*-p1-seg{0,5,20}*.json` (`-sans-bloom` : avant le filtre). La compaction (P2) borne de toute façon le nombre de segments.
- **Tranche 3, étape 1 : documents JSON** (`tests/unit/documents.test.ts`). `ensureCollection(collection, { edges })` ; `bulkLoad(collection, { edges })` (documents simples par défaut) ; `putMany`, `get`, `getMany`, `deleteMany` sur toute collection (une collection non déclarée naît en documents simples au premier `putMany`). Le delta range le texte JSON complet de chaque document (schéma 2 ; un delta au schéma 1 rend `FORMAT`). Un segment range les corps dans l'ordre des ids, **sans l'id ni les champs d'arête**, reconstruits depuis le CSR ; si aucun document n'a de corps, les fichiers de corps sont vides (les appels du banc ne coûtent rien de plus). `get` rend `{ id, ...corps, from, to, at? }` : l'ordre des champs n'est pas conservé, et un champ `undefined` disparaît, comme en JSON. Arête sans date : horodatage sentinelle `UNDATED` (la plus grande clé du CSR), rangé en fin de liste et écarté par toute fenêtre bornée. Masques d'une collection sans arêtes : par id seulement.
- **Tranche 3, étape 2 : index de champ et `find`** (`src/indexes/fields.ts`, tests `tests/unit/find.test.ts`). `ensureIndex(collection, path)` (chemin pointé ; un tableau est indexé élément par élément, un objet ne l'est pas) écrit, pour chaque segment, un **index annexe** référencé par le manifeste (le segment ne change pas) ; chaque nouveau segment reçoit ses index dès son écriture. Clé : type (null < booléen < nombre < chaîne), valeur encodée dans l'ordre (nombres : flottant 64 bits à ordre préservé, -0 = 0, NaN et ±Infinity non indexés), NUL, id (un id ne peut pas contenir NUL). `find(collection, { where: { champ: valeur | { gt, gte, lt, lte } }, limit, after })` : un seul champ indexé (sinon `INVALID`), `limit` de 100 par défaut et 10 000 au plus, résultats triés par (valeur, id), curseur `next` à repasser en `after`. Chaque segment rend ses premières clés visibles de la plage (masques déduits), le miroir du delta est balayé (borné), puis fusion et revérification de la valeur réelle. Écarts : construire l'index d'un gros segment se fait en mémoire, comme un chargement en masse ; une chaîne qui contient NUL peut être manquée par une borne stricte ; un document dont un tableau a plusieurs éléments dans l'intervalle peut ressortir d'une page à l'autre.
- **Contrôle sur le jeu large** (Chromium, avec clé, `*-p1-docs.json`) : mêmes empreintes que la référence, 198 Mo, seul l'en-tête du manifeste en clair. L'import des 5 M d'appels passe de 9 à 10 s à 12,4 s : chaque document est validé et sérialisé en JSON. Q3 au pire, à froid : 485 ms, dans la plage des passages précédents.
- **Tranche 4, étape 1 : mémoire bornée du chargement en masse** (`tests/unit/bulk.test.ts`). `bulkLoad` écrit un segment tous les `bulkChunkDocs` documents (500 000 par défaut, réglable à l'ouverture) et les publie d'un coup à la validation : une panne ou un abandon ne publie rien, et les fichiers écrits sont supprimés (sinon purgés à l'ouverture). Un id en double d'un lot à l'autre est refusé : bornes des ids de chaque lot (rien à vérifier pour des ids croissants), puis filtre de Bloom des lots précédents, puis vérification dans leur segment. `ensureIndex` travaille segment par segment, donc borné du même coup ; les segments de vidage le sont par `deltaMaxRows`. Pic du tas sous Node pour 3 M d'arêtes, mesuré après chaque paquet de 50 000 et ramasse-miettes (le pic transitoire pendant l'écriture d'un segment n'est pas capté) : **196 Mio en un segment, 61 Mio par lots de 500 000 (6 segments), 23 Mio par lots de 100 000**, pour la même durée (environ 7 s). **Contrepartie** : 5 M d'appels donnent 10 segments, donc la lecture fusionnée, plus lente pour les parcours (mesures « Plusieurs segments » ci-dessus) tant que la compaction ne les a pas réunis. Mémoire restante : environ 10 bits par document chargé (filtres des lots), plus le lot en cours.
- **Tranche 4, étape 2 : compaction à mémoire bornée** (`src/storage/compact.ts`, `src/storage/writer.ts`, tests `tests/unit/compact.test.ts`, `writer.test.ts`). `compact(collection)` vide le delta, puis fusionne **en flux** tous les segments en un seul, sans les versions masquées : dictionnaire des nœuds (fusion des listes triées ; l'id dense devient le rang dans l'ordre trié), CSR par nœud (voisins fusionnés par horodatage, entrées masquées sautées), documents par id, index de champ. Tout passe par paquets à travers le cache borné ; la mémoire se limite à des tableaux typés : 4 octets par nœud et par segment, 8 octets par arête, 4 octets par nœud, plus une chaîne sur 64 des noms, des ids et des clés d'index. Elle est **automatique** à la validation d'un chargement en masse de plusieurs lots, et après un vidage quand une collection dépasse `maxSegments` segments (8 par défaut) ; elle réécrit alors toute la collection. Un crash avant la publication ne laisse que des fichiers orphelins.
  - **Format des blocs scellés, version 2** : les données associées portent un drapeau « dernier bloc » à la place du nombre total de blocs, pour sceller en flux. Un fichier tronqué ou allongé de blocs entiers reste refusé (test ajouté pour l'allongement).
  - **Masques et triplets en double** : un masque saute une entrée de son triplet (nœud, voisin, horodatage), pas forcément celle du document masqué. La lecture n'en est pas affectée, mais la compaction suit l'entrée de chaque document : pour les triplets masqués seulement, elle garde une entrée conservée de secours. Défaut trouvé par les tests aléatoires, corrigé.
  - **Mesures**. Sous Node, 3 M d'arêtes par lots de 500 000 : compaction des 6 lots en 6,4 s, chargement complet en 13,2 s (6,6 s en un seul segment, avec 196 Mio de tas au lieu de 61) ; mémoire de la compaction elle-même non mesurée, estimée par construction à environ 30 Mo de tableaux typés pour 3 M d'arêtes. Le répertoire en mémoire des tests recopiait tout le fichier à chaque écriture (coût quadratique en flux) : corrigé, il grandit par doublement. Banc, jeu large, Chromium, avec clé (`*-p1-compact.json`) : mêmes empreintes, un seul segment après la validation, Q3 au pire 443 ms à froid, 200 Mo ; **l'import de 5 M d'appels prend environ 29 s** (14,5 s de lots, 14,3 s de compaction), contre 12 à 14 s en un seul segment, sans borne de mémoire.
  - **Compaction par niveaux** (2026-11-07) : le Worker traite les requêtes une à une, donc une compaction complète automatique figeait toute la base, lectures comprises (14 s sur 5 M d'appels). Après un vidage, la compaction est désormais **par niveaux** : le niveau d'un segment est le logarithme, en base `maxSegments`, de sa taille rapportée à `deltaMaxRows` ; dès qu'un niveau compte `maxSegments` segments, eux seuls sont fusionnés, le résultat montant d'un niveau. Le gros segment d'un chargement en masse n'est réécrit qu'après beaucoup d'écritures. Une fusion partielle reporte au segment fusionné les masques que ses membres portent sur les autres segments (chaque segment garde en mémoire ceux qu'il porte ; ceux qui visent un segment disparu sont ignorés à l'ouverture). Sous Node, base de 2 M d'arêtes chiffrée, `putMany` de 50 000 documents (un vidage chacun) : 0,6 s, et **2,8 s pour celui qui déclenche la fusion des 8 petits segments**, au lieu de 4,4 s pour une compaction complète de 2,45 M (le coût d'une fusion ne dépend plus de la taille de la base). La compaction complète reste à `compact()`, que l'hôte peut lancer au repos, et à la validation d'un chargement en masse. Contrepartie : entre deux compactions complètes, plusieurs segments, donc la lecture fusionnée (environ +25 % sur Q3 avec 6 segments, mesure ci-dessus). Une compaction en arrière-plan, qui laisserait passer les requêtes, demanderait un cache à plusieurs lecteurs : P2.
  - **Écarts** : une fusion de niveau élevé réécrit beaucoup (8 segments de 400 000 documents, tous les 3,2 M d'écritures environ) et fige alors la base quelques secondes ; les nœuds dont toutes les arêtes sont supprimées restent dans le dictionnaire.
- **Index replié** (`ensureIndex(collection, path, { fold: true })`, décidé le 2026-11-07) : sans lui, `find` compare les textes unité par unité, sans règle de langue (« Émilie » après « Zoé », « dupont » ≠ « Dupont »). Avec lui, une chaîne est rangée et cherchée sans accents ni majuscules (NFD, diacritiques supprimés, minuscules), et la revérification compare les formes repliées : l'ordre attendu d'une liste de noms, sans être un tri linguistique complet (ICU). Limite : les ligatures (« œ », « æ ») ne se décomposent pas en NFD, donc « Œuvre » se range après « z ». L'option se fixe à la déclaration ; la redéclarer autrement est refusé.
- **Tests de crash dans le navigateur** (`npm run bench:crash`, `bench/crash-*.ts`, résultats `bench/results/2026-11-07-crash-{chromium,firefox}.json`). La page charge une base de 20 000 arêtes (par lots, compactés), puis enchaîne des opérations déterministes : `putMany` (nouveaux documents et retouches), `deleteMany`, et une compaction complète toutes les 40 opérations, avec des seuils bas (`deltaMaxRows` 2 000, `maxSegments` 3) pour que vidages et fusions par niveaux tombent souvent. Le pilote coupe après un nombre aléatoire d'opérations annoncées et un délai aléatoire, par **SIGKILL de tous les processus du navigateur** ou par fermeture de l'onglet. À la réouverture, la base doit être **exactement dans l'état d'après un préfixe des opérations au moins aussi long que ce qui a été annoncé** : aucune opération annoncée perdue, chaque opération entière ou absente, dans l'ordre. La vérification relit tous les documents jamais écrits, des voisinages et un `find` paginé. **40 coupures sur 40** (Chromium 156, Firefox 157, avec et sans clé, dont 20 SIGKILL) : à chaque fois, l'état d'après les opérations annoncées plus 0 à 3 opérations validées dont l'annonce s'était perdue avec le processus. Une première version du banc n'admettait qu'une opération d'avance et a signalé à tort 5 échecs ; l'audit des bases (`bench/crash-audit*-worker.ts`, en lecture seule) a montré qu'elles étaient dans l'état d'après deux opérations de plus, validées mais non annoncées. Ce que ces tests ne couvrent pas : une coupure de courant (cache du système d'exploitation perdu), un quota atteint, Safari.
- **Tranche 5 : journal à la place de SQLite3MC** (2026-11-07, décision 5). Les descriptions ci-dessus des tranches 2 à 4 parlent du delta SQLite3MC d'alors ; le reste (masques, vidage, fusion, compaction) est inchangé. Format : « NDBJ », version, une **trame d'identité** (séquence `flushedSeq`, écrite et forcée avant que le manifeste ne désigne le journal), puis des trames (longueur, corps scellé ou CRC32). La séquence de départ vient du manifeste, qui l'authentifie. Vidage : segments et nouveau journal écrits, manifeste publié avec `flushedSeq` et le nom du nouveau journal, puis l'ancien supprimé (orphelin purgé à l'ouverture en cas de crash). À l'ouverture, une trame incomplète ou invalide en fin de fichier (écriture interrompue, jamais annoncée) est coupée ; une trame invalide suivie d'une trame valide, une trame d'identité illisible (journal altéré ou étranger) ou un journal manquant rendent `CORRUPT`. Il n'y a plus de base « sans delta » : toute base a son journal. **Banc de crash, même protocole qu'avec SQLite3MC** (`*-crash-{chromium,firefox}-journal.json`) : **40 coupures sur 40**, Chromium et Firefox, avec et sans clé, dont 19 SIGKILL ; à chaque fois l'état d'après les opérations annoncées plus 0 à 6 opérations validées non annoncées. Paquet construit (`dist/`) essayé depuis une page extérieure dans les deux navigateurs : ouverture avec clé, collection d'arêtes à champs déclarés, index replié, écritures, `get`, `adjacent`, `find`, vidage, réouverture, mauvaise clé refusée (`WRONG_KEY`). Le coût des écritures courantes dans le journal n'est pas encore mesuré à part.
- **Paquet** (`npm run build`, `vite.lib.config.ts`, `tsconfig.build.json`) : `dist/index.js` (client, 7 Ko), le Worker en morceau séparé, référencé par une URL relative au paquet (`base: './'`), les types dans `dist/types`, `exports` dans le `package.json`. Rien n'est chargé à l'import.
- **Tranche 6 : positions 2D et périodes** (`src/indexes/specs.ts`, `src/storage/points.ts`, tests `tests/unit/spatial-temporal.test.ts`).
  - **Points** : `ensurePointIndex(collection, nom, { x, y })` (deux chemins de nombres finis : `position.x`/`position.y` d'un canevas, `geo.lng`/`geo.lat` d'une carte ; pas des champs d'arête) ; `inBox(collection, nom, { minX, minY, maxX, maxY }, { limit })`, bornes comprises, sans ordre, au plus `limit` (1 000 par défaut) avec un drapeau `truncated` ; **pas de curseur** (la courbe de chaque segment n'a pas d'ordre global). Par segment : points rangés selon la courbe de Hilbert (`src/indexes/spatial/hilbert.ts`), position de chaque document, rectangles des blocs de 128 points résidents ; les blocs voisins retenus sont lus d'un seul tenant. Les versions masquées sont écartées, le miroir du delta est balayé et prime. La compaction **reconstruit** l'index de points sur les documents fusionnés (sa quantification dépend des bornes de chaque segment), en tableaux typés : environ 28 octets par point.
  - **Périodes** : `ensureIntervalIndex(collection, nom, { start, end? })` (nombres, par exemple des ms ; fin absente ou antérieure : un instant ; un document sans début n'y est pas, comme dans la timeline de ZN) ; `inWindow(collection, nom, [t0, t1], { limit, after })`, chevauchement bornes comprises, trié par (début, id), paginé comme `find`. Index de champ interne sur le début ; chaque segment garde à part ses **256 intervalles les plus longs** au plus (dans le manifeste, chiffré), revérifiés à chaque requête, et la plus grande durée des autres, qui règle seule la remontée dans le temps. Un intervalle hors norme (une société active depuis 30 ans) ne fait donc pas relire l'historique. Sur une collection d'arêtes, `start` peut être le champ `at` déclaré.
  - `find` et `inWindow` partagent une lecture par tranches d'un index trié (`scanRange`) qui remplit la page malgré les documents écartés par la revérification.
  - **Tests** : modèle logique, à travers chargement par lots, delta, vidages, fusion par niveaux, compaction, réouverture, retouches et suppressions ; bords du rectangle, coordonnées négatives et géographiques, valeurs non numériques ignorées ; intervalles qui débordent des deux côtés, instants, sans date, un intervalle de vingt ans. Trois mutations (masques retirés d'`inBox`, intervalles longs ignorés, revérification retirée) font échouer les tests.
  - **Mesures sous Node, avec clé** (non mesuré dans le navigateur) : 2 M de points chargés, indexés et compactés en 7,7 s, 1 Mio résident ; `inBox` sur 1 % de la surface (19 813 points) en 172 ms à froid et 135 ms à chaud, l'essentiel pour relire les documents ; sur 0,01 % (199 points) en 10 ms. `inWindow` sur un mois parmi 200 000 éléments étalés sur 10 ans : 6,9 ms, et 6,1 ms avec un élément de 30 ans en plus.
  - **Écarts** : pas de requête par polygone (`inArea`) ni de distance géodésique (le rectangle est en coordonnées brutes) ; plus de 256 intervalles longs dans un segment font de nouveau remonter loin (arbre d'intervalles : P2).
- **Écritures courantes** (`npm run bench:ops`, `bench/ops-*.ts`, `bench/results/2026-11-07-ops-{chromium,firefox}.json`). Documents de la taille d'un élément de ZN (environ 350 octets), une transaction par appel. Comparés : NeuroneDB sans et avec clé (chaque lot forcé sur le disque avant d'être annoncé) ; IndexedDB (Dexie) en clair ; IndexedDB avec chaque document scellé en AES-256-GCM avant l'écriture (« IndexedDB chiffré ») ; le même en durabilité stricte (Chromium : par défaut, IndexedDB n'y force pas chaque transaction sur le disque). p50, avec clé, NeuroneDB contre IndexedDB chiffré :

  | | Chromium 156 | Firefox 157 |
  |---|---|---|
  | lot de 1 | 0,6 contre 0,3 ms (0,9 en strict) | 1 contre 1 ms |
  | lot de 10 | 0,7 contre 0,9 ms | 1 contre 2 ms |
  | lot de 100 | 1,4 contre 6 ms | 2 contre 7 ms |
  | lot de 1 000 | 8,5 contre 59 ms | 15 contre 44 ms |
  | retouches par 100 | 1,4 contre 5,4 ms | 2 contre 8 ms |
  | réouverture, 16 200 documents dans le delta | **97 contre 1,2 ms** | **201 contre 22 ms** |
  | pire lot de 1 000 (vidage du delta à 50 000 lignes) | 215 contre 67 ms | 432 contre 364 ms |

  À partir de 10 documents par lot, NeuroneDB écrit **3 à 7 fois plus vite** qu'IndexedDB chiffré. Il perd à la réouverture, qui rejoue le journal pour reconstruire le miroir (coût borné par `deltaMaxRows`), et sur le lot qui déclenche un vidage. Pour ZN : grouper les écritures (une transaction par vidage de Y.js), et baisser `deltaMaxRows` si la réouverture compte plus que le débit. Les forçages sur le disque sont peu coûteux ici (0,6 ms pour un lot d'un document) : machine de développement, disque rapide, non mesuré ailleurs.
- **Plusieurs onglets** (décision 11) : verrou Web Locks dans le client. Essayé dans Chromium et Firefox depuis le paquet construit : second onglet refusé en 0 à 1 ms ; ouverture après la fermeture du premier ; après la fermeture brutale d'un onglet (sans `close()`), un nouvel onglet ouvre la base en 37 à 73 ms et relit ce qui avait été écrit.
- **Tranche 7 : recherche plein texte** (`src/indexes/fulltext/tokenize.ts`, tests `tests/unit/search.test.ts`). `ensureTextIndex(collection, nom, [chemins])` (textes, ou tableaux de textes) ; `search(collection, nom, texte, { limit, after, prefix })` : documents qui contiennent **tous** les mots, le dernier pouvant n'être qu'un début de mot (par défaut, deux lettres au moins : « dup » trouve « Dupont ») ; **sans pertinence** (BM25 : P3) ; le mot le plus rare (compté sans lecture) mène : sa plage est lue en flux par la lecture de `find`, chaque document revérifié sur tous les mots ; mémoire bornée par une page, jamais de refus. Ordre par id, ou par (mot trouvé, id) quand le début de mot mène (un document peut alors ressortir d'une page à l'autre). Mots découpés comme FTS5 unicode61 (minuscules, sans diacritiques), avec le même code que les références du banc. Un index texte est un index trié de clés (mot, id) : même format, même fusion à la compaction que les index de champ. Les versions masquées sont écartées et chaque résultat est revérifié sur son texte ; retirées ensemble, ces deux gardes font échouer les tests. Sous Node, avec clé, 300 000 messages du jeu simulé (226 mots distincts) : chargement et index en 2,1 s ; 100 premiers résultats en 0,5 à 6,5 ms pour un mot rare ou courant (268 à 20 814 documents), **0,6 à 0,8 ms pour un mot présent dans 76 410 messages** (26 à 31 ms quand tous les ids étaient triés en mémoire), 1,6 à 8 ms pour deux mots qui ne se rencontrent pas. Écarts : le temps suit la liste du mot le plus rare (pas de mots vides retirés, pas de listes compressées). Une première version, qui triait tous les ids en mémoire puis refusait au-delà d'un plafond, aurait fait échouer une zone de recherche dès la deuxième lettre d'un mot courant : remplacée par la lecture en flux.
- **Tranche 8 : plus court chemin dans le moteur** (`db.path(collection, a, b, { maxDepth, window })`, tests `tests/unit/path.test.ts`). Parcours bidirectionnel, niveau par niveau, du côté dont la frontière a le moins d'arêtes (degrés lus dans les offsets résidents) ; sur les ids denses quand la collection a un seul segment sans delta ni masque, sur les identifiants sinon ; seul le chemin trouvé est converti en identifiants. Comparé à un parcours naïf : longueur minimale, chemin fait d'arêtes de la fenêtre, sur un segment, sur plusieurs avec masques, après compaction. Jeu large, avec clé (`*-p1-noyau.json`), mêmes empreintes que la référence : **Q3 en 0,9 ms au p50 et 2,7 ms au pire (Chromium), 1 et 4 ms (Firefox)**, contre 125 et 561 ms, 92 et 481 ms par l'algorithme commun ; Q2 depuis un numéro de service par `neighbors` : 166 et 214 ms au p50 contre 429 et 487 ms. Le moteur de banc expose `path`, `neighbors` et `adjacent` comme « noyau ».
- **Verrou d'onglet, défaut corrigé** : sous Firefox, la libération d'un verrou Web Locks est asynchrone ; fermer puis rouvrir aussitôt dans le même onglet rendait `BUSY` (trouvé par le banc, qui rouvre pour vérifier la mauvaise clé). Le client attend désormais la libération de son propre verrou ; un autre onglet reste refusé tout de suite. Essayé : 20 fermetures et réouvertures enchaînées, double ouverture dans un onglet refusée, autre onglet refusé en 0 à 1 ms, dans les deux navigateurs.
- **Durcissement, chantier 1 : limites du format** (décision 12, tests `tests/unit/limits.test.ts`). Offsets 64 bits, plafond de lignes par segment (fusion : bornes hautes vérifiées avant d'écrire), lots du chargement en masse coupés aussi au-delà de 256 Mio de texte (`bulkChunkBytes`, option interne), vérification à l'ouverture des tailles de tous les fichiers d'un segment contre le manifeste, des offsets du CSR (croissants), des bornes résidentes et des masques ; à la lecture, des offsets (entiers, croissants, dans le fichier). Contrôle par mutation : sans la vérification des offsets, un offset altéré remonte en exception brute. Les fichiers de plus de 4 Gio ne sont pas essayés pour de vrai (non mesuré) : la garantie tient au type des offsets. Le doublement des fichiers d'offsets (8 octets par chaîne au lieu de 4) n'est pas mesuré ; sur les tests, aucun écart de durée.
- **Durcissement, chantier 2 : CRC-32 par bloc sans clé** (décision 13, `src/crypto/crc32.ts`, `CHECKSUM` dans `src/crypto/cipher.ts`). Le contrôle est un `BlockCipher` (sans nonce, étiquette de 4 octets) : le cache, l'écriture en flux et `sealFile` n'ont plus de chemin « en clair » à part. Le journal reprend le même CRC-32. Tests : suite commune des chiffres (bit modifié, blocs échangés, fichier renommé, tronqué ou allongé), cache, écriture en flux, et sur une base : octet altéré dans un corps, fichier tronqué, contenu d'un autre fichier, tous `CORRUPT`. Contrôle par mutation : sans la vérification du CRC, l'octet altéré passe.
- **Durcissement, chantier 3 : fuzzing des décodeurs** (`tests/unit/fuzz.test.ts`, 300 cas à chaque `npm run test`, `FUZZ_CASES=3000` pour une passe longue : 42 s, sans échec). Une base réelle (arêtes et documents, index de champ, d'intervalles, de points et plein texte, plusieurs segments, masques, journal) est altérée puis interrogée par toutes les opérations publiques, compaction et écriture comprises. Le CRC refusant toute altération brute, on altère le **clair** d'un fichier et on le rescelle (bit inversé, u32 ou f64 extrêmes, troncature, ajout, mots permutés, octets nuls, contenu d'un autre fichier), ou on republie le manifeste avec une valeur structurelle fausse et une somme juste (compteurs, fichiers échangés, index). Propriété : chaque opération réussit ou rend `CORRUPT`, jamais `INTERNAL` ni une exception brute. La première passe a trouvé 17 échecs en trois familles, corrigées : corps JSON décodés sans contrôle (`SyntaxError` brute) ; à l'ouverture d'un segment, fichiers lus avant la vérification de leur taille et description du segment non validée ; ids denses et positions lus sur le disque (voisins, ids du dictionnaire trié, positions du CSR et des points, millisecondes) utilisés sans borne, ce que le cache voyait comme une lecture hors fichier (`INTERNAL`). Contrôle par mutation : sans le contrôle des corps, le fuzzing échoue. Limite : une altération qui garde une valeur plausible (un horodatage, un caractère d'un corps) n'est vue que par le CRC ou l'étiquette, pas par les décodeurs ; une boucle sans fin serait vue par le délai du test, pas isolée.
- **Reste à faire dans la P1** : rien de bloquant pour l'intégration ; les mesures de mémoire du Worker dans le navigateur (`performance.memory` n'y existe pas).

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

Mesures du prototype retenu : option B, AES-256-GCM, blocs de 64 Kio, cache de 64 Mio, jeu large (5 M d'appels), p95 de l'algorithme commun des bancs (BIGDATA §9.6, fichiers `bench/results/2026-11-07-large-segments-aes-paged-b64-c64-*-leviers.json`). Tous les cas sont justes sur la vérité de terrain. **Le moteur de `src/` devra les retrouver.**

| Critère | Seuil | Prototype, Chromium 156 | Prototype, Firefox 157 |
|---|---|---|---|
| **Q2, 2 sauts sur toute l'année (seuil de référence, validé)** | **p95 < 100 ms** | 2,6 ms ✓ | 11 ms ✓ |
| Q1 voisins communs | p95 < 100 ms (proposé) | 0,9 ms ✓ | 3 ms ✓ |
| Q5 zone et créneau | p95 < 100 ms (proposé) | 1,1 ms ✓ | 5 ms ✓ |
| Q8 fenêtre 2D, sans limite / 1 000 premiers | p95 < 100 ms (proposé) | 11 / 0,5 ms ✓ | 19 / 1 ms ✓ |
| Q3 plus court chemin, 4 sauts au plus | p95 < 500 ms (proposé) | 253 ms ✓ | 391 ms ✓ |
| Q4 co-présence | p95 < 500 ms (proposé) | 2,4 ms ✓ | 6 ms ✓ |
| Q7 après filtrage par le graphe et le temps | p95 < 300 ms, scénarios dans les 20 premiers (proposé) | 9,1 ms ✓, plein texte seulement | 23 ms ✓, plein texte seulement |
| Import de 5 M d'événements, index compris | quelques minutes, dans le Worker (proposé) | 19 s ✓ | 35 s ✓ |
| Surcoût du chiffrement | < 30 % en relatif ; à défaut, meilleur en absolu que A′ chiffrée au même budget (décidé) | passé : spatial et texte 0 à 16 %, Q2 sur l'année +18 à +41 % selon la méthode, absolu meilleur sur les requêtes lourdes (BIGDATA §9.6) | idem, mesures plus bruitées |
| Mémoire du Worker | < 500 Mo (proposé) | **non mesurée** ; le prototype ne borne que le clair (§5, Mémoire) | idem |
| Opérations courantes dans le delta, chiffré | meilleures qu'IndexedDB chiffré (proposé) | moteur de `src/`, journal (`*-ops-chromium.json`) : lots de 100 en 1,4 ms contre 6 ms, de 1 000 en 8,5 contre 59 ms ✓ ; lot de 1 : 0,6 contre 0,3 ms ; réouverture 97 contre 1,2 ms ✗ | lots de 100 en 2 contre 7 ms, de 1 000 en 15 contre 44 ms ✓ ; réouverture 201 contre 22 ms ✗ |

Le moteur de `src/`, avec clé : Q2 sur l'année à 10 et 16 ms ✓ ; Q3 par `db.path` (parcours du moteur sur ses ids denses) au pire à **2,7 ms (Chromium) et 4 ms (Firefox)** ✓. Par l'algorithme commun du banc (un appel à `adjacent` par saut, noms rematérialisés à chaque saut), Q3 reste à 480 à 900 ms au pire sous Firefox : ZN doit appeler `path` (§7, État de la P1).

Seul le seuil de Q2 est validé ; les autres sont des propositions. Q2 depuis un numéro de service, très connecté, prend 248 et 433 ms (pas de seuil). Les parcours lourds (Q3, Q2 à 3 sauts, Q2 depuis un numéro de service) paient encore +67 à +149 % de déchiffrement : un budget séparé pour le graphe, ou des blocs plus grands pour le CSR, restent à mesurer.

## 9. Risques

- **Fiabilité des données : le format est notre code.** Le format de segment, le cache, le manifeste et le vidage du delta n'ont pas l'âge de SQLite. L'immutabilité limite le risque, mais les tests de crash et le fuzzing du décodage et du déchiffrement sont obligatoires dès la P1.
- **Le journal du delta est notre code** (il remplace SQLite3MultipleCiphers depuis le 2026-11-07) : sa durabilité repose sur l'ordre écriture, forçage, annonce, et sur les tests de crash du moteur. SQLite3MultipleCiphers reste dans `vendor/` pour les bancs seulement.
- **Mémoire par onglet.** Les moteurs embarqués plantent quand ils dépassent les limites du navigateur. Le cache du moteur est borné dans une arène fixe (§5, Mémoire), mais le chargement en masse construit encore tout en mémoire, et la mémoire totale du Worker n'est pas mesurée (`performance.memory` n'existe pas dans un Worker).
- **Durabilité non vérifiée face à une coupure de courant**, et quota non testé (BIGDATA §9.4). Les tests de crash du moteur (§7, État de la P1) ont tué le navigateur (SIGKILL) ou fermé l'onglet, 40 fois sans perte ; pas la machine.
- **Quotas OPFS, Safari.** Les quotas varient selon les navigateurs, et les données peuvent être évincées sans `navigator.storage.persist()`. Safari n'a pas été mesuré.
- **Compatibilité entre versions.** Format versionné, et une version ancienne ne doit jamais corrompre une base plus récente.
- **Blocage intermittent du banc sous Firefox** : trois passages du moteur `neuronedb` sur le jeu large se sont figés pendant l'import, navigateur inactif, deux fois à 1,5 M d'appels et une fois avant 500 000. Les passages suivants, avec une sonde qui signale l'étape en cours (lecture du fichier ou insertion) au-delà de 30 s sans progrès, ont abouti. La cause n'est pas établie : lecture en flux depuis le serveur Vite du banc, ou message perdu entre le Worker du banc et celui de NeuroneDB. La sonde reste dans `bench/worker.ts` pour la trancher à la prochaine occurrence. Le client de NeuroneDB doit de toute façon rejeter ses appels en cours si son Worker meurt sans événement `error` (P1).
- **Mesures sur une seule machine.** La même référence varie de 1,2 à 5 fois d'un passage à l'autre (BIGDATA §9.5) : seules les colonnes d'un même passage se comparent finement. Firefox arrondit à la milliseconde.
- **Compatibilité des navigateurs.** OPFS et `SyncAccessHandle` ne se comportent pas de la même façon sous Chrome, Firefox et Safari. Par exemple, Chromium garde jusqu'à 2 s les fichiers d'un Worker terminé (BIGDATA §9.4). Il faut mesurer sur chacun.
- **Effort** : non chiffré.

## 10. Limites de la v0

Limites assumées du moteur à la fin de la P1, relevées par une revue critique du 2026-11-07, avec la phase qui les traite. Les choix tranchés avec l'utilisateur sont marqués comme tels.

| Limite | État | Traitée en |
|---|---|---|
| **Pas de migration de format** : un manifeste, un segment, un journal ou un bloc d'un format différent est refusé (`FORMAT`), et la base est à recréer | acceptable tant que rien n'est diffusé | **prérequis avant toute diffusion** (avant l'intégration dans ZN en production) |
| `find` : une condition sur un seul champ | les autres conditions se filtrent chez l'hôte | P2 (planificateur, intersections) |
| `search` : sans pertinence ; le mot le plus rare mène, lu en flux (mémoire bornée par une page, jamais de refus) ; un mot très fréquent sans mot plus rare coûte du temps de lecture | ordre par id, ou par (mot, id) quand le début de mot mène | P3 (BM25, listes compressées) |
| `inBox` : sans curseur (limite et `truncated`), rectangle en coordonnées brutes, pas de polygone ni de distance géodésique ; un seul niveau de blocs, non mesuré au-delà de 2 M de points | la grille 16 bits de la courbe ne fait qu'ordonner les points (coordonnées exactes, filtre exact) | P2 (`inArea`, niveaux), si un besoin apparaît |
| `inWindow` : au-delà de 256 intervalles longs par segment, la remontée dans le temps s'allonge | | P2 (arbre d'intervalles) |
| Arêtes sans date absentes de toute fenêtre finie (`UNDATED`) | **choix de l'utilisateur** : comme la timeline de ZN | — |
| `bulkLoad` réservé à une collection neuve ou vide | les ajouts suivants passent par `putMany` | P2, si un besoin apparaît |
| Pas de transaction sur plusieurs collections, ni de lecture-modification atomique exposée | chaque `putMany` ou `deleteMany` est atomique sur sa collection ; l'hôte (Y.js pour ZN) reste la source de vérité | P2, si un besoin apparaît |
| Le Worker traite les requêtes une à une : une compaction complète (`compact()`, validation d'un chargement en masse) fige la base pendant sa durée | la compaction automatique est par niveaux (2,8 s au pire mesuré pour 8 petits segments) ; `compact()` est à lancer au repos | P2 (compaction en arrière-plan, cache à plusieurs lecteurs) |
| Réouverture en O(journal) : le delta est rejoué en mémoire (97 et 201 ms pour 16 200 documents) | borné par `deltaMaxRows` (50 000 par défaut) | P2, si la réouverture compte plus que le débit (vidage à la fermeture) |
| Un seul onglet par base (`BUSY`) | **choix de l'utilisateur** : ZN bascule sur son mode collaboratif ; pas de réplication | P6 (réplication) |
| Ordre des chaînes : unités UTF-16 ; repli (`fold`) partiel (NFD, minuscules ; ligatures non décomposées) ; une chaîne contenant NUL peut échapper à une borne stricte (résultats revérifiés, donc justes) | documenté dans `src/indexes/fields.ts` | — |
| Mémoire non mesurée dans le navigateur (`performance.memory` absent d'un Worker) | cache borné et alloué au fur et à mesure (une petite base ne réserve que ce qu'elle lit) ; compaction en tableaux typés | P2 (mesure par `measureUserAgentSpecificMemory`, si disponible) |
| Intégrité sans clé : un CRC-32 détecte la corruption, pas une altération volontaire | avec clé, chaque bloc est authentifié (AES-GCM) | — (décision 13) |
| Tests navigateur : OPFS, onglets, coupures | automatisés par `npm run test:browser` (paquet construit, onglets, coupures courtes) ; les bancs complets restent manuels | — |

Hors du moteur : `rust/neuronedb-crypto` (XChaCha20, clé globale par `nd_set_key`, pointeurs bruts) et SQLite3MultipleCiphers (`vendor/`) ne servent qu'aux bancs ; ni l'un ni l'autre n'est un chemin de production.

## Sources

- Kùzu : [README kuzudb/kuzu](https://cdn.jsdelivr.net/gh/kuzudb/kuzu@master/README.md), [PyPI kuzu](https://pypi.org/project/kuzu/), [RyuGraph](https://blog.ryugraph.io/posts/introducing-predictable-labs-and-ryugraph)
- DuckDB-WASM : [Extensions for DuckDB-Wasm](https://duckdb.org/2023/12/18/duckdb-extensions-in-wasm.html), [doc des extensions WASM](https://www.duckdb.org/docs/current/clients/wasm/extensions.html)
- SQLite WASM : [building.md](https://sqlite.org/wasm/doc/trunk/building.md)
- IA dans le navigateur : [guide Intel](https://www.intel.com/content/www/us/en/developer/articles/technical/web-developers-guide-to-in-browser-llms.html)
