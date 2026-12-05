# Suivi de la P4 : NeuroneDB dans ZeroNeurone

Liste tenue à jour au fil du travail. `[x]` fait et vérifié, `[ ]` à faire. Pour chaque case cochée, la
preuve est donnée : tests, mesure, ou commit.

Lieux :
- **NeuroneDB** : ce dépôt, branche `main` (`feat/segments-graphe` jusqu'au 2026-11-09).
- **ZN** : une copie de travail, `~/RetD/zn-neuronedb`, branche `feat/neuronedb`. Le ZN de production n'est
  jamais modifié ; la copie suit ses versions (`git fetch prod`).

Décisions prises :
- **une base NeuroneDB par dossier** (2026-11-08, revient sur le choix d'une seule base : un second onglet
  ZN aurait été bloqué quel que soit le dossier ouvert). Les données communes à tous les dossiers restent
  dans une petite base IndexedDB, qui accepte plusieurs onglets ;
- Y.js reste la référence des données éditées et de la collaboration ;
- le format est versionné et migrable (DESIGN, décision 14) ; format courant : 13 (INTEGRATION §10) ;
- ordre de travail : palier 1, puis palier 2 (gros volumes), puis le moteur de requêtes, puis les analyses
  de graphe, puis le classement de la recherche ;
- **NeuroneDB par défaut, sans retour vers Dexie** (2026-11-08) : plus de réglage ; Dexie ne garde que
  les données communes et ne sert de source qu'une fois, au passage d'une ancienne installation ;
- **API des plugins vers NeuroneDB** (2026-11-08) : `api.storage`, lecture des tables de chaque dossier
  et requêtes du moteur ; les écritures restent des actions de ZN (Y.Doc) ; `api.db` garde les tables
  communes, assets et pluginData.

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

## Palier 1 : les données des dossiers dans NeuroneDB

But : chaque dossier a sa base NeuroneDB, chiffrée index compris. Les données communes restent dans une
petite base IndexedDB (Dexie), qui accepte plusieurs onglets. Y.js reste la référence des données
éditées ; l'usage de ZN ne change pas.

Conception :
- [x] Interface renommée `StorageAdapter` (ZN, commit `a23c0df`).
- [x] Registre unique des tables du dossier (`DOSSIER_TABLES`) : les deux moteurs, les bascules, la
  suppression, la purge, le contrôle de purge et les tests s'en servent (ZN `fa0b56e`).
- [x] Accès par dossier : chaque lecture ou écriture désigne son dossier (`storage().dossier(id)`) ;
  dépôts avec le dossier en premier argument ; plugins : anciennes signatures appliquées au dossier
  ouvert. Fait pour les éléments et les liens (ZN `c9623f1`, e2e Dexie 117/117, NeuroneDB 115 + 1 délai
  dépassé sous charge, 3/3 seul) ; les autres tables suivent la même forme.
- [x] Une base par dossier, ouverte quand le dossier sert, fermée ensuite ; deux noms en alternance pour
  le rechiffrement (ZN `7b3619b`).
  - [x] (a) Gestionnaire des bases (`neuronedbPool`), testé sous Node : contrat, ids identiques dans deux
    dossiers, comptage des utilisateurs, 50 ouvertures de suite, rechiffrement, purge (ZN `cd31d26`).
  - [x] (b) Branché dans ZN : marqueur dans une table à part, `storageBases` (aujourd'hui dans la base
    `zeroneurone-storage`, schéma principal inchangé), bascules dossier par dossier, attente de la clé
    quand la session est verrouillée (ZN `7b3619b`).
  - [x] (c) Dossier ouvert : base maintenue ouverte ; comptes de l'accueil gardés à la fermeture de la
    base, effacés dès qu'elle rouvre (ZN `7b3619b`).
  - [x] (d) e2e : deux onglets sur deux dossiers, le même dossier deux fois (refus clair), bascules et
    chiffrement, sous Chromium et Firefox (ZN `7b3619b`).
- [x] Le même dossier dans un second onglet : refus clair à l'ouverture (`BUSY`, message de NeuroneDB).
- [x] Un message propre à ZN pour ce refus, 11 langues (ZN `3138e09`).
- [x] Pas de passage en mode collaboratif entre onglets (décision du 2026-11-08) : le refus clair suffit.

Tables d'un dossier, vers sa base NeuroneDB (nombre de fichiers de ZN qui y accèdent directement) :
- [x] `elements`, `links` : dans la base du dossier (ZN `7b3619b`).
- [x] `views` (8) — par l'interface, contrat sur les deux moteurs (ZN `fa0b56e`) ; base séparée : étape suivante
- [x] `reports` (7) — par l'interface, contrat sur les deux moteurs (ZN `fa0b56e`) ; base séparée : étape suivante
- [x] `canvasTabs` (6) — par l'interface, contrat sur les deux moteurs (ZN `fa0b56e`) ; base séparée : étape suivante
- [x] `savedQueries` (6) — par l'interface, contrat sur les deux moteurs (ZN `fa0b56e`) ; base séparée : étape suivante
- [x] `comments` (6) : zone d'import, migrée vers le Y.Doc — par l'interface (ZN `fa0b56e`)
- [x] `assets` (5) : **reste dans Dexie** (décision du 2026-11-08). OneNeurone y écrit par `api.db.assets`,
  et une ligne peut peser plusieurs Mo (texte extrait, miniatures), que le journal de NeuroneDB garde en
  mémoire jusqu'au vidage. À reprendre si le volume l'exige.
- [x] `pluginData` (4) : **reste dans Dexie**, pour la même raison (stockage libre des plugins, résultats
  d'OCR) ; elle n'est touchée que par l'API des plugins et sa synchronisation avec le Y.Doc.

Données communes, et tables qui restent dans Dexie :
- [x] `dossiers` (25 fichiers) : reste dans Dexie (données communes) ; les comptes de l'accueil sont gardés
  dans `storageBases` à la fermeture de chaque base.
- [x] `tagSets`, `customIcons`, `jsonMappings`, `pluginData` globales, `_encryptionMeta` : restent dans Dexie.
- [x] Les 3 tables communes en clair (tagSets, customIcons, jsonMappings) **restent en clair** (décision du
  2026-11-08) : les chiffrer changerait la base principale, qu'un ZN antérieur doit pouvoir relire.

Opérations :
- [x] Suppression d'un dossier : suppression de sa base (effacement réel, immédiat) ; un dossier pas
  encore passé dans NeuroneDB est effacé de Dexie (ZN `7b3619b`).
- [x] Écritures sur plusieurs tables d'un dossier atomiques : une écriture par dossier (`insertByDossier`,
  `writeMany` du moteur) pour les imports de graphes et la restauration d'une sauvegarde.
- [x] Dossier fermé : un import retient la base du dossier visé du début à la fin (`hold`) ; les autres
  opérations ouvrent et ferment la base, une ouverture attendant la fin d'une fermeture en cours (ZN `89f34f8`).
- [x] Contrôle de purge étendu : les tables du dossier comptées par l'interface, quel que soit le moteur.
- [x] Bascules Dexie ↔ NeuroneDB et rechiffrement, dossier par dossier (ZN `7b3619b`).
- [x] Dépôts des plugins : anciennes signatures (API et mode workspace), le dossier retrouvé d'après l'id
  comme Dexie le faisait (import ForeNeurone sans dossier ouvert) (ZN `30c58eb`).
- [x] NeuroneDB par défaut : réglage et retour vers Dexie retirés ; suite e2e sous NeuroneDB : 119 réussis,
  3 sautés (comme ZN d'origine) ; copie de ZN sur les ports 5180 et 4180 (ZN `0718677`).
- [x] `api.storage` pour les plugins : lecture des tables de chaque dossier, requêtes (voisinage, chemin,
  recherche) ; documentation des plugins (FR, EN) ; `api.db` déclarée dépréciée pour les tables des
  dossiers (ZN `1faf4ce`).
- [x] Écritures d'un plugin par les dépôts : elles n'écrivaient que la copie (perdues à l'ouverture d'un
  dossier qui avait déjà un Y.Doc). Reportées dans le Y.Doc, champs changés seulement, tout de suite si le
  dossier est ouvert, sinon à son ouverture (`pendingRows`) (ZN `f7df036`).
- [x] Passage d'une installation existante (Dexie → NeuroneDB) **sur accord** : fenêtre à l'accueil (11
  langues), sauvegarde complète proposée, passage définitif annoncé, « Plus tard » ne change rien ; avant
  l'accord, les dossiers d'avant restent servis par Dexie ; un passage accepté puis interrompu reprend
  (ZN `e1dfef7`).
- [x] Base principale laissée en **schéma v15** : `storageBases` et `pendingRows` vivent dans une base à
  part (`zeroneurone-storage`), si bien qu'un ZN antérieur ouvre encore la base (ZN `e1dfef7`).
- [x] Ce qu'un ZN antérieur montre, vérifié avec ZN 2.92.2 sur les mêmes données (même adresse, même profil,
  aucune erreur de page) : la base s'ouvre ; un dossier passé s'ouvre avec tout son contenu (Y.Doc), y
  compris ce que la nouvelle version a ajouté ; un dossier créé par la nouvelle version s'ouvre aussi ;
  seul l'accueil affiche 0 élément (copie Dexie vide). Texte de la fenêtre précisé (ZN `9458421`).
  Non vérifié : un dossier jamais ouvert depuis son import (Y.Doc vide) pourrait y apparaître vide.
  Et une modification faite dans l'ancien ZN (sans changer le nombre d'éléments) pourrait ne pas
  atteindre la copie dans la base NeuroneDB : le contrôle à l'ouverture ne compare que les nombres de
  lignes. L'affichage reste juste (Y.Doc) ; l'accueil, les exports et les plugins lisent la copie.
- [x] Suite e2e verte sous Dexie et sous NeuroneDB, sauf `canvas-link-multiplicity` (intermittent, aussi
  sous Dexie) ; test de deux onglets sur deux dossiers (ZN `7b3619b`).
- [x] Mesures dans le navigateur (Chromium, sans chiffrement, médianes de 3 passages ; ZN `5b2a830`,
  `docs/bench/2026-11-08-storage.md`) : Dexie (ZN 2.92.2) → NeuroneDB, à 5 000 éléments : import
  2 612 → 2 580 ms, accueil 328 → 442 ms, ouverture 529 → 636 ms, suppression 493 → 217 ms.
- [ ] Mesures avec chiffrement, sous Firefox, et sur un gros dossier (palier 2).

## Palier 2 : gros volumes

But : ouvrir et parcourir un dossier de 5 M d'événements sans tout charger. Critères : premier affichage en
moins de 3 s ; aucun blocage du thread principal de plus de 100 ms ; mémoire du thread principal
indépendante du volume.

Décisions (2026-11-08) :
- **Deux sortes de données dans un dossier.** Le *graphe de travail* (ce que l'analyste crée et modifie)
  reste tel qu'aujourd'hui : Y.Doc, store, collaboration ; les 57 fichiers de ZN qui le lisent en entier
  ne changent pas. Les *données importées en masse* (fadettes, extractions) vivent seulement dans la base
  NeuroneDB du dossier, dans leurs propres collections, jamais dans le Y.Doc ; les vues converties les
  lisent par requête.
- **Promotion** : une ligne importée que l'analyste modifie (ou ouvre pour la travailler) est copiée dans
  le graphe de travail, reliée à son origine ; elle s'affiche dès lors depuis le Y.Doc.
- La masse importée reste locale au navigateur : elle n'est pas partagée en direct avec les
  collaborateurs.
- Premier pas : **fadettes sur le canevas** (numéros = éléments, appels = liens datés).

Étapes :
- [x] (a) Gros dossier de fadettes chargé directement dans la base d'un dossier (5 M d'appels simulés,
  `data/large`), collections à part ; le rechiffrement et la suppression couvrent ces collections.
  Collections `importedElements` (index de points du canevas) et `importedLinks` (arêtes datées), chargées
  par `bulkLoad`, jamais dans le Y.Doc. Chromium, en clair : 200 000 identifiants en 0,8 s,
  5 000 452 appels en 66 s, base de 629 Mio (`e2e/mass-bench.spec.ts`, `ZN_MASS_BENCH=1`). Chiffré : non
  mesuré. La suppression efface la base entière ; le rechiffrement copie toutes les collections (test du pool,
  quelques documents), désormais par chargement en lot : 5 M d'appels en 95 s (Chromium, en clair → chiffré).
  Pendant la copie, le dossier occupe deux fois sa place (l'ancienne base n'est effacée qu'à la fin). Chaque
  base dit si elle est chiffrée : un rechiffrement interrompu (stockage plein) laisse chaque dossier lisible
  sous sa clé, efface la copie partielle et reprend où il s'est arrêté ; vérifié avec un vrai quota plein en
  pleine copie (5 M : dossier intact, une seule base). Refusé d'avance si la place annoncée ne suffit pas
  (le navigateur peut annoncer plus qu'il n'accepte : le retour arrière reste la protection).
  Reprise d'un rechiffrement interrompu : par un nouvel essai du chiffrement, pas encore proposée à l'écran.
- [x] **Terminer un chiffrement interrompu**, avant toute utilisation réelle : activé quand la place manquait,
  le chiffrement se dit actif alors que des dossiers restent en clair sur le disque (lisibles, rien de
  perdu). Ces dossiers sont signalés sur l'accueil et dans les réglages du chiffrement, avec la place que
  demande la copie du plus gros ; « Terminer le chiffrement » reprend la copie (les dossiers déjà chiffrés
  sont sautés), refusée avant toute écriture si la place annoncée ne suffit pas. Une désactivation
  interrompue laisse le chiffrement actif (DEK gardée) et des dossiers déjà en clair : même signalement,
  même bouton, qui les rechiffre (état cohérent : tout chiffré). e2e : l'état laissé par une copie
  interrompue, signalé, terminé, dossier relu sous la clé ; 11 langues.
  Chargement par un outil de dev (`src/dev/massFadettes.ts`), pas encore depuis l'interface.
- [x] (a') **Sauvegarde et export ZIP de la masse importée** : dossier `imported/` du ZIP du dossier (manifeste,
  NDJSON gzip par morceaux de 64 Mio, lisible sans ZN ; un ZN antérieur l'ignore), donc aussi dans la
  sauvegarde complète et l'export chiffré ; absente d'un export anonymisé (elle n'est pas anonymisée).
  Relue seulement dans un dossier qui n'en a pas (pas de fusion dans le dossier ouvert : avertissement) ;
  taille décompressée bornée au fil de la lecture ; un manifeste visant une table du graphe de travail est
  refusé. ZIP jusqu'à 2 Go avec NeuroneDB s'il porte une masse (500 Mo sinon). 5 M d'appels (Chromium, en
  clair, profil sur disque) : ZIP de 125 Mio, export 47 s, import dans un nouveau dossier 71 s, mêmes
  documents. Moteur corrigé pour cela : l'export relisait le CSR à chaque page au-delà du cache
  (5 M : 434 s → 22 s sous Node, commit `2bfec6f`). Sauvegarde complète de plusieurs grosses masses : un
  seul fichier sans plafond, relu en mémoire, non mesuré.
- [x] (a'') **DataLake à part du ZIP du dossier** (demande de l'utilisateur, 2026-11-10 ; copie `5698c34`,
  `services/dataLakeArchive.ts`). Format « DataLake » dans Sauvegarde : `imported/` seul et un marqueur
  `datalake.json`, sans `dossier.json` (un ZN antérieur le refuse au lieu d'ouvrir un dossier vide),
  chiffrable (.znzip). Le ZIP du dossier ne porte plus le DataLake que si sa case est cochée (décochée par
  défaut) ; la sauvegarde complète, l'export depuis l'accueil et l'API des plugins le gardent. Export
  bloqué tant que « Anonymiser » est coché. Import dans le dossier ouvert (sans placement) ou depuis
  l'accueil (nouveau dossier) ; refusé si le dossier a déjà un DataLake (un DataLake vidé par
  suppressions est rempli). Tests : unitaires 5, e2e `datalake-archive.spec.ts` (Chromium, Firefox), e2e
  voisins verts. À ajouter au ZN de production avec le reste : la prod ne connaît pas ce format.
  Suites (2026-11-10, copie `d61eafb`, `87e1f9a`) : progression « DataLake : n / total » à l'import (total
  du manifeste), aussi pour un ZIP de dossier qui le porte ; fenêtre « Importer dans le dossier » bloquée
  pendant un import, sauf Annuler, qui abandonne la lecture (rien n'est écrit avant le placement) ou
  arrête le chargement d'un DataLake sans en laisser (aussi depuis l'accueil).
  Reste à décider : fusionner ou remplacer un DataLake existant à l'import. Volume non mesuré (à 5 M,
  le ZIP chiffré tient tout en mémoire).
- [x] Annoncer dans l'interface que la recherche, les filtres, les requêtes et les analyses ne voient pas
  encore la masse importée (portage prévu : moteur de requêtes, analyses, recherche). Note sur le canevas
  d'un dossier qui a une masse (nombres, lecture seule), 11 langues.
- [x] (b) Canevas en lecture seule sur la masse : zone visible suivie (`inBox`), densité au-delà d'un
  seuil ; critères mesurés. Cette étape valide ou invalide l'approche. **Approche validée** : couche
  `<canvas>` sous les nœuds (`MassLayer`), hors des stores et du Y.Doc ; zone visible élargie de moitié
  lue après 120 ms d'immobilité, réponses dépassées écartées ; chaque élément jusqu'à 4 000 dans la zone,
  leurs liens jusqu'à 800, leur **densité** au-delà par une nouvelle requête du moteur, `gridCount`
  (comptage par case sans relire les documents ; un `inBox` tronqué suit la courbe de Hilbert et ne
  représente pas la zone). 5 M d'appels, Chromium, en clair, profil sur disque : premier affichage
  **1,0 s** ; **aucun blocage** du thread principal de 50 ms ou plus (retard d'une minuterie de 20 ms,
  contrôlé par un blocage volontaire de 120 ms) sur l'ouverture et 24 vues du zoom 1 au zoom 0,02 ;
  requêtes 114 ms au plus (dans le Worker), dessin 8 ms au plus ; **tas JS 51 Mio, le même qu'à
  50 000 appels**. Incluse dans l'export PNG ; affichée quel que soit l'onglet actif (la masse n'a pas
  d'onglets) ; sous la vue d'ensemble aux petits zooms. Limites : pas de clic ni de survol sur la masse
  (étape c), liens seulement entre éléments tous deux visibles, libellés qui se chevauchent au zoom 1
  sur une disposition en grille (celle des données simulées). L'observateur de tâches longues ne voit
  rien dans le navigateur de test : mesure par minuterie à la place.
- [x] **Décision (2026-11-08) : disposition à la demande.** Des fadettes réelles n'ont pas de position (des
  numéros et des appels) ; le banc de (b) les range en grille, dans l'ordre du fichier : ses mesures valent
  pour l'affichage, pas pour la lisibilité. La masse sert de **source** : l'analyste cherche un numéro,
  ouvre ses correspondants, et ce qu'il retient est disposé au moment de l'ajout au graphe de travail. La
  vue d'ensemble de la masse se limite aux nombres et à la densité. Une disposition de toute la masse
  (à l'import, dans un Worker) n'est pas prévue.
- [x] (c) Promotion d'une ligne importée vers le graphe de travail. Onglet « Données importées » du panneau
  latéral, seulement dans un dossier qui a une masse : recherche par les premiers chiffres (index plein
  texte du libellé), correspondants avec nombre d'appels, premier et dernier (nouvelle requête du moteur,
  `contacts`, lue dans le CSR), puis ajout du numéro et des correspondants cochés au graphe de travail
  autour du centre de la vue : un lien par correspondant, libellé du nombre d'appels, daté du premier au
  dernier ; chaque copie garde l'id de son origine (propriété `importedId`) et n'est jamais doublée ; une
  seule annulation. e2e et tests unitaires. En chemin : **défaut d'intégrité du moteur corrigé** (ordre
  chronologique du CSR faux pour des arêtes écrites dans le désordre depuis eaa5f4d, commit `2d70903`).
  Toute paire de numéros importés du graphe qui se sont appelés est reliée (un relais apparaît en
  triangle, un numéro ajouté plus tard est relié à ceux déjà présents), **un lien par sens**, fléché de
  l'appelant vers l'appelé, avec le nombre et les dates de ce sens : le moteur connaît le sens des
  arêtes (DESIGN, décision 17 ; choix de l'utilisateur : « le sens est la base pour définir une
  relation »). La liste des correspondants dit les appels émis et reçus. Limites : la couche du
  canevas dessine toujours la masse à ses positions d'import (sans objet pour des fadettes sans position) ;
  recherche par le début des mots seulement (pas par chiffres du milieu).
- [x] Retour critique (2026-11-08), pris en compte :
  - leçon du défaut du CSR : seul le CSR n'était éprouvé que par sa copie des bancs (corrigé, test sur le
    code du moteur) ; les autres structures testées par leurs copies (index inversé, colonnes, parcours)
    ont leurs équivalents du moteur couverts par les tests du moteur ; aucun autre raccourci « déjà
    trié » dans `src/`. Le banc charge maintenant aussi la masse **dans le désordre** (mélangée par
    lots) : 5 M d'appels en 76 s, aucun refus ;
  - gros nœuds, mesurés dans ZN (5 M d'appels, Chromium, en clair) : correspondants du numéro de service
    (6 367) en 82 ms, du relais (9, les 8 membres du réseau retrouvés) en 2 ms ; ajout au graphe du
    service et de ses 200 premiers correspondants en 1,3 s (201 éléments, 202 liens), aucun blocage du
    thread principal de 50 ms ou plus (`e2e/mass-bench.spec.ts`, « mass hubs and promotion »).
- [ ] Limites relevées par le retour critique, à garder en vue :
  - **Worker à une requête à la fois** : une opération longue (compaction, vidage, `ensureIndex` sur une
    grosse collection, mais aussi un export ZIP de 47 s ou un rechiffrement de 95 s à 5 M) fait attendre
    les lectures : la page ne se bloque pas, mais le canevas et l'onglet des données importées ne se
    mettent plus à jour pendant ce temps. Piste (moteur, P2) : découper ces opérations en étapes qui
    laissent passer les lectures ;
  - chemin générique des parcours (plusieurs segments ou delta non vide) bien plus lent que le noyau
    dense (83 à 341 ms contre 1 à 2 ms) : la masse importée, chargée d'un bloc puis compactée, reste sur
    le noyau dense tant qu'on n'y écrit pas ;
  - mémoire résidente hors cache non plafonnée (offsets du CSR, Bloom, masques, delta : 1 à 3,3 Mo à 5 M
    d'arêtes) ; Firefox : 3 à 7,5 ms par fichier ouvert, à surveiller avec beaucoup de segments ;
  - toujours absents : plusieurs onglets, vecteurs et BM25, polygones, conditions composées, index
    automatiques, réplication ; `delete` n'efface pas les octets (seul le chiffrement les rend illisibles).
- [x] (d1) Période réglable dans l'onglet des données importées (filtre les éléments liés et l'histogramme),
  histogramme des liens sortants et entrants de l'élément ouvert (requête `histogram` du moteur). Les liens
  ajoutés au graphe comptent toujours tous les liens importés, quelle que soit la période. Textes et code
  en termes **génériques** (éléments, liens, sortants, entrants) : la masse n'est pas propre aux fadettes.
- [ ] (d2) Positions d'un élément importé sur la carte : **en attente** (décision ci-dessous).

**Décision (2026-11-08) : viser ZN pleinement natif sur NeuroneDB.** Le palier 2 s'arrête ici. Aujourd'hui
NeuroneDB range les données de chaque dossier, mais ZN charge tout le dossier en mémoire (Y.Doc, stores) et
ses vues lisent cette copie : d'où la masse importée à part et son onglet. La cible : canevas, recherche,
filtres et analyses lisent NeuroneDB par requête, sans séparation entre graphe de travail et masse.
L'onglet des données importées et la promotion restent en place en attendant, sans être développés plus.
Étape suivante : le moteur de requêtes ci-dessous.
- [ ] Envoi des seules différences aux abonnés, si la mesure le demande.
- [ ] Mesures avec chiffrement et sous Firefox.

## Moteur de requêtes (planificateur, P2 du moteur)

- [x] Requêtes composées génériques dans NeuroneDB : et, ou, non (`query`, `src/planner/query.ts`). Douze
  opérateurs sur des chemins de champs (eq, neq, in, intervalles, exists, contains, starts, ends,
  regex), pliage `case` ou `all` ; planificateur : égalités, `in` et intervalles sur un champ indexé par
  l'index (intersection, union), revérification sur le document quand l'index ne suffit pas, parcours
  sinon. Tests : base avec et sans index, requêtes aléatoires, mêmes ids que l'évaluation directe ;
  contrôle par mutation. En chemin : lectures en parallèle du planificateur corrigées (le cache n'en
  sert qu'une à la fois, y compris dans le moteur).
- [x] Conditions non indexables (`contains`, `ends`, `regex`) filtrées dans le Worker. `like` (flou) reste à ZN.
- [x] `reach` (à N liens de…) : parcours depuis plusieurs nœuds dans le moteur ; pas encore utilisé par la
  traduction (WITHIN reste à ZN).
- [ ] `near` : proximité sur les positions (reste à ZN).
- [x] Traduction des requêtes de ZN vers NeuroneDB (`src/services/query/ndb/` dans la copie) : projection
  des champs sous leurs formes déjà converties, avec les fonctions de l'évaluateur ; LIKE, NEAR,
  événements, in_group, from.*, to.* et WITHIN laissés à ZN (sur-ensemble revérifié).
- [x] Résultats comparés au moteur actuel : chaque requête du test de l'évaluateur (96 ; 58 traduites
  exactement), et 300 requêtes aléatoires à chaque passage (3 000 sans écart) ; exacte : mêmes ids,
  inexacte : sur-ensemble.
- [x] Projection écrite dans la base à chaque écriture (`_q` des éléments et des liens, recalculée à chaque
  modification, retirée de toute lecture, index sur quelques formes ; une base d'avant la reçoit à son
  ouverture) ; requêtes du panneau exécutées aussi par NeuroneDB en développement (ou `zn:query:dual`),
  écarts journalisés. e2e : dossier varié par les actions du store, 32 requêtes, aucun écart ; une
  projection faussée en donne 12.
- [x] **Avant de retirer le chargement complet** : faire entrer dans le moteur ce que ZN finissait en mémoire
  (38 requêtes sur 96 du test de l'évaluateur rendaient un sur-ensemble ; **aujourd'hui 0**) : `WITHIN`
  (ancres puis `reach`), `from.*` / `to.*` / `in_group` en deux temps (éléments qui répondent, puis liens ou
  descendants par leurs ids), champs d'événements (projetés), `LIKE` (opérateur `fuzzy` du moteur), `NEAR`
  (opérateur `near`), condition sur l'id du document. Reste à ZN : NOT = sur un champ d'événement (« un
  événement diffère »). e2e : 68 exécutions sur 68 exactes, aucun écart.
- [ ] **Requêtes directement sur les lignes** (choix de l'utilisateur, 2026-11-08), sans copie préparée : le
  moteur apprend des conditions sur des expressions (champ de repli, recherche dans une liste d'objets,
  conversions texte, nombre, instant, date civile, jour local, présence) et des index sur ces expressions
  (dont un index des propriétés par clé et valeur) ; les valeurs Date des propriétés sont rangées marquées
  (`{ $date }`) pour garder ce que ZN a en mémoire. Mesuré avant le choix : la copie préparée à part
  coûtait +21 % à l'import (5 000 éléments) ; les requêtes sans index relisaient toute la base en ~3 s à
  100 000 éléments et 150 000 liens. Défaut latent de la copie relevé : les valeurs Date des propriétés y
  étaient traitées comme du texte (comparaison numérique, minuit UTC).
  - [x] Conditions sur des expressions (`fallback`, `pick`, `cast`, `exists`) ; traduction de ZN sur les
    lignes (`translateRows`), comparée à l'évaluateur : 3 000 requêtes aléatoires sans écart.
  - [x] **Interprétation des dates laissée à ZN** (choix de l'utilisateur, 2026-11-08) : le moteur lit la
    date civile standard (un texte avec fuseau est l'instant exact) ; la règle de ZN « 00:00 UTC
    exactement = ce jour civil » n'y entre pas. Une valeur de propriété texte que ZN lit autrement porte
    la lecture de ZN (`asDate`), écrite par ZN, lue par la traduction. Limite : un tel texte dans le
    libellé, les notes ou les étiquettes est lu comme l'instant (autre voie possible : une option
    explicite du moteur).
  - [x] Index sur expression et **index par clé** (propriétés `[{ key, value }]` : `clé ‖ valeur`, bornes
    sur les nombres de la clé) ; base indexée et base sans index identiques sur des requêtes aléatoires, à
    travers vidages, compactions et réouverture ; l'index est bien lu (espion) ; pliage, repli, bornes et
    casse de la clé faussés exprès : le test échoue.
  - [x] Index déclarés par ZN sur ses lignes (éléments et liens : libellé, étiquettes, confiance, dates,
    création, propriétés par clé en texte, nombre, date et jour) ; lignes écrites au format marqué
    (`{ $date }`, `asDate`) ; exécution sur `elements` / `links` ; projection et collections de copie
    retirées. Base de l'ancien format convertie une fois à l'ouverture (repère `znMeta`), refusée si la
    place restante ne tient pas une copie de la base. e2e en double exécution : 68 sur 68 exactes,
    aucun écart.
  - Mesures (Chromium, cette machine, 2026-11-08) :
    - requêtes à 100 000 éléments et 150 000 liens : par un index, de 11 à 200 ms (avant, sur la copie :
      20 à 230 ms) ; sans index (`contains`, `ends`, `regex`, `NOT`, `LIKE`), de 0,8 à 1 s (avant :
      2,7 à 3,3 s) ; `NEAR` 0,36 s ; `WITHIN 1` 0,55 s, `WITHIN 2` 0,63 s ;
    - écriture des 250 000 lignes par le stockage : 15,5 s (11 s avec les index des éléments seuls) ;
    - banc de stockage à 5 000 éléments : import 2,56 s, accueil 439 ms, ouverture 636 ms (sans copie
      avant : 2,63 s, ~560 ms, ~690 ms ; avec la copie : 3,2 s, 640 ms, 740 ms) : la copie ne coûte
      plus rien, les index des lignes non mesurables à cette taille.
  - [x] Index plié sans les majuscules seulement (`fold: 'case'`, le pliage de ZN), `dropIndex` pour
    changer de pliage ; format 4 (étape 3 → 4 sans conversion), bases migrées par ZN à l'ouverture
    (copie, puis migration, copie supprimée). À 100 000 éléments : `tag = …` 116 → 20 ms, libellé 1 ms,
    `ville` 2 ms ; toutes les requêtes indexées au niveau de ZN en mémoire ou mieux. Non vérifié dans le
    navigateur : la migration d'une vraie base au format 3 (les profils de test partent de zéro).
  - [x] Barrière de lecture : une lecture de la base (requêtes, données importées) attend les écritures
    demandées avant elle ; les changements d'un collaborateur sont bien écrits dans la base.
  - [x] Index de morceaux de mots (`ensureNgramIndex`, trigrammes, format 5) sur le libellé des éléments
    et des liens : `CONTAINS` 1 083 → 9 ms, `ENDS` 843 → 10 ms à 100 000 éléments ; écriture des
    250 000 lignes 15,5 → 18,6 s ; banc de stockage à 5 000 éléments : import 2,71 s, accueil 552 ms,
    ouverture 667 ms.
  - [x] `MATCHES` par les littéraux que le motif impose : 946 → 137 ms ; `NOT` d'une réponse exacte par
    complément des ids : 879 → 192 ms (100 000 éléments ; ZN en mémoire : ~100 ms).
  - [x] (fait plus bas) `LIKE` non servi (1,35 s, ZN en mémoire 263 ms) : le seuil des trigrammes (distincts − 3 par
    faute) est nul sur les mots de moins de 7 caractères environ, la plupart des saisies. Piste : le
    vocabulaire (mots distincts, découpage identique à celui de `LIKE`) de chaque segment gardé en
    mémoire, chaque mot de la requête comparé aux mots du vocabulaire (début ou fautes admises), puis
    les documents de ces mots ; plus les valeurs qui contiennent la requête entière (trigrammes). À
    trancher : l'index plein texte actuel n'a que les valeurs texte (un libellé nombre, converti en
    texte par ZN, lui échapperait) et n'existe pas sur les liens ; sinon un index de mots sur une
    expression (format 6).
  - [x] **Bascule du panneau** (choix de l'utilisateur, 2026-11-08) : réponse du moteur si exacte ;
    `LIKE` et `NEAR`, sans base, erreur ou `zn:query:engine` = `off` : l'évaluateur de ZN en mémoire.
    Une exécution à la fois, la dernière demandée attend ; réponse dépassée non affichée. En
    développement, la comparaison avec ZN se fait après l'affichage (un test à la main en dev ne
    montre pas le gain : version construite). e2e : 33 réponses du moteur, 2 en mémoire, aucun écart.
  - [x] Le panneau ne demande au moteur que ce que ses index servent (`indexOnly`) : le reste (champ
    sans index, `NEAR`, `ENDS` d'un caractère…) est répondu par ZN en mémoire, au cas par cas.
  - [x] `LIKE` par le vocabulaire (index de mots, format 6) : 1 350 → 128 ms (ZN en mémoire : 271 ms).
  - [x] `NEAR` par l'index géographique (format 7), exact : 377 → 34 ms (ZN en mémoire ~110 ms).
  - [x] `WITHIN` : condition sur l'id exacte sans relire les documents : 161 → 57 ms à 1 saut, 258 →
    123 ms à 2 sauts.
  - **Place sur le disque** (banc des requêtes, ids de 36 caractères, 100 000 éléments et 150 000 liens,
    2026-11-08) : base du dossier 348 Mo ; lignes seules ~150 Mo ; index des lignes ~154 Mo, dont
    `dossierId` 20,8 (inutile dans une base par dossier), libellé 14,4, étiquettes 10,3, confiance 5,0,
    date en instant 4,7 et en jour 4,7, création 15,7, propriétés par clé en texte 14,6, en nombre 16,2,
    en date 16,2 et en jour 16,2, trigrammes du libellé 10,4, mots 4,1, points 0,2 ; le reste (index
    plein texte, extrémités des liens, groupes, autres tables) ~45 Mo. Chaque clé d'un index de champ
    porte l'id complet du document.
  - [x] Réduire la place, gains simples (choix de l'utilisateur) : sans index `dossierId` dans une base
    par dossier (les ids par `id exists`), égalité de date en `between` sur l'instant (sans les deux index
    « jour »), retirés à l'ouverture des bases existantes : 348 → 306 Mo.
  - [ ] À mesurer avant de proposer : compression des blocs avant chiffrement (format), ou positions à la
    place des ids dans les clés des index de champ.
  - [x] Lecture d'une plage d'index bornée à sa fin (dichotomie) : une plage étroite décodait jusqu'à
    100 000 clés par segment. Requêtes par un index, à 100 000 éléments : libellé 91 → 6 ms,
    `from.label` 107 → 6 ms, `ville` 18 → 5 ms, `naissance <` 90 → 13 ms, `in_group` 24 → 3 ms. Clés du
    delta gardées triées par index de champ entre deux écritures.
  - [x] `WITHIN` côté liens par `edgesAmong` (moteur : les arêtes entre un ensemble de nœuds, par le CSR
    et `docPos`, sans relire les documents) : 0,55 → 0,21 s à 1 saut, 0,63 → 0,29 s à 2 sauts (des `in`
    de 1 000 ids donnaient 0,63 et 2,1 s). Une propriété `country` de valeur Date garde le texte que ZN
    compare (`asText`).
  - **Le panneau répond encore par l'évaluateur de ZN en mémoire** : NeuroneDB tourne à côté pour
    comparer (développement, ou `zn:query:dual`). Les gains mesurés ne se voient qu'après la bascule.
- [ ] Ce socle sert **la recherche, les filtres et les analyses** aussi (demande de l'utilisateur), pas
  seulement le panneau des requêtes.
- [ ] Bascule : filtres, recherche et analyses servis par NeuroneDB (le panneau des requêtes l'est ; les filtres qui écrivent une requête passent par lui).
- [ ] **Mesures sur un gros dossier**, en particulier des requêtes sans index (`contains`, `regex`, `not`) :
  elles relisent toute la collection (non mesuré).

## Ne plus charger tout le dossier (choix de l'utilisateur, 2026-11-08)

Aujourd'hui, à l'ouverture, ZN rejoue tout le Y.Doc puis copie tous les éléments et liens dans le store
(`loadDossier`), et en fait d'autres copies complètes (index MiniSearch de la recherche, copie sérialisée
envoyée au worker des analyses, nœuds React Flow). Environ 50 fichiers et 90 endroits hors du store
lisent les tableaux entiers, environ 30 dans le store. Mesure de départ (banc de stockage, 50 000
éléments) : import 11,4 s, accueil 0,67 s, ouverture 3,7 s ; mémoire non mesurée.

Le Y.Doc reste la source de vérité et la collaboration (relais chiffré de bout en bout : un pair doit
avoir tout le document pour en servir un autre). Trois voies : (a) Y.Doc complet, store et vues pilotés
par des requêtes (retire les copies, pas le Y.Doc) ; (b) Y.Doc par morceaux (sous-documents : la plus
lourde, risque de perte en collaboration) ; (c) la masse dans ses propres collections hors Y.Doc,
comme les données importées, le Y.Doc gardant le travail collaboratif et les retouches. (a) d'abord, car
les vues pilotées par requête servent les trois.

- [ ] **0. Index manquants** sur les lignes : points du canevas (`position`), points lat/lng pour `inBox`
  sur la carte, intervalles des dates (`date`, `dateRange`), `parentGroupId` ; `subscribe` et `inWindow`
  dans le type de ZN. Mesurer leur coût d'écriture et leur place.
- [x] **1. Mesures de référence** (mémoire à l'ouverture, Y.Doc seul, index de recherche : ci-dessous) ;
  restent le temps par phase et la copie envoyée au worker.
- [ ] **2. Retirer les copies complètes hors du store** : recherche par le moteur, `flattenMultilineSources`
  et doublons de libellé par requête, comptes par `count`.
- [ ] **3. Canevas par la zone visible** (drapeau) : `inBox` + `edgesAmong` + `getMany`, vue d'ensemble par
  `gridCount` ; comparé aux tableaux complets sur des zones aléatoires (onglets, filtres, temps).
  Conception (2026-11-09) : aujourd'hui le canevas donne à React Flow **tous** les nœuds qui passent les
  filtres (React Flow ne monte que ceux dont le rectangle touche la vue) ; dépendent de tout le dossier :
  degrés (taille par nombre de liens, qui déplace aussi le coin du nœud), fantômes d'onglet, position des
  groupes parents (enfants en coordonnées relatives), extrémités lointaines des liens, classement
  temporel par les liens incidents, liste des dates du navigateur temporel, compteurs, mini-carte,
  `fitView`, guides d'alignement ; l'**ordre** des liens compte (faisceaux, plafond de 800, courbure des
  parallèles) et vient du Y.Map. Plan : (0) ordre canonique (createdAt, id) sur le chemin actuel ;
  (1) fonction pure `canvasDisplay(tranche, lignes, état, vue)` et collecte en mémoire, identiques à
  aujourd'hui ; (2) collecte par le moteur, en ids (inBox élargi, groupes et enfants, liens incidents,
  fantômes par `adjacent`), test différentiel sur vues aléatoires ; (3) branchement derrière
  `zn:view:engine`, repli sur la mémoire si `inBox` est tronqué ; déplacement de la vue comme MassLayer
  (après 120 ms d'arrêt, zone servie élargie, réponse dépassée jetée). Index à ajouter : `isGroup`,
  `visual.customWidth/Height`. Primitives qui manqueraient : degrés d'un ensemble d'ids, emprise d'un
  index de points.
  - [x] (0) Ordre canonique dans le store (voir Chronologie ci-dessous).
  - [x] (1) Fonctions pures `canvasMembership.ts` (fantômes, éléments affichés, liens dans la vue), le
    canevas s'en sert, inchangé.
  - [x] (2) `canvasGather.ts` : `gatherMemory` et `gatherEngine` rendent les mêmes ids (test différentiel
    sur 150 zones de 6 dossiers au hasard : groupes imbriqués, enfants, grands éléments, onglets avec
    exclusions, masqués ; cas difficiles comptés ; le test échoue si on retire la recherche des grands
    éléments). « Dans la zone » est défini sur les données stockées : boîte grandie trois fois (degré),
    enfants par leurs groupes, groupes au-dessus, autre extrémité des liens. Index ajoutés : `isGroup`,
    `visual.customWidth/Height`.
    Mesure (Node, moteur en mémoire chiffré, 100 000 éléments sur une grille, 150 000 liens au hasard,
    base de 152 Mio ; indicatif, pas le navigateur) : zone d'un écran (2000 × 1200, ~440 éléments)
    40 à 75 ms ; zone de 6000 × 3600 (~3200 éléments et leurs ~2400 liens) 340 à 700 ms, dont 0 à
    200 ms de déchiffrement selon le cache (64 ou 512 Mio), le reste en lecture des documents et calcul
    (~0,1 ms par élément à chaud). Les documents sont rangés par id dans les segments : une zone touche
    des blocs dispersés (un bloc de 64 Kio déchiffré pour un document d'environ 700 octets). Piste,
    non mesurée : ranger les corps par une clé de proximité. En pratique : collecte pour une vue
    rapprochée, vue d'ensemble (densité) au-delà de quelques milliers d'éléments, comme aujourd'hui.
  - [ ] (3) Branchement derrière `zn:view:engine`.
- [ ] **Chronologie par la période** : squelette compact de tous les items (rangs, total, bornes,
  densité, histogramme en heure locale) et lignes complètes pour les seuls items visibles, par
  `inWindow` (événements, `dateRange` des liens) avec une fenêtre élargie (précision des dates) et une
  fin ouverte, puis revérification ; propriétés de date par l'index par clé ; mode création par
  `createdAt`. Primitives qui manqueraient : fin ouverte, parcours des clés seules, min et max, comptes
  par tranche, rang.
  - Relevé : l'index de points du canevas (`position.x/y`) donne des coordonnées **relatives** pour les
    enfants d'un groupe (chaînées dans les groupes imbriqués). Tout `inBox` sur les éléments doit écarter
    les enfants et les retrouver par leurs groupes (index `isGroup` et `parentGroupId`).
  - **Décisions de l'utilisateur (2026-11-09)** : ordre canonique (date de création, id) pour les liens
    et les éléments ; la chronologie affiche aussi `link.date` (un instant) ; en onglet, elle garde les
    membres seuls (le code mort des fantômes de la chronologie sera retiré) ; relais : le tampon gardé
    pour tous les retardataires (curseur de reprise), puis le découpage de l'envoi initial.
  - [x] Moteur : intervalles sur expression (repli, conversions, un par objet d'une liste), format 8.
  - [x] ZN : ordre canonique (création, id) dans le store, tri au chargement et vérification en une
    passe à chaque synchronisation (copie, `utils/canonicalOrder.ts`).
  - [x] ZN : `link.date` dans la chronologie (un instant ; la période l'emporte quand les deux existent) ;
    en onglet, membres seuls (code des fantômes retiré de la chronologie, la carte les lit encore,
    toujours vides) ; extrémités et commentaires lus par table au lieu d'une passe par lien.
  - [x] ZN : index d'intervalles déclarés (`INTERVAL_INDEXES`) : événements (`each`), période des
    éléments et des liens à défaut leur date. Une période sans fin y est un instant : la chronologie
    la dessine jusqu'à maintenant, donc elle élargira sa fenêtre et revérifiera. Les dates de création
    passent par l'index de champ `createdAt`. Coût d'écriture et place : non mesurés.
  - À trancher (relevé) : ZN n'a pas une seule règle pour un lien qui a `date` **et** `dateRange` :
    index de champ `date` et export ANX prennent la date d'abord ; matrice, chronologie et index
    d'intervalles prennent la période d'abord ; le filtre temporel du canevas (`linkInterval`) fusionne
    les deux. Choix provisoire de la chronologie : la période.
  - Pour `inWindow` : élargir la fenêtre de la précision la plus grossière (l'année), car une fin
    « 2021 » couvre toute l'année dans la chronologie et pas dans l'index ; puis revérifier.
  - Relevé en passant : la chronologie ignore `link.date` (seul `dateRange` d'un lien y figure) ; ses
    fantômes d'onglet (`tabStore.ghostIds`) ne sont jamais remplis : en onglet, elle ne montre que les
    membres, quand le canevas montre aussi les fantômes.
- [ ] **4. Chronologie, carte, matrice** par `inWindow`, `inBox` / `gridCount`, `query` paginée ; un seul
  calcul partagé des éléments atténués.
- [ ] **5. Le store devient une fenêtre** (ce que les vues ouvertes demandent) ; les écritures, l'annulation,
  le rapprochement avec la base passent par les ids ; exports en flux.
- [ ] **6. La masse** dans ses propres collections (c), avec une API d'écriture hors Y.Doc et son
  annulation ; (b) seulement sur demande, après un essai.
- **Décisions de l'utilisateur (2026-11-08)** : les gros volumes vivent **en masse, à côté** (hors Y.Doc,
  comme les données importées ; le graphe de travail collaboratif reste plus petit) : voie (a) puis (c),
  pas (b). **Plugins : compatibilité et nouvelle API** (requêtes, lecture par ids, abonnements ; un plugin
  qui lit `elements` garde un chargement complet à la demande, avec un avertissement).
- **Abandonné (utilisateur, 2026-11-10 : DataLake collaboratif pas utile)** : le DataLake reste local au
  navigateur ; il se transmet par son export à part (a''). Pour mémoire :
  **la masse doit se synchroniser en collaboration** (utilisateur, 2026-11-08 : « sinon le collab va être
  compliqué »). Étude (2026-11-08) : les pièces jointes voyagent aujourd'hui *dans* le Y.Doc (morceaux de
  512 Ko, 50 Mo au plus par fichier) ; la masse ne le peut pas (chargée à chaque ouverture, et le relais
  ferme toute connexion au-delà de 100 Mo par message : défaut latent aussi pour des pièces jointes qui
  dépassent ~100 Mo au total). Proposition : la masse en **lots chiffrés hors du Y.Doc**, le Y.Doc ne
  portant que leur référence (`massLots` : taille, empreintes, clé du lot) et les retouches (`massEdits`) ;
  transport par une seconde salle du relais (morceaux, accusés, reprise) ; ou réimport du même fichier
  source, vérifié par une empreinte logique ; et, en dépannage, la masse d'un ZIP importée dans un dossier
  partagé. Réplication par segments du moteur : plus tard (P6). Une archive de 5 M d'appels ~235 Mo
  compressée (extrapolé). Décisions à prendre : le serveur garde-t-il des blobs chiffrés (pour un pair
  arrivé quand personne n'est en ligne) ; une clé par lot ou un rechiffrement à chaque partage ;
  instantanés ou lots ajoutés (mode « ajout » du chargement en masse dans le moteur) ; règle des ids et
  des lots qui se recouvrent ; les pairs gardent-ils les morceaux pour en servir d'autres ; taille
  maximale d'un lot et effacement réel à la suppression.
- **Mémoire mesurée** (Chromium, tas après ramasse-miettes, 2026-11-08) : 10 000 éléments et 15 000 liens
  ouverts : 240 Mo (accueil 23 Mo), dont le **Y.Doc seul 146 Mo** (5,8 Ko par élément ou lien : 25 objets
  Y.js `Item` par Y.Map, un par champ), l'index de recherche 17 Mo, le store et les vues ~55 Mo ; 50 000
  éléments : 1 058 Mo. La voie (a) seule retire au plus ~30 % : c'est la forme du Y.Doc qui pèse.
- **Étude du Y.Doc** (2026-11-08) : 24 clés par élément ou lien, ~198 octets par clé dans Chromium
  (`Item` 56, `ID` 20, `ContentAny` 16, liste de valeurs 92 dont 64 perdus, valeur ~14) ; un déplacement
  laisse 4 traces définitives (`positionX`, `positionY`, l'ancien `position`, `_meta`) ; les 31 Mo de
  chaînes externes sont les sources du serveur de dev Vite (absentes d'une version construite).
  - [x] **Liste des valeurs ramenée à sa taille** après le chargement (sans changer le format) : Y.Doc
    seul 148 → 102 Mo (−31 %), dossier ouvert 240 → 195 Mo, à 10 000 éléments.
  - [ ] Ne plus écrire `position` ni `_meta` à chaque déplacement (2 traces au lieu de 4).
  - Déjà vrai aujourd'hui : étiquettes, propriétés, événements et apparence sont chacun **un bloc** ;
    deux ajouts simultanés d'étiquettes au même élément, un seul reste (la dernière écriture gagne).
    Regrouper plus de champs étendrait cette perte ; à l'inverse, des étiquettes rangées pour fusionner
    (et des écritures ciblées : `addTags`, `setProperties`) la supprimeraient.
  - [ ] Changer de forme (décision de l'utilisateur) : champs souvent modifiés à part et le reste en un
    bloc (−64 % estimé, ~−76 % en chaîne), ou une valeur par élément (−75 à −90 %) ; l'édition simultanée
    de deux champs d'un bloc devient « la dernière gagne » ; migration par dossier (`yFormat` dans le
    metaMap, lecteur d'abord, puis écrivain ; un pair ancien sur un dossier converti perdrait des
    éléments sans bruit : il faut l'exclure ou changer de salle à la conversion).
- **Limite de la collaboration** (signalée par l'utilisateur, vérifiée) : le relais refuse tout message de
  plus de 100 Mo (`MAX_MESSAGE_SIZE_MB`, `relay/index.js`) et ferme la connexion ; un pair qui rejoint
  reçoit tout l'état du Y.Doc en un message. **Y.Doc encodé** (banc, 2026-11-08) : 10 000 éléments et
  15 000 liens 22,6 Mo, 50 000 et 75 000 **113,9 Mo** : au-delà de ~44 000 éléments de ce jeu, un nouveau
  collaborateur ne peut plus rejoindre le dossier. Alléger le Y.Doc sert donc aussi la collaboration ;
  autre levier : découper l'envoi initial en plusieurs messages.
- **Étude de l'envoi initial** (2026-11-09, vérifiée sur le vrai relais par des scripts) :
  - aujourd'hui, au-delà de 100 Mo, c'est **le pair qui répond** que le relais ferme (1009, pas un code
    définitif : il se reconnecte et se refait fermer), et **le nouveau venu ouvre un dossier vide** au
    bout de 5 s (`waitForSync`), sans erreur ; chaque pair présent envoie l'état complet deux fois
    (arrivée, puis `requestMissingUpdates`) ; `unshare()` envoie tout d'un bloc (et le tampon
    asynchrone refuse en silence au-delà de 50 Mo) ;
  - le découpage marche : un état de 102,6 Mo en 57 mises à jour Y.js d'au plus 2 Mio, document
    reconstitué identique à l'octet, accepté par un pair d'une version antérieure ; mais il faut des
    accusés de réception (le relais jette tout message quand plus de 4 Mo attendent vers un pair) : un
    `SyncStep1` standard sert d'accusé avec toutes les versions ; et l'ordre de réception compte (dans
    l'ordre 9 s, à l'envers 274 s) : déchiffrement entrant à sérialiser ;
  - limite : tant qu'un pair déjà présent est d'une version antérieure, il répond en un bloc ;
  - décisions : relever `MAX_MESSAGE_SIZE_MB` en attendant (mémoire du relais et des navigateurs), taille
    du tampon asynchrone, taille des morceaux et fenêtre, un seul répondeur élu ou tous, épingler la
    version de `yjs` (le découpeur lit ses structures internes).
- **Masse par le relais asynchrone : à reprendre.** Le tampon tient 50 Mo par salle, 48 h, et il est vidé
  au premier arrivant ; une masse de 5 M d'appels fait ~235 Mo compressée. Décision attendue : agrandir
  ce tampon et le garder pour tous les retardataires, ou stocker les lots chiffrés à part sur le
  serveur.
- **Décisions de l'utilisateur (2026-11-09)** : la forme du Y.Doc est **gardée** (pas de regroupement) ;
  on **n'écrit plus** les anciens champs `position` et `_meta` à chaque déplacement ; la masse passe par
  le **mode asynchrone du relais** (il garde des messages chiffrés pour un pair absent) ; un ancien plugin
  charge le dossier **au premier accès** à `elements` / `links`. Canevas et chronologie pilotés par
  requête : à faire.
  - Limite à garder en tête pour la masse : le tampon asynchrone du relais tient 50 Mo par salle et
    48 h, et il est vidé au premier arrivant (il ne sert pas plusieurs retardataires) ; une masse plus
    grosse, ou plusieurs collaborateurs absents, demandera de l'adapter.
- Décisions encore attendues : les vocabulaires (valeurs
  distinctes : collection de compteurs ou primitive du moteur) ; les analyses globales à 5 M (bornées, ou
  dans un worker qui lit la base).

## Plugins : compatibilité et nouvelle API (étude du 2026-11-08)

- `api.storage` existe déjà (get, getMany, all, ids, count, neighbors, path, search), absent du contrat
  publié et du bac à sable : la nouvelle API l'étend (lecture par ids, requêtes en ZNQuery ou filtre
  structuré défini par ZN, comptes, valeurs distinctes, abonnements `watch` / `onChange` qui couvrent
  les collaborateurs, lecture en masse explicite `scan` / `snapshot`, écritures ciblées `addTags`,
  `setProperties`, `appendEvents`), avec `features.dossierData` / `partialStore` et une version d'API
  (`znApiVersion`).
- Compatibilité : les plugins v1 lisent `useDossierStore` par trois chemins (`getState`, sélecteur,
  `subscribe`) ; en mode workspace, ils importent le store de ZN directement. Le premier accès à
  `elements` / `links` d'un plugin v1 charge tout le dossier dans une tranche à part, avec un
  avertissement.
- Prérequis dans ZN : `updateElement` et les autres actions lisent l'élément dans le store (tags
  anciens), `filterOutcome().total` et `query.evaluate` comptent le store.
- Migration, du plus simple au plus lourd : VaultNeurone (1 point), GoNeurone (4), SpotNeurone (9, dont
  des recherches de doublons sur des propriétés libres), ForeNeurone (17), OneNeurone (contextes et index
  sur tout le dossier) ; MarkNeurone aussi (3 composants).
- Défauts relevés dans les plugins (monorepo de production, non corrigés ici) : ForeNeurone lit `l.from`
  / `l.to` au lieu de `fromId` / `toId` (liens `member_of` jamais trouvés) ; VaultNeurone émet
  `vault:backup-requested` (préfixe refusé, arguments inversés, aucun écouteur : « sauvegarder
  maintenant » et Ctrl+Maj+S ne font rien) ; OneNeurone écrit le texte des pièces par `setState` et
  `db.assets`, hors des actions de ZN.
- Décisions à prendre : quand charger tout pour un plugin v1 (à l'ouverture ou au premier accès) ;
  index des propriétés libres demandés par un plugin (SIRET, pseudo, téléphone) ; masse importée dans
  l'API ; forme des requêtes ; durée de la compatibilité ; écritures ciblées ; `storage` pour les
  plugins de la communauté.

## Suggestions et doublons

Calculés aujourd'hui en mémoire sur tout le dossier (fonctions pures de ZN) ; à servir par NeuroneDB,
chacun comparé à son résultat actuel avant de basculer (demande de l'utilisateur, 2026-11-08). Principe :
le moteur rend des candidats ou des regroupements exacts sur des clés que ZN lui donne ; ZN garde la
décision (normalisations, score, seuils, foules, rejets). Trois niveaux : N0 sans changement de format,
N1 champs dérivés écrits par ZN dans ses lignes (format des lignes 3, comme `asDate`), N2 format du
moteur.

- [x] **Préalable** (accepté par l'utilisateur, 2026-11-08 ; fait) : trier les entrées par id dans `findMergeCandidates`,
  `analyzeLinkSuggestions` et les deux `buildGraph`. Aujourd'hui l'ordre du Y.Map change le résultat lui-
  même (fenêtre de voisins des doublons, forme affichée d'une valeur, départage des égalités, cycles) ;
  trié, il devient reproductible et le moteur le suit par l'ordre des ids. Test : f(mélange(x)) = f(x).
- [ ] **Rencontres** (`meeting`), N0 : le moteur donne les seuls éléments qui ont une présence possible
  (point et date, événements situés et datés), `findMeetings` inchangée sur ce sous-ensemble.
- [ ] **Dans une zone** (`inZone`) et **proches** (`nearby`), N0 : points par l'index géographique ;
  primitives `inBox` avec curseur et `pairsWithin` (paires à moins de r, avec leurs coordonnées) ; ZN
  refait sa règle de cases, sa distance (en mètres, `asin`) et ses foules sur ces candidats.
- [ ] **Analyses** (`insightsService`), N0 : la topologie sans relire les lignes (`edgesAmong` avec les
  extrémités, liens parallèles distincts), graphology construit dans l'ordre des ids ; puis `degrees`.
- [ ] **Sources partagées**, N0 pour les pièces jointes (`groups` : valeurs d'un index partagées par 2
  documents ou plus), N1 pour les liens écrits dans `source`.
- [ ] **Valeurs partagées** (`sharedValue`) et **doublons**, N1 : les clés de ZN (`normalizeValue`,
  `foldKey`, identifiants IBAN et téléphones normalisés, Phonex) ne s'expriment pas dans le moteur ; ZN
  les écrit dans la ligne, le moteur les regroupe (`groups`, `windowPairs`).
- [ ] **Rencontres servies par le moteur**, N2 : index espace-temps à plusieurs entrées par document et
  `coPresence`, la case et la tranche données par l'appelant.
- Défaut existant relevé : la grille de `nearby` prend 111 320 m par degré (un degré fait 111 195 m avec
  le rayon de 6 371 km) ; de rares paires à moins du rayon sont manquées. À corriger à part.
- Chaque dossier a sa base (pool) : pas de fuite d'un dossier à l'autre. Les primitives de regroupement
  prennent quand même une restriction `among` (ensemble d'ids) : les éléments affichés, liables (ni
  groupes, ni annotations), ou un `between` choisi.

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

- [ ] **Mentions de licence de NeuroneDB dans ZN** (session sur ZN) : NeuroneDB passe sous Apache 2.0
  (2026-11-11). ZN (MIT) embarque son code à la construction : chaque version distribuée doit joindre
  le texte de la licence (`LICENSE`) et le contenu du fichier `NOTICE` de NeuroneDB (copyright et
  bibliothèques MIT embarquées : fflate, fzstd, hyparquet), par exemple dans une page ou un fichier de
  mentions tierces. Compatibles : rien ne bloque.
- [ ] Reporter l'étape « éléments et liens derrière une interface » dans le ZN de production (décision
  de l'utilisateur).
- [ ] Corrections faites dans la copie, à reporter en production (session sur ZN) : plafond « Max » de
  l'import annoncé (`c7b02dd`) ; « +33… » lu comme un nombre, le + perdu (`c8aad8e`, `numericText.ts`) ;
  ouverture d'un gros CSV (`61df2e3`, `csv.ts`) ; petits nombres pris pour des références (`5a9fe97`,
  `jsonMapping.ts`).
- [x] **Copie fusionnée sur ZN 2.95.0** (2026-11-16, branche `feat/neuronedb-2.95`, fusion `7d601f05`,
  pas de rebase). Version `2.95.0-ndb`. Relais : celui de la production (repli HTTP, lecture seule,
  tampon asynchrone par client). Le journal de reprise de la copie (`relay/roomlog.js`, ses tests)
  est retiré (`fca512cc`) et reste sur `feat/neuronedb`. Côté client, le curseur de reprise est coupé
  (`RELAY_LOG_CURSOR`, `08b07242`) : actif face au relais de la production, il faisait compter au
  compagnon un poste parti (e2e `mobile-companion`). La réponse découpée au SyncStep1 est gardée.
  Le report du journal sur `relay/room.js` reste à décider.
- [ ] **`api.datalake` (contrat 1), à ajouter au ZN de production avec le reste** (copie, branche
  `feat/plugin-datalake` au-dessus de la fusion 2.95, 2026-11-16). Commits à reprendre, dans l'ordre :
  `6091c16e` (socle extrait de `writeMass`), `c901b708` (`writeRows`, `deleteByScope`,
  `pruneOrphans`), `d60b1095` (lectures), `be86bec2` (façade), `ed5438a2` (branchement, permissions
  `datalake:read` / `datalake:write`), `ad06741b` (`plugin-api.d.ts`), `5bcc0ed1` (guide des
  plugins), `69445175` et `818ff636` (e2e, test du bac à sable), `64e8e661` (indispensable : sans lui,
  un plugin trusted ou d'un manifeste v1 ne reçoit pas `api.datalake`), `a5154d94` (`replaceScope`
  sans scope ne retire rien), `7d011816` (tests), `f5edf0f0` (grille remplie en carré : sans lui, les
  éléments placés forment une longue ligne quand des lignes restent hors canevas ; une ligne réécrite
  garde sa place, donc un DataLake écrit avant reste en ligne). Reporter donc jusqu'à `f5edf0f0`
  inclus. Générique : lignes, liens, scope,
  lignes partagées ; rien de ForeNeurone dans ZN. Mesuré : 100 000 lignes écrites en 1,6 s (une
  mesure, chargement en masse dans un DataLake vide, serveur de dev). Non mesuré : index texte des
  liens sur des millions de lignes, `putMany` sur un DataLake rempli, `pruneOrphans` sur 10 000
  identités.
- [ ] **Carte de l'onglet DataLake, à ajouter au ZN de production avec le reste** (copie, 2026-11-17,
  décisions de l'utilisateur) : `14783153` (l'outil Zone s'appelle « Sélection » sur les positions du
  DataLake : il y sélectionne des lignes, sans créer d'élément ; 11 langues), `f3137901` (« Densité »
  montre la heatmap des positions du DataLake, comptées par case, tag filtré respecté, au lieu de la
  heatmap des seuls éléments portés au graphe, souvent vide), `50435922` (ses couleurs sont relatives
  à la vue, la légende le dit avec le nombre de positions de la case la plus dense : une couleur ne
  prouve pas une fréquence). Réglage de la heatmap fait à l'œil sur des données synthétiques, à
  valider sur un vrai trajet. Tête de `feat/neuronedb` : `50435922`.
- [ ] **Liens du DataLake lisibles et trouvables (contrat `api.datalake` 2), à ajouter au ZN de production avec
  le reste** (copie, branche `feat/datalake-liens` partie de `feat/neuronedb` à `224a5631`, 2026-11-19, brief
  `foreneurone/claudedocs/brief-zn-datalake-liens.md`, non fusionnée). Commits à reprendre, dans l'ordre :
  `2b283603` (`label` d'une ligne de lien : écrit, relu, montré à la place du type, dans l'index texte des
  liens ; `features.datalake: 2`), `bb7b3c5d` (propriétés d'un lien repliées dans « Voir les liens »),
  `9c5945bd` (recherche du panneau aussi sur les liens, groupes « Éléments » / « Liens », clic : l'extrémité
  ouverte sur ce lien, présent quel que soit le nombre de liens de la paire), `1353a606` (slot
  `datalake:rowActions` : actions de plugin sur une ligne, permission `datalake:read` ; le `scope` revient
  avec les lignes lues), `2939f756` (« Ajouter au graphe » : un lien du graphe par paire, sens et type,
  « label ou type (N) », période, notes d'une ligne par ligne du DataLake, 200 au plus ; origine = id de
  groupe, un second ajout met le lien à jour ; décisions de l'utilisateur : pas d'`events` sur les liens,
  détail gardé au DataLake et résumé daté dans les notes), `7522cb89` (banc), `ef1fcd60` (indispensable avec
  `2939f756` : un ajout ne réécrit un lien agrégé que si son nombre de lignes change, propriété
  `DataLake N`, et garde le libellé, les notes et les propriétés que l'analyste a changés), `4399ab32` (doc :
  le contrat 2 change `promote`, qui regroupe les liens, et rend le `scope` des lignes relues, pour tout
  plugin ; ForeNeurone n'appelle pas `promote` et ne lit l'origine que sur des éléments, vérifié sur son
  `main` le 2026-11-19). Rien de
  ForeNeurone dans ZN. Un plugin teste `features.datalake >= 2` avant d'enregistrer `datalake:rowActions` :
  un ZN plus ancien lève une `TypeError` sur un slot inconnu.
  Mesuré (une mesure, Chromium, serveur de dev, profil sur disque, `e2e/datalake-link-text-bench`) : écriture
  de 1 M de liens avec index texte 102 s ; **reconstruction de l'index des liens pour de nouveaux chemins
  (body → body, texte, titre, réf) sur 1 M de liens : 34,1 s**, payée à l'écriture suivante, phase `index` ;
  recherche du panneau sur les liens, 30 résultats : 47 à 1 554 ms à froid, 2 à 31 ms ensuite. Non mesuré :
  coût d'un lien agrégé à 200 lignes de notes dans le dossier partagé ; `readLinkGroups` sur une paire de
  centaines de milliers de liens (il lit tous les liens entre les éléments copiés, comme avant). Reste du
  brief : E (disposition « links » par connexions) remis à une branche suivante, décision de l'utilisateur ;
  la matrice ne montre pas de liens, rien à y changer. `import-mass-referential` échoue aussi sur
  `feat/neuronedb` (survol de la carte), sans lien avec ce travail.
- [ ] **Disposition « Liens » du canevas DataLake (point E du brief liens), à ajouter au ZN de production avec le
  reste** (copie, branche `feat/datalake-layout-links` partie de `feat/neuronedb` à `4399ab32`, 2026-11-19).
  Commits à reprendre, dans l'ordre : `4d8de9f3` (positions du canevas DataLake lues par plan, grille ou liens,
  sans changement), `662ac0d6` (algorithme et calcul : centres par couverture gloutonne des plus reliés,
  voisins en anneaux, éléments partagés entre leurs centres, centres qui partagent posés côte à côte avec un
  couloir, passe anti-recouvrement, sans-lien en bloc dessous ; `linksPos` et index `linksLayout`, état
  none / stale / ready d'après les comptes ; `writeRows` garde `linksPos`), `12b96bd8` (interface : calcul au
  choix de l'analyste, progression et Annuler, « Recalculer » quand le DataLake a changé, jamais
  d'elle-même ; 11 langues ; e2e `datalake-links-layout`), `f342386a` (banc), `ab0c1a4c` (indispensable :
  places dans leur propre collection `importedLayout` `{ id, x, y, kind }`, effacée puis chargée en masse à
  chaque calcul ; les éléments ne sont plus réécrits ; libellés lus à jour dans les éléments, place d'un
  élément supprimé non dessinée ; vider le DataLake la supprime ; branche `perf/datalake-layout-write`).
  Générique : ne lit que les liens. Seuls les éléments placés sur la grille (avec `position`) sont disposés.
  Mesuré (une mesure, Chromium, serveur de dev, profil sur disque, `e2e/datalake-links-layout-bench`) :
  100 000 éléments et 300 000 liens, **2,2 s en tout** (lecture 0,5 s, voisins 0,3 s, calcul 0,5 s,
  chargement des places 0,5 s, index 0,4 s ; avant `ab0c1a4c` : 22,8 s, dont 20,7 s à réécrire les
  éléments) ; une seule tâche longue, 505 ms (le calcul) ; 2 397 centres. Sonde : réécrire 100 000 éléments
  coûte 10,6 s par lots de 10 000, 13,3 s par lots de 2 000 (réindexation complète de chaque document).
  Non mesuré : au-delà de 100 000 éléments, un centre de plusieurs dizaines de milliers de voisins. Le
  recalcul n'efface plus rien (`6d791967`,
  branche `fix/datalake-layout-no-gap`, indispensable avec `ab0c1a4c`) : il écrit par-dessus les places
  d'avant, seulement celles qui bougent, puis retire celles des éléments disparus ; la vue lit toujours une
  disposition entière. Recalcul sans changement : 1,1 s (une mesure). Non mesuré : un recalcul où toutes
  les places bougent (borne haute : `putMany` de 100 000 places dans la collection indexée, 3,6 s mesurées
  avant de n'écrire que les places qui bougent).
  Une disposition après suppression d'autant d'éléments qu'il en a été ajouté ne se dit pas périmée
  (comptes seulement).
- [ ] Échec intermittent de `canvas-link-multiplicity` (aussi sous Dexie, sans lien avec le stockage) :
  à signaler côté ZN.

### Relevés de l'utilisateur en usage (2026-11-09, `npm run dev` sur la copie)

- [x] **Place non rendue après suppression** (2000 éléments importés puis supprimés : la base garde sa
  taille). Moteur : le journal gardait les trames d'ajout et de suppression, et `flush()` ne le tournait
  pas quand il ne restait aucune ligne ; un segment supprimé n'était réécrit qu'à une compaction. Corrigé :
  journal vidé dès que ses lignes mortes dépassent les vivantes (et 512), segment réécrit dès que la
  moitié de ses lignes (et 512) sont supprimées, place rendue aussi à l'ouverture d'une base d'avant.
- [x] **Suppression incomplète, OPFS restant après avoir supprimé tous les dossiers** : une lecture
  arrivée après la suppression recréait une base vide (marqueur effacé : « première utilisation »).
  Corrigé dans la copie : pas de première base sans fiche de dossier, fiche supprimée en premier,
  bases orphelines effacées au démarrage. Appelant tardif exact : non identifié.
- [x] **823 983 éléments importés, 2000 dans le graphe** : plafond « Max » du formulaire d'import
  (2000 par défaut, depuis ZN 2.42.4, aussi en production), le reste est abandonné, et un message disait
  « les N seront tous importés ». Corrigé dans la copie : message juste, nombre écarté annoncé avant et
  après. Importer tout dans le Y.Doc ne tiendrait pas (≈ 5,8 Ko par élément, plusieurs Go) : la voie est
  la masse hors Y.Doc (étape 6), avec un import qui y écrit directement.
- [x] **Import en masse depuis le formulaire d'import** (copie, `services/massImport.ts`, 2026-11-09) :
  au-delà de 20 000 enregistrements, choix « Sur le canevas / En masse » (canevas par défaut) ; au-delà de
  100 000, la masse seulement (placement de ce volume sur le canevas : non mesuré ; l'onglet a saturé à
  823 982). Conversion et écriture par lots de 10 000 dans `importedElements` / `importedLinks`, sans
  Element ZN ni Y.Doc ; `bulkLoad` si la collection est vide, sinon `putMany` ; nouveau bloc sur une
  grille sous la masse existante ; ce que la masse ne porte pas (pivots, pièces jointes, zones, sous-
  tableaux, événements…) est dit et désactivé. Tests Node (16) et e2e de la copie verts (29) ; navigateur
  sur 800 000 lignes réelles : non mesuré. Limites : pas de synchronisation en collaboration, pas
  d'annulation, un import interrompu peut laisser une partie écrite (le message le dit).
  - À trancher : ids des tables à champ id `<chemin de table>#<id>` (renommer le fichier change le
    préfixe) ; extrémités par valeur partagées entre tables et imports (le canevas les sépare par table) ;
    liens d'une table de liens en UUID (un réimport les double) ; seuils comptés en enregistrements ;
    dates des propriétés en texte ISO ; tag gardé en `kind` sans famille de tags ; boucle gardée (le
    canevas en fait un événement).
  - Corrigé après relecture (2026-11-09) : le choix « En masse » dépendait du nombre après le plafond
    « Max » (2000 par défaut : jamais proposé pour un gros fichier sans mettre Max à 0) ; il dépend
    maintenant de la taille du fichier, et le plafond ne s'applique pas en masse. Depuis l'accueil, le
    dossier créé pour l'import était **supprimé** après un import en masse (graphe de travail vide, pris
    pour un abandon) : gardé désormais. e2e `import-mass.spec.ts` : 30 000 enregistrements depuis
    l'accueil, Max par défaut, tous écrits, dossier gardé.
- [ ] **Premier import en masse réel : la base ANFR des sites radioélectriques** (823 982 lignes, CSV
  de 194 Mo, 2026-11-09). Écrit en entier, onglet tenu. « Pas très intuitif » :
  - [x] Panneau vide : sans lien importé, la collection des liens n'existe pas, et correspondants,
    histogramme et ajout au graphe la demandaient (erreur `INVALID` avalée). Corrigé dans la copie
    (`c8aad8e`) : l'élément ouvert montre ses propriétés, sans lien ni période ni correspondants, ajout
    de l'élément seul, erreur de lecture affichée.
  - [x] « +33612345678 » détecté comme nombre (le + perdu, sur le canevas comme en masse ; aussi en
    production) : un + suivi de six chiffres ou plus, sans décimale, reste du texte (`c8aad8e`).
  - [x] **Référentiels** (choix de l'utilisateur, 2026-11-09 : sites sur la carte, recherche dans
    d'autres champs ; copie `feffd7e`) : coordonnées (lat et lng, ou « lat , lng ») → position `geo` de
    l'élément importé, index de points `geo` ; la carte lit la masse par zone (points un par un jusqu'à
    4000, densité au-delà), un point cliqué s'ouvre dans le panneau. Recherche : libellé et champs qui
    distinguent les enregistrements (échantillon de 5000 réparti sur la table : au moins 50 valeurs et
    une sur 50 différente ; écartés : dates, coordonnées, listes de nombres, décimaux) ; un identifiant
    numérique gardé en texte ; l'index est élargi (et reconstruit sur la masse déjà là) quand un import
    apporte de nouveaux champs (moteur : `dropIndex(c, nom, { kind: 'text' })`, `25568d4`). Formulaire :
    champs cherchables, coordonnées, libellé qui se répète. Ajout au graphe : propriétés et position
    recopiées. Mesuré sur 200 000 lignes réelles (Node, chiffré) : base 146 Mo avec le libellé seul,
    196 Mo avec les champs retenus, 225 Mo avec tous les champs texte (CSV : 44 Mo) ; recherche ≈ 5 ms.
    Laissé pour l'onglet « DataLake » : placement des sites sur le canevas (toujours en grille).
    **Essai réel dans Chromium** (fichier ANFR entier, profil persistant, depuis l'accueil, 2026-11-09,
    après `5a9fe97`) : formulaire en 5,4 s (tas 1,7 Go) ; import en masse en 80 s ; 823 982 éléments,
    tous sur la carte, aucun lien ; carte dessinée en 1,7 s (densité) ; recherche d'un numéro de support
    en 0,6 s ; stockage du navigateur 1 059 Mo (contre 523 Mo avec le libellé seul). Avant la correction
    des références : 150 s et 1 326 Mo. Dans un profil éphémère (Playwright par défaut), le quota est
    atteint, et l'erreur remontait brute (`QuotaExceededError`, en `INTERNAL`) : la création d'un fichier OPFS
    ne la traduisait pas. Corrigé dans le moteur (`QUOTA`, test sous Node avec un faux dossier OPFS).
  - [x] Ouverture d'un gros CSV (copie `61df2e3`, diagnostic mesuré sous Node) : le fichier entier était
    analysé 3 fois depuis l'accueil (2 depuis un dossier), environ 4 à 5 s chacune, sans rendre la main.
    `isNativeCSV` et le séparateur lisent l'entête seule (3,9 s → 0,4 ms) ; une seule table : plus de
    lecture des identifiants de chaque ligne ; ids relus seulement quand le champ id change. Navigateur
    (Chromium, accueil, fichier ANFR) : formulaire en 5,1 s, tas de 1,7 Go. Restent (proposés, non faits) :
    analyse CSV plus rapide (prototype 5,4 → 2,6 s), formulaire ouvert sur un échantillon et analyse
    complète par lots avec progression ou dans un Worker, lignes en tableaux plutôt qu'en objets.
  - [x] Au-delà de 100 000 lignes, « En masse » coché par défaut (le canevas reste au choix, plafonné ;
    copie `5a9fe97`).
  - [x] **Références absurdes** (copie `5a9fe97`, aussi en production) : avec des ids numéros de ligne,
    toute colonne de petits entiers était prise pour une référence à la table (hauteur du support,
    nature, département : 823 982 liens « émetteur → émetteur n° 20 » sur la base ANFR). Avec de tels ids,
    il faut un nom qui dit le lien (parent, ref, responsable…).
  - [ ] Libellé proposé par défaut : le premier champ texte (ici l'opérateur, 12 valeurs pour 2000
    lignes) ; le formulaire avertit maintenant. Choisir un champ qui distingue les lignes : non fait.
  - [x] **Onglet « DataLake »** (proposition de l'utilisateur, 2026-11-09 ; copie `77d63aa`, `3080e94`,
    `13ea404`, `4d47021`, `2e3acea`). Choix de l'utilisateur : onglet créé tout seul, la masse et les
    éléments portés au graphe en évidence, vues Canevas, Carte, Timeline et Matrice.
    - Mode local à la session (`tabStore.dataLake`), jamais un onglet du Y.Doc (la masse n'est pas
      partagée) ; icône de base de données ; tout onglet ou « Tout » le referme ; ouvert après un import
      en masse. Hors DataLake, plus de masse sur le canevas ni sur la carte.
    - Canevas : la masse, les éléments portés au graphe en accent à leur place dans la masse ; un point
      cliqué s'ouvre dans le panneau ; rien ne se crée par double-clic. Carte : la masse et les éléments
      portés. Canevas en disposition géographique, à l'essai (accord de l'utilisateur, « à voir si c'est
      utile visuellement » ; copie `2738e31`) : sélecteur Grille / Géographique, Mercator à 10 000 unités
      par degré, lu par l'index géographique, rien d'écrit. Corrigé en route : vue rapprochée d'une masse
      sans liens (lecture des liens refusée, rien d'affiché).
    - Timeline : date des éléments au premier champ date qui varie (`t`), date des liens copiée dans `t`,
      index de points sur (t, t) : histogramme par grille d'une ligne (500 000 liens : 14 à 36 ms, +9,7 Mo
      d'index), éléments d'une période par boîte ; barres et plage glissée pour resserrer, liste d'au plus
      2000, éléments portés marqués. Une masse importée avant n'a pas de dates : réimporter.
    - Matrice (agent) : `scan` ou recherche, pages de 200, 2000 lignes gardées au plus, colonnes stables,
      lignes portées marquées, ajout au graphe (500 au plus, en grille au centre de la vue, sans liens),
      annulable. Ni tri ni filtre par colonne (il faudrait un index par colonne).
    - Facettes : champs à peu de valeurs (64 au plus, texte) gardés dans `importedMeta/facets` ; un mot qui
      en est une valeur filtre les résultats des autres mots (« rennes orange »), panneau et Matrice ; un
      mot de chiffres reste un mot du texte. Si tous les mots sont des facettes : recherche en texte.
      Corrigé (`5357bb0`) : un mot de facette porté par le libellé ou un champ cherchable garde son sens
      de texte (« orange 84100 » : la commune, tous opérateurs) ; le panneau dit les filtres appliqués ;
      les petits mots courants (« en », « de »…) ne filtrent jamais.
    - Correction en route : une demande d'ouverture dans le panneau attend qu'il la prenne (le clic sur la
      carte ou la Timeline n'ouvrait rien quand le panneau n'était pas sur cet onglet).
  - [ ] **Taille : base de 523 Mo pour un CSV de 194 Mo** (2,7 fois). Mesuré sur 200 000 lignes de
    fadette simulées : 3,1 fois le CSV ; le JSON des documents fait 2,5 fois le CSV (noms de colonnes
    répétés à chaque ligne, id, libellé, position), les index ajoutent environ 23 %. Les corps compressés
    (deflate) par blocs de 64 Kio passent de 76 à 11,7 Mo. Piste moteur : compresser chaque bloc avant de
    le chiffrer (format 9, décision de conception). À faire d'abord, si accord : un banc sur la couche
    des blocs (chiffré seul contre compressé puis chiffré, lectures au hasard à froid ; référence
    `getMany` de 2000 documents au hasard : 11 ms). Autre voie : encoder les noms de propriétés
    (dictionnaire, colonnes).
    **Banc fait** (`bench/compress.ts`, résultats `bench/results/2026-11-09-compress-*.json`, 500 000
    documents, Node 24 et Chromium 156, machine partagée : absolus Node bruités) : deflate-raw
    (CompressionStream) par bloc de 64 Kio avant AES-GCM. Base / CSV : référentiel ANFR à ids UUID (forme
    réelle de massImport) 3,37 → 0,92 ; à ids séquentiels 2,95 → 0,32 ; fadettes en éléments 4,75 → 1,33 ;
    fadettes en arêtes 1,37 → 0,37. Lecture d'un bloc à froid (sans E/S) : Chromium 30 µs (AES) → 115 µs
    (AES + décompression), Node 149 → 632 µs ; `getMany` de 2000 au hasard à froid : +250 ms environ dans
    Chromium sur 150 à 330 ms. Le « 11 ms » est un chiffre à cache chaud : ces lectures touchent 1800 à 2000
    blocs, plus que le cache de 64 Mio n'en tient (1024). Écriture : la compression double à peu près le
    temps d'un chargement en masse. Brotli écarté (absent de Chromium, très lent). Conséquences : table
    des positions de blocs (blocs de taille variable), AAD liant longueur et drapeau compressé, cache compté
    en octets décompressés, décompression asynchrone dans la lecture ; les ids UUID pèsent le plus sur la
    taille compressée (corps 50 contre 22 Mo). Décision (format 9) : à prendre par l'utilisateur.
  - [x] **Format 9 : blocs compressés** (accord de l'utilisateur, 2026-11-09 ; moteur `e54b952`, copie
    `acec783` ; DESIGN décision 18). Format scellé 3 : bloc compressé (deflate, `CompressionStream`), brut
    sous 1 Kio ou sans gain, table des blocs scellée en fin de fichier et marque ; cache qui lit la table
    et décompresse ; `open({ compress: false })`. **Anciens formats oubliés** (choix de l'utilisateur :
    rien de diffusé) : plus de lecture du format scellé 2, aucune migration vers le 9, bases figées 3 à 8
    retirées ; une base au format 8 est refusée (`FORMAT`, non migrable) : effacer les données du site
    en développement. Mesures (Node, chiffré, 200 000 lignes ANFR par l'import de ZN) : base 204,8 →
    35,5 Mo, écriture 9,6 → 13,9 s ; un test Node de 2^19 documents 43 → 121 s (`CompressionStream` lent
    sous Node). Tests : moteur 225, navigateur (Chromium, Firefox, coupures), banc de crash 24 coupures
    sur 24, copie 1669 unitaires et 25 e2e. `bench/compress.ts` lit encore le format scellé 2 : à
    reprendre s'il est relancé.
    **Essai réel dans Chromium** (fichier ANFR entier, profil persistant) : stockage du navigateur
    102 Mo après l'import (1 059 Mo au format 8), import en masse 97 à 111 s (80 s au format 8),
    formulaire 4,5 s, carte 1,4 s, première recherche 1,4 s.
  - [x] DataLake vide (copie `e7a5989`, demande de l'utilisateur) : ni onglet ni panneau, un DataLake
    ouvert se referme ; « pas encore lu » distingué de « aucune masse » pour ne rien refermer à tort.
  - [x] **Mémoire de l'onglet à la lecture d'un gros CSV** (copie `d7ffcaa`, demande de l'utilisateur) :
    lignes créées en copiant un modèle à toutes les colonnes (créées vides puis remplies clé par clé, elles
    prenaient la forme lente du moteur JavaScript : 1,3 Go pour 823 982 lignes de 23 colonnes, 0,2 Go
    ainsi) ; valeurs répétées d'une colonne partagées ; valeurs gardées détachées du texte du fichier
    (qu'une seule d'entre elles retenait en entier, 366 Mo) ; la page lâche le texte une fois lu. Node :
    2 137 → 598 Mo retenus ; Chromium : pic 857 Mo (environ 1,7 Go avant), 371 Mo formulaire affiché,
    52 Mo après l'import. Puis (copie `57c326b`) : un gros CSV lu en octets, ligne à ligne, jamais en un
    seul texte ; la boîte d'import décide sur l'entête (64 Kio) et passe le fichier au formulaire. Pic de
    l'onglet : **457 Mo** (857 Mo à l'étape précédente, environ 1,7 Go au départ) ; formulaire prêt en
    8 s (6 s avant). Reste (non fait) : un gros JSON (lu par `JSON.parse` d'un seul texte).
  - [x] Zone tracée sur la carte du DataLake (demande de l'utilisateur, 2026-11-09 ; copie, `e17a0a9`
    et `c403fc6`) : compte exact des éléments de la masse dans le polygone (tuiles disjointes, seules
    celles que traverse le bord sont lues), liste paginée dans le panneau « Données importées »,
    filtrable par la recherche, ajout des cochés au graphe en une étape d'annulation ; une zone du
    graphe (élément à géo polygone) ouvre la même liste depuis son menu contextuel. Ajout au graphe
    en une seule écriture (`pasteElements`) : un par un, 168 éléments sur 400 étaient écrits au bout
    de 5 s ; vaut aussi pour la Matrice (les plugins voient `element:created` avec `via: 'paste'`).
    Tests unitaires et `e2e/datalake-zone.spec.ts` verts, ainsi que les e2e Matrice, Timeline et
    données importées. Constat hors périmètre : ni l'annulation d'une création ni `deleteElements`
    ne vident la sélection de ZN (sélection fantôme après un ajout ou un collage annulé).
  - [x] ZNQuery sur le DataLake (demande de l'utilisateur, 2026-11-09 ; copie, `89404fa` et `3ed45a2`).
    Traduction de l'AST vers le moteur, index à la demande, parcours borné (test différentiel contre
    l'évaluateur de ZN). Panneau Requête : dans le DataLake, la requête porte par défaut sur la masse,
    avec une bascule « Graphe / Données importées » visible seulement là (choix de l'utilisateur ;
    le 2026-11-10, bascule proposée dans toutes les vues dès qu'un DataLake existe, cible suivant la vue
    par défaut, copie `9b992d3`, `e31b6fb`) ;
    la frappe planifie seulement, la requête part seule quand les index présents la servent, la
    création d'un index et le parcours (par étapes de 50 000 éléments) attendent un clic ; conditions
    sans objet sur la masse refusées. Résultats listés page par page avec la liste cochable de la zone
    (`ImportedRowList`), ajout au graphe en une étape d'annulation. `e2e/datalake-query.spec.ts` vert,
    ainsi que les e2e zone, Matrice, Timeline, données importées et filtres-requêtes ; 364 tests
    unitaires des requêtes et des stores verts. Non fait : autocomplétion des champs de la masse dans
    l'éditeur ; la carte ne surligne pas les résultats de la masse ; `query:executed` n'est pas émis
    pour une requête sur la masse.
  - [x] **GeoJSON importé en masse** (demande de l'utilisateur, 2026-11-09 ; copie `f93e375`). Au-delà
    de 20 000 objets (comptés dans le texte, sans l'analyser), un GeoJSON ouvre le formulaire de
    correspondance au lieu de ses options : une ligne par objet, ses propriétés, plus `latitude` et
    `longitude` lues de la géométrie (Point ; premier point d'un MultiPoint ; centre d'un polygone, dont
    le contour reste proposé pour le canevas mais pas en masse) ; Lambert 93 converti ; objets sans
    géométrie, LineString et autres gardés sans place (l'import GeoJSON du canevas les écarte) ; noms de
    colonnes changés si une propriété les porte déjà. Un petit GeoJSON garde ses options. Tests :
    15 unitaires (`geoJSONRecords.test.ts`), `e2e/import-geojson-mass.spec.ts` (25 000 objets depuis
    l'accueil ; petit GeoJSON), e2e de l'import en masse verts, vitest de la copie vert sauf
    `anbParser.test.ts` (pièce privée `doc_perso/` absente de la copie).
    **Essai réel** (Chromium, profil éphémère, « Immeubles protégés au titre des Monuments
    historiques », data.gouv.fr, GeoJSON du 27/08/2025 : 213 Mo, 46 714 objets, 44 310 points,
    2 404 sans géométrie, 76 champs) : formulaire en 1,8 à 2,2 s, import en masse en 18 à 19 s,
    46 714 éléments dont 44 310 sur la carte, pic du tas 400 Mo (291 Mo formulaire affiché, 208 Mo
    après l'import, sans GC forcé), stockage du navigateur 105 Mo, recherche dans la base 3 à 18 ms,
    carte en 0,8 s. Deux passages identiques ; un premier passage, lancé pendant les e2e d'une autre
    session sur la copie, est resté bloqué après l'ouverture du formulaire (cause non établie).
    Constats sur ce fichier : 33 champs cherchables retenus (dont `historique`, textes longs) ;
    libellé par défaut `reference` (premier champ texte, point déjà ouvert) au lieu de
    `titre_editorial_de_la_notice` ; `reference` est unique mais n'était pas pris pour id (seul `id`
    l'était) : un réimport doublait les éléments (corrigé, entrée suivante) ; la Timeline date par
    `date_de_la_derniere_mise_a_jour` (mise à jour de la notice, pas l'édifice). Le GeoJSON est
    lu d'un seul texte (`JSON.parse`), comme un gros JSON : tenu à 213 Mo, non mesuré au-delà.
  - [x] **Réimport d'une nouvelle version** (demande de l'utilisateur, 2026-11-09 ; copie `721c504`).
    À défaut d'un champ `id`, un champ nommé `reference`, `ref`, `référence`, `identifiant` ou
    `identifier`, renseigné et différent sur chaque enregistrement (vérifié sur tous, pas sur
    l'échantillon), est proposé comme id (`guessIdField`). C'est le nom qui décide : une `commune`
    unique par hasard ne l'est jamais. Une référence prise pour id reste une propriété, cherchée
    dans la masse, sur le canevas comme dans la masse ; un autre champ choisi pour id à la main
    reste l'id seul, comme avant. Import en masse : case « Remplacer les éléments déjà présents
    (même id) », décochée par défaut. Elle n'apparaît que si le DataLake a déjà des éléments et
    qu'une table a un id. Un élément retrouvé est alors réécrit à partir de l'enregistrement, à sa
    place sur le canevas : texte, carte et recherche suivent. Sans la case, la règle reste « jamais
    réécrit ». Tests : 4 unitaires (`jsonMappingTables.test.ts`), 3 (`massImport.test.ts`, dont une
    base réelle : contenu, carte et recherche mis à jour, place gardée, rien doublé), e2e
    `import-geojson-mass` (second import du même fichier modifié, case cochée).
    **Limites** : l'id d'un élément contient le nom de la table, tiré du nom du fichier. Une
    nouvelle version renommée (avec une date, par exemple) ne retrouve rien et double tout. Un
    monument retiré de la liste reste dans le DataLake. Les valeurs de facettes d'une ancienne
    notice restent proposées (`saveFacets` fusionne). Les liens n'ont pas d'id stable : une table
    de liens réimportée les double, avec ou sans la case.
  - [x] Retours de l'utilisateur sur ANFR (2026-11-09 ; copie, `a81106c` et `b457e6f`) : textes
    raccourcis et doublons du compteur retirés (panneau latéral renommé DataLake) ; éditeur de requête
    alimenté par les propriétés du DataLake, condition sans champ ignorée, résultats en une barre ;
    clic sur des points empilés (antennes d'un support) : liste « À proximité » de tout ce qui est
    sous le clic, lignes distinguées par les propriétés qui changent, sans zone dessinée ; disposition
    géographique du canevas cadrée sur la fenêtre la plus dense quand l'étendue (outre-mer) ne tient pas
    au zoom minimal ; avancement de l'écriture d'un lot et de la finalisation de l'import en masse
    (moteur : `commit({ onProgress })` et `add(batch, { onProgress })`, relayés par le Worker ;
    modifications du moteur non commitées, en attente de l'accord de l'utilisateur). Preuves : 10 e2e
    DataLake et import en masse verts (dont sites outre-mer et clic sur un site seul), 376 tests
    unitaires de ZN, 226 du moteur. Non fait : WITHIN refusé sur le DataLake ; `query:executed` non émis.
  - [x] Suite des retours sur le DataLake (2026-11-09 ; copie, `59b64b6` à `a8719a4`, moteur `7949bab`) :
    WITHIN sur le DataLake (liens importés, plafond de 200 000 atteints) ; `query:executed` pour les
    requêtes sur le DataLake (`target`, `complete`) ; index des requêtes créés seuls, les 5 derniers
    utilisés gardés ; « Tout cocher » jusqu'à 500 ; Maj + glisser sur le canevas (sélection) ; libellés
    du canevas sans chevauchement, un par lieu ; curseur main ; élément ouvert entouré (canevas, carte) ;
    résultats de recherche en accordéon et cochables ; valeurs cliquables (éléments de même valeur) ;
    Ajuster et Réinitialiser cadrent le DataLake, zoom jusqu'au monde entier ; ZN 2.92.3 fusionné
    (séparateur CSV au choix, gros fichiers relus par octets). e2e DataLake, import et CSV verts.
  - [x] Liens du DataLake copiés tels quels au graphe (2026-11-10 ; copie `0d3a0a3`, `de13140`, `3ec0d6d`) :
    les liens d'un correspondant se déplient dans le panneau (sens, type, date, champs) ; chaque échange
    devient un lien du graphe, sans lien de synthèse « ×n », depuis la fiche comme depuis une liste
    (recherche, requête, zone, Matrice). Au plus 10 000 liens par ajout, les plus anciens d'abord, la note
    le dit. Mesuré (`e2e/datalake-links-perf.spec.ts`, Chromium, i7-1365U, 12 cœurs, 31 Gio) : environ
    1 Ko par lien dans l'état Y.js ; à 10 000 liens, 0,5 s de page figée au plus et réouverture en
    1,2 s ; à 40 000, 1,8 à 2,9 s figées, 40 Mo, réouverture en 2,5 s ; déplacement du canevas fluide
    jusqu'à 40 000 (500 numéros sur 5 000 paires ou 40 sur 20). Le plafond suit le temps de page figée ;
    le relais, réglable, n'entre pas en compte.
  - [x] Parquet et gros CSV lus au fil de l'eau (2026-11-10 ; moteur `f65b18a`, copie `02c3b58`,
    `4d1c57b`, `3ffccd3`) : un `.parquet` ouvre la correspondance des champs. Au-delà de 100 000 lignes
    (Parquet ou CSV), le formulaire ne garde que les 2 000 premières, l'import en masse relit le fichier
    par lots (CSV par tranches de 8 Mio). Mesuré (Chromium, CSV simulé de 121 Mo, 1 M de lignes, RSS du
    processus de rendu, Worker compris) : formulaire 1 005 → 416 Mo et 6,3 → 1,2 s ; **pic de l'import
    inchangé, 2,5 Go** (107 → 122 s) : il ne vient pas de la table. Cause : les lots du chargement en
    masse (500 000 documents par défaut, réglage pensé pour des liens). Node, 1 M de sites chiffrés sur
    disque, RSS au pic : 1,5 Go par lots de 500 000, 0,8 Go par 100 000, 0,77 Go par 50 000 (la fusion
    finale domine alors) ; limite en octets à 64 ou 32 Mio : 1,1 et 1,0 Go ; mêmes durées. La copie ouvre
    ses bases avec `bulkChunkDocs: 100_000` (`ef89be2`) : pic de l'import dans Chromium 2 561 → 1 362 Mo
    (122 → 129 s). Puis le moteur borne ses lots à 32 Mio de texte (`5a0d509`, décision 21, banc
    `bench/bulk-memory.ts`) et la copie retire son réglage (`0722b85`) : pic **1 275 Mo, 106 s**. La fusion
    finale retient 0,2 à 0,27 Go par million de documents (index de points reconstruits en mémoire, cache
    compris) ; son pic RSS au-delà est du ramasse-miettes en retard ; laissée telle quelle. Limites : champs cherchables et
    facettes devinés sur l'échantillon ; filtres comptés à l'import seulement ; un Parquet reste borné
    par la taille de ses groupes de lignes (pyarrow : jusqu'à 1 M de lignes par groupe, sans index).
  - [x] Requêtes « et » du DataLake (2026-11-10, après une revue externe ; moteur `4833a9b`, décision 22 ;
    copie `3a551ec`) : la branche la plus étroite d'abord, comptée dans l'index sans le lire, les branches
    bien plus larges revérifiées sur les candidats ; plan gardé entre les pages. 1 M de documents : un « et »
    avec une condition étroite 636 → 0 ms, 250 000 résultats par pages 2 093 → 783 ms. Branches neuronedb
    `feat/segments-graphe`, `feat/parquet` et `feat/bulk-memoire` fusionnées dans `main` (avance rapide,
    non poussé).
  - [x] Lectures pendant les opérations longues et mémoire résidente (2026-11-10, suite de la revue ;
    moteur `f67e0be`, décisions 23 et 24 ; copie `9fcb567`) : le Worker sert les lectures en tête de file
    aux points de pause de la fusion et de la construction d'un index (attente au pire 24,8 → 2 s pour
    1 M d'éléments) ; mémoire résidente 32, 65, 98 Mio pour 1, 3, 5 M d'éléments et autant de liens, pas
    de plafond. Migrations laissées de côté (POC, anciens formats non gardés). Non vérifié dans ZN : une
    requête du DataLake pendant la validation d'un import.
  - [x] Taille du DataLake sur la carte d'un dossier (2026-11-10, demande de l'utilisateur ; copie
    `7522fec`) : gardée à la fermeture de la base avec les autres compteurs, affichée en court, exacte au
    survol. Un dossier fermé avant ce changement ne l'affiche qu'après sa prochaine ouverture.
  - [x] Recherche du DataLake classée par pertinence (2026-11-10, P3 avancée ; moteur `f56c862`, décision
    25 ; copie, commit suivant) : BM25 sur les mots distincts, au plus 20 000 candidats notés. Départage
    surtout la longueur du libellé et, pour le mot en cours de frappe, la rareté du mot complété ; une
    recherche « un des mots, les meilleurs d'abord » reste à faire.
  - [x] Vecteurs dans le moteur (2026-11-10, P3 ; moteur `6c66570`, décision 26, format 11) :
    `ensureVectorIndex`, `similar` (préfiltres `among`, `where`), `similarText` avec un `EmbeddingProvider`
    de l'hôte. Pas branchés dans ZN (aucun fournisseur de plongements). Copie rafraîchie, dossiers de test
    supprimés plutôt que migrés. À décider : vecteur gardé seulement dans la colonne (la base est 3 fois
    plus grosse et sa construction 100 fois plus lente quand il reste aussi dans le document).
  - [x] « Liés aux mêmes éléments » (2026-11-10, demande de l'utilisateur, générique : pas propre aux
    fadettes ; moteur `171a4f9`, décision 27 ; copie `3b60c4d`, textes neutres au commit suivant) : dans
    la fiche d'un élément du DataLake, les éléments liés au plus d'éléments en commun (Adamic-Adar, à la
    demande). Plongements FastRP évalués et écartés (à peine meilleurs
    sur 200 changements de numéro simulés).
  - [x] Retours de l'utilisateur (2026-11-10, copie `196a174`, `d4a9fb0`) : propriété d'origine nommée
    « DataLake », identifiant lisible (« · » au lieu de U+001F) ; dates du DataLake gardées en dates dans
    le graphe ; îlots à l'import en masse d'une table de liens (une extrémité près de l'autre, en spirale,
    centre à l'extrémité partagée). Les liens de la vue ne sont dessinés qu'entre éléments visibles (800 au
    plus) : avec la grille, un élu loin de sa commune paraissait isolé. Réimport nécessaire.
  - [x] Suite (2026-11-10, copie `030cf49`, `0f4f9a6`, commit suivant) : liens dessinés tant que les
    points le sont (4 000 au lieu de 800 éléments) ; un lien cliqué ouvre une extrémité, ses liens avec
    l'autre dépliés ; champs placés sur les extrémités d'une table de liens cherchables (code INSEE).
  - [x] Suite (2026-11-10, copie `6c45202` et commit suivant) : libellé des liens sur le canevas du
    DataLake (type le plus fréquent, « ×n ») ; icône DataLake sur la carte d'un dossier ; colonnes d'une
    table de liens proposées sur l'extrémité qu'elles suivent (code de la commune → « Vers »). Les champs
    de l'élu (prénom, date de naissance) restent à rattacher à la main : un nom recouvre plusieurs personnes.
  - [x] Suite (2026-11-10, copie `01f63eb`, `18ce58a`, `02ac0a8`) : libellés écrits une fois et caviardés,
    outils du graphe masqués en DataLake ; « Localiser dans le DataLake » ; ajout non proposé pour un élément
    déjà dans le graphe ; nœud pivot à l'import en masse, rattaché à l'existant par libellé (même tag) ou
    par propriété (élément unique), ambiguïtés et absences comptées.
- [x] **Relais : messages gardés pour tous les retardataires, puis envoi initial découpé** (copie,
  fusionné le 2026-11-09, `relay/roomlog.js`, `src/services/relay/*`, `yjs/sliceState.ts`,
  `yjs/chunkedSync.ts`, `yjs/waitForSync.ts`).
  - Curseur de reprise demandé par le client dans l'URL (`since=<époque>:<seq>`), trames en clair
    (marqueur `0xE5 0x51`) envoyées aux seuls clients qui le demandent ; un client ancien reçoit les
    messages tels quels. Le marqueur ne révèle que la nature « instantané », le nombre et la taille des
    morceaux, le rythme et la séquence attribuée par le relais.
  - Retrait des anciens messages seulement sous un point de reprise **complet** posé par un client à
    jour ; sans point au-delà des limites : le relais cesse de garder (relayé en direct aux présents),
    avertit l'émetteur (`SyncState.relayNotKeeping`, pas encore affiché).
  - Réponse au SyncStep1 en morceaux d'au plus 1 Mio, un en vol, accusé par un SyncStep1 standard ;
    réception sérialisée ; `waitForSync` attend tant que des morceaux arrivent ; `unshare()` et les
    points de reprise par le même chemin.
  - Tests : relais 21 (mémoire et Redis en conteneur jetable), vitest de la copie 1647, e2e de
    collaboration et de stockage 11. Vérifié en plus : nouveau client face à l'**ancien relais**
    (déployé aujourd'hui) : deux pairs se synchronisent, petit et gros dossier (6 Mo, découpé), salle
    asynchrone ou non, sans fermeture 1009. Non vérifié : vrai déploiement (Traefik, Internet), Firefox
    et Safari, vraie version ancienne de ZN face au nouveau relais (simulée par un client brut).
  - **Réglages du serveur à changer au redéploiement** : `BUFFER_AGE_HOURS` change de sens (inactivité
    au bout de laquelle une salle est supprimée en entier ; 720 h par exemple) ; `BUFFER_SIZE_MB` au moins
    3 fois le plus gros dossier ; `BUFFER_MAX_MSGS` à monter (chaque présence, toutes les 15 s par client,
    est gardée jusqu'au point suivant) ; `CHECKPOINT_AFTER_MB`, `CHECKPOINT_MIN_INTERVAL_S` ; `REDIS_URL`
    fortement conseillé ; `MAX_MESSAGE_SIZE_MB` peut rester à 100 ; l'image copie maintenant `roomlog.js`.
  - Restent : grosses modifications locales en direct (un import) encore en un message ; N pairs
    répondent chacun à un arrivant ; salle de clients anciens sans point de reprise ; affichage de
    `relayNotKeeping` ; un seul processus relais par Redis ; épingler `yjs` à `~13.6` ?
  - Compatibilité figée : `relay/legacy/index-3.js` (relais d'avant) et
    `legacyRelay.integration.test.ts` (nouveau client face à lui).

## Série DataLake du 2026-11-29 (revue critique, corrections, format 13)

Fusionnée dans `main` des trois dépôts (NeuroneDB 64e5267 puis 2555344, ZN 913898e8, ForeNeurone 4702347) ;
ZN `fix/suite-tests` ensuite (tests et bancs). Mesures : ZN `docs/bench/2026-11-29-serie-datalake.md`,
NeuroneDB `bench/results/2026-11-29-*`.

- [x] Moteur : pause pendant la compaction par niveaux qu'une écriture déclenche (attente au pire d'une
  lecture 10,8 → 1,0 s) ; défaut ancien de la fusion corrigé (deux arêtes vivantes de même triplet
  prenaient la même entrée du CSR : sens faux) ; `edgesBetween` paginé par un curseur (décision 32) ;
  écriture conditionnelle `expect` (décision 33) ; format 13, index inverse des arêtes (décision 34).
- [x] ZN : une ré-analyse garde les corrections faites à la main ; annulation champ par champ ; correction
  et réécriture sans course (écriture conditionnelle) ; contrat 5 d'`api.datalake` (`linksBetween` et
  `inPeriod` par curseur, les plus anciens d'abord, index de date `timeOrder`) ; écritures du dossier qui
  échouent signalées ; édition en lot en une écriture ; erreurs du stockage traduites avec quoi faire
  (11 langues). L'avis de stockage persistant refusé, ajouté puis retiré : la fenêtre de stockage donne
  déjà l'état et le bouton « Protéger ».
- [x] ForeNeurone : fil sans message sauté à une même milliseconde ; fil et trace GPS par le curseur du
  contrat 5 ; repli inchangé pour un hôte plus ancien.
- [x] Migration 12 → 13 vérifiée par ZN de bout en bout : un dossier écrit par ZN 661daff2 (éléments et
  DataLake de 220 000 lignes) rouvert par le nouveau ZN, copie avant migration supprimée ensuite.
- [x] Non-régression : vitest des trois dépôts, tests navigateur du moteur (Chromium, Firefox), e2e de ZN
  sous Chromium et Firefox (339 réussis au premier passage, 14 échecs dont 8 réussis à la reprise ; les 6
  qui restent échouent aussi sur 661daff2 : `canvas-link-multiplicity` (Chromium et Firefox),
  `canvas-overview`, `interaction-perf`, `tab-switch-perf`, `volume-limits` sous Firefox).
- [ ] Liens d'un nœud de 5 M d'arêtes : 168 ms par page (p95 304 ms), au-dessus du seuil de 100 ms ; index
  sur toutes les entrées si un usage le demande (DESIGN §10, choix de l'utilisateur : s'arrêter là).
- [x] Un DataLake déjà importé reçoit l'index des liens du format 13 à sa première ouverture (5 M d'arêtes :
  0,8 s, 14 Mio ajoutés), sans attendre une fusion de son gros segment ; y compris un dossier déjà passé au
  format 13 avant ce correctif.
- [ ] Accueil bimodal à 5 000 éléments (environ 650 ou 1 100 ms), avant comme après la série : cause non
  établie ; écartés : l'état du journal avant le rechargement, l'attente par paliers de Playwright. Reste
  à profiler le chargement de la page.
- [x] Index de date (`timeOrder`) : déclaré à l'import, il coûtait un quart de plus à l'écriture des liens
  et 9 Mio pour 1 M d'appels (banc de masse de ZN, dont le chargeur déclare désormais les index du vrai
  import) ; construit au premier `inPeriod` seulement (choix de l'utilisateur ; 6,2 s pour 1 M de lignes,
  une fois).
- [ ] Traductions des 10 langues autres que le français non relues ; test ANB de ZN qui lit une pièce privée absente de la copie.

## Mode partagé entre onglets (2026-12-05)

Besoin de l'hôte : une même base lue et écrite par plusieurs onglets. Fait dans le moteur, sur la branche locale `feat/shared-leader` (non fusionnée, non poussée) : `open({ shared: true })`, DESIGN décision 36, INTEGRATION §4.

- **Fait et vérifié** (Chromium et Firefox, paquet construit, `tests/browser/shared.ts`) : rôles meneur et suiveur ; écritures croisées ; valeurs typées et abonnement d'un suiveur ; `idSet` par onglet (16) et invisible des autres ; refus `BUSY` (avec un onglet hors mode partagé), `WRONG_KEY` (autre clé, pas de clé), `denied: version` ; message rejoué ignoré ; ouverture attaquée (fausse annonce, défi rejoué, accueil sans preuve) ; meneur silencieux après l'accueil (`CLOSED`) ; présence du meneur pendant une opération longue (attente au plus 245 à 286 ms) ; nouvel onglet après une relève brutale ; relève après `close()` du meneur et après la fermeture brutale de son onglet, sans écriture confirmée perdue ; base en clair à trois onglets (l'un prend la relève, l'autre suit le nouveau meneur) ; état des suiveurs partis libéré (`bye`, onglet fermé) ; meneur muet : `CLOSED` après le délai. Tous les tests précédents passent (unitaires, navigateur, coupures).
- **Mesuré** : décision 36 (relève, coût du passage par le meneur, mémoire de 16 à 64 `idSet`).
- **Non mesuré** : meneur gelé par le navigateur (onglet en arrière-plan) ; WebKit.
- **Côté hôte (ZN), non fait** : utiliser `shared: true` pour les bases à partager, et `onLeaderChange` pour recréer `idSet` et abonnements ; mettre à jour `vendor/neuronedb-*.tgz` quand la branche sera fusionnée.
