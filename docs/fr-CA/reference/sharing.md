---
sourceHash: "f2b02528501b"
sections:
  "sharing": "557a26497a88"
  "1-one-rights-model": "e2d3b7b54dce"
  "2-principals-and-groups": "63e570ea29df"
  "3-store-the-single-access-check-layer": "176064b194fd"
  "4-per-user-and-shared-state": "1d5f16322634"
  "5-protocol-surfaces": "0df442b2f8d5"
  "6-enforcement-matrix-the-security-test": "75b2d72b9dbb"
  "config-all-storeini-sharing": "e07efffa8951"
  "sources": "33f722fd6d17"
status: machine
translatedBy: agent
---

# Partage {#sharing}

Un utilisateur donne à d’autres l’accès à ses propres données : boîtes aux lettres d’équipe (support@ lu par plusieurs personnes, réponses envoyées en tant que
support@), délégation (une personne adjointe classe le courriel de sa supérieure ou de son supérieur, gère son calendrier et répond aux invitations à sa place),
dossiers, calendriers et carnets d’adresses partagés ou en lecture seule, dossiers de fichiers, annuaire d’entreprise, disponibilités (libre/occupé) entre utilisateurs.

Cette page décrit le modèle de droits, les endroits où l’accès est vérifié, l’état propre à chaque utilisateur, la surface de chaque protocole et la
matrice d’application qui les met à l’épreuve.

Les types :

| Fichier                                               | Quoi                                                                                                                                                     |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/kernel/haraka/src/core/rights.ts`           | le modèle de droits : lettres, genres, préréglages, règles d’analyse, de normalisation et d’octroi, correspondance JMAP                                  |
| `packages/kernel/suite/src/store/sharing/contract.ts` | `SharingService` (la couche d’accès), `MailView`, `GroupwareView`, `Actor`, `AccountShare`, `ShareEvent`, les interfaces de pilotes, `sharingServiceRef` |
| `conformance/sharing/matrix.ts`                       | `ENFORCEMENT_MATRIX`, `expandMatrix`, `matrixMarkdown` (trousse de test, non publiée)                                                                    |
| `packages/kernel/suite/src/store/driver.ts`           | `MailStoreDriver.open(account, signal, { perUser })`                                                                                                     |
| `packages/kernel/suite/src/groupware/errors.ts`       | `GW_NO_PERMISSION`                                                                                                                                       |
| `packages/kernel/suite/src/jmap/sharing.ts`           | capacités, méthodes et objets RFC 9670 et partage du courriel; encodage des identifiants d’entité                                                        |
| `packages/kernel/suite/src/imap/namespace.ts`         | espaces de noms RFC 2342 : `placeOf`, `nameOf`, `namespaceResponse`                                                                                      |
| `packages/kernel/suite/src/dav/privileges.ts`         | `sharedPrivileges` (droits → privilèges DAV), `DAV:read-acl`/`write-acl`/`share`                                                                         |
| `test/types/sharing.types.ts`                         | tests de types                                                                                                                                           |

## 1. Un seul modèle de droits {#1-one-rights-model}

Les lettres de droits de la RFC 4314 sont la seule forme stockée, pour les dossiers de courriel, les calendriers et les carnets d’adresses. Les objets de droits
JMAP et les privilèges DAV en sont calculés; rien d’autre n’est stocké.

| Lettre | Sens dans la RFC 4314   | Dossier de courriel                                           | Calendrier                                                                                                | Carnet d’adresses                             |
| ------ | ----------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `l`    | consultation (lookup)   | listé (LIST, Mailbox/get)                                     | listé (PROPFIND de la racine, Calendar/get)                                                               | listé                                         |
| `r`    | lecture                 | SELECT, STATUS, FETCH, Email/get                              | lire les événements                                                                                       | lire les fiches                               |
| `s`    | conserver l’état lu     | définir son propre \Seen                                      | modifier ses propres propriétés d’événement par utilisateur (alertes, mots-clés, couleur, freeBusyStatus) | —                                             |
| `w`    | écriture                | drapeaux autres que \Seen \Deleted                            | modifier les événements (write-content)                                                                   | modifier les fiches                           |
| `i`    | insertion               | APPEND, COPY/MOVE vers le dossier                             | créer des événements (bind)                                                                               | créer des fiches                              |
| `p`    | publication             | Sieve fileinto, JMAP maySubmit                                | —                                                                                                         | —                                             |
| `k`    | création                | CREATE d’enfants; dans le modèle de compte, au premier niveau | dans le modèle de compte : créer des calendriers                                                          | dans le modèle : créer des carnets d’adresses |
| `x`    | suppression du dossier  | DELETE, RENAME                                                | supprimer le calendrier, modifier les propriétés de niveau propriétaire                                   | idem                                          |
| `t`    | suppression de messages | définir \Deleted                                              | supprimer des événements (unbind, avec `e`)                                                               | supprimer des fiches (avec `e`)               |
| `e`    | expunge                 | EXPUNGE, CLOSE                                                | (avec `t`)                                                                                                | (avec `t`)                                    |
| `a`    | administration          | GETACL, SETACL, LISTRIGHTS                                    | modifier `shareWith`, partage DAV                                                                         | idem                                          |
| `0`    | défini par le site      | —                                                             | lire les disponibilités                                                                                   | —                                             |
| `1`    | défini par le site      | —                                                             | répondre à l’invitation en tant que propriétaire (REPLY avec SENT-BY)                                     | —                                             |
| `2`    | défini par le site      | —                                                             | modifier les événements dont la personne qui agit est propriétaire (organisatrice ou organisateur)        | —                                             |

- Les lettres virtuelles `c` = `k`+`x` et `d` = `t`+`e` (RFC 4314 §2.1.1, première lecture) valent pour les dossiers de courriel seulement; elles sont acceptées dans SETACL et ajoutées
  à la sortie de MYRIGHTS et d’ACL (`parseRights`, `imapRights`).
- Liens (`normalizeRights`) : sur les calendriers, `r` entraîne `0`; `iwte` entraîne `s12` (mayWriteAll implique mayWriteOwn,
  mayUpdatePrivate et mayRSVP, jmap-calendars §4). Les lettres non prises en charge sont abandonnées; dans SETACL, elles donnent BAD.
- Connu = n’importe laquelle de `lrikxa` (`KNOWN_RIGHTS`, RFC 4314 §4 MYRIGHTS). Un objet que la personne qui agit ne connaît pas n’existe pas
  pour elle, dans tous les protocoles, avec la même erreur qu’un objet inexistant. Les seules disponibilités (`0`) ne révèlent rien : elles
  alimentent seulement la fonction de disponibilité.
- Le propriétaire détient toujours tout ce que le genre prend en charge (`SUPPORTED_RIGHTS`), ne figure jamais dans une ACL et ne peut pas
  être retiré. Le magasin refuse toujours ce que personne ne peut faire (supprimer la boîte de réception, la boîte d’ordonnancement, le dernier calendrier).
- Préréglages (`PRESETS`) : dossier de courriel, lecture `lrs`, écriture `lrswipkte`, gestion de tout; calendrier, disponibilités `0`, lecture `lrs0`,
  écriture `lrswite012`; carnet d’adresses, lecture `lr`, écriture `lrwite`.

**Identifiants.** Les entrées d’ACL stockent un `Grantee` : un [`PrincipalId`](../../reference/generated/objects.md#principalid) (en anglais) (individu ou groupe) ou `anyone`. Les identifiants de connexion
changent; les identifiants d’entité, non. Les protocoles traduisent (`SharingService.resolveGrantee` / `granteeName`) : IMAP affiche l’identifiant de connexion, `$name`
pour un groupe et `anyone`; `authenticated` est lu comme `anyone`; DAV utilise des href d’entité (`mailto:` accepté); JMAP utilise
`jmapPrincipalId` (`P` + base64url, parce que les identifiants LDAP ne sont pas des Id JMAP) et la pseudo-entité `anyone` (« Tout le monde »,
de type `group`). `anyone` désigne tous les entités authentifiées du locataire du propriétaire; il n’y a pas d’accès anonyme.
Pas de droits négatifs : les droits sont l’union des entrées qui nomment la personne qui agit, ses groupes (transitivement) et
`anyone` (`effectiveRights`).

**Qui peut accorder.** Le propriétaire; ou une personne qui détient `a` et n’ajoute que des droits qu’elle détient elle-même (`checkGrant`). Le retrait
n’exige que `a`. C’est la règle de jmap-calendars §4.3, de la RFC 9610 §2.3 et de jmap-mail-sharing §2, appliquée aussi à SETACL d’IMAP
et au partage DAV : `a` ne peut donc pas servir à élever des privilèges. Les administrations (exploitation, administration du locataire) peuvent définir des octrois par
l’API d’administration, mais n’obtiennent ainsi aucun accès aux données. Cibles de partage : les individus et les groupes du locataire du propriétaire, et
`anyone` (les utilisateurs ne peuvent accorder `anyone` que si `store.ini [sharing] users_may_share_with_anyone` est activé; désactivé par défaut).
Les comptes partagés, les listes, les domaines et les locataires ne sont jamais des cibles, sauf une exception : le compte propre d’une liste (son archive
`haraka-suite/lists`) peut nommer la liste elle-même, ce qui atteint les membres de l’annuaire de la liste comme le fait un groupe. Un identifiant inconnu, d’un autre locataire ou qui n’est pas une cible
reçoit une seule et même réponse (IMAP `NO`, JMAP `forbidden`, DAV 403), de sorte qu’on ne peut pas énumérer les entités.

**Correspondance JMAP** (`JMAP_RIGHTS`; une propriété est vraie quand toutes ses lettres sont détenues) :

| Dossier de courriel (RFC 8621 §2 + partage du courriel)                                                                                                                    | Calendrier (jmap-calendars-35 §4)                                                                                                           | Carnet d’adresses (RFC 9610 §2)                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| mayReadItems `lr`, mayAddItems `i`, mayRemoveItems `te`, maySetSeen `s`, maySetKeywords `w`, mayCreateChild `k`, mayRename `x`, mayDelete `x`, maySubmit `p`, mayShare `a` | mayReadFreeBusy `0`, mayReadItems `lr`, mayWriteAll `iwte`, mayWriteOwn `2`, mayUpdatePrivate `s`, mayRSVP `1`, mayShare `a`, mayDelete `x` | mayRead `lr`, mayWrite `iwte`, mayShare `a`, mayDelete `x` |

Une valeur `shareWith` est reconvertie avec prudence (`fromJmapRights`) : une lettre n’est accordée que si toutes les propriétés
qui la contiennent sont vraies (`x` exige mayRename et mayDelete), puis normalisée; le serveur renvoie l’objet normalisé
quand il diffère (RFC 8620 §5.3). `maySubmit` correspond à `p` seule.

**Correspondance DAV** (`sharedPrivileges`, pour les non-propriétaires; le propriétaire garde l’ensemble fixe de d0-dav) :

| Ressource                              | Privilège ← lettres                                                                                                                                                                                                                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| calendrier, carnet d’adresses          | read ← `r`; read-current-user-privilege-set ← connu; read-free-busy ← `0`; write-properties ← connu (propriétés par utilisateur seulement; celles de niveau propriétaire exigent aussi `x`); write-content ← `w`; bind ← `i`; unbind ← `te`; write ← `lwite`; read-acl, write-acl, share ← `a` |
| événement, fiche                       | read ← `r`; write, write-content, write-properties ← `w`                                                                                                                                                                                                                                       |
| la racine d’une autre personne         | read ← connu; bind ← modèle `k`; unbind ← connu (DELETE exige aussi `x` sur la collection)                                                                                                                                                                                                     |
| boîte d’ordonnancement du propriétaire | read ← modèle `r`; unbind ← modèle `te`; livraison comme aujourd’hui                                                                                                                                                                                                                           |
| boîte d’envoi du propriétaire          | schedule-send-invite ← modèle `iw`; -reply ← `1`; -freebusy ← `r`                                                                                                                                                                                                                              |

## 2. Entités et groupes {#2-principals-and-groups}

- Les **utilisateurs** sont des entités `individual` dotées d’un compte.
- Les **groupes** sont des entités `group` de l’annuaire : `members` en SQL, `groupOfNames`/`groupOfUniqueNames` en LDAP. Une ACL nomme l’identifiant du groupe; l’appartenance est lue par `PrincipalResolver.groupsOf` (transitive, profondeur 8) et mise en cache par session pendant `store.ini [sharing] membership_ttl` (60 s). Le retrait d’une personne d’un groupe
  prend effet dans ce délai sans toucher à aucune ACL.
- Les **comptes partagés** (support@) sont des entités `shared` dotées d’un compte et sans connexion : la couche SASL refuse
  tous les justificatifs pour eux. Une personne administratrice les crée (`POST /api/v1/principals {kind: "shared"}`) et accorde
  l’accès par des partages de compte (ci-dessous), en général à un groupe. Le courriel adressé à support@ se résout vers l’entité partagée et est
  livré dans sa boîte de réception comme pour tout compte; son script Sieve est celui du compte, géré par les administrations. Quota : celui de l’entité
  partagée; le courriel ajouté par un membre compte dans le compte propriétaire, tout comme tout ce qu’il contient.
- Les **partages de compte** (`AccountShare`) : un par bénéficiaire et par compte : un modèle de droits par genre, plus un droit
  d’envoi. Définir un modèle écrit l’entrée du bénéficiaire sur chaque objet existant de ce genre; les nouveaux objets le copient;
  retirer un genre retire ces entrées. Un nouveau dossier enfant copie aussi l’ACL de son parent (RFC 4314 §4 SHOULD).
  Les vérifications d’accès ne lisent que les ACL des objets : le propriétaire peut donc encore restreindre un
  dossier (« Privé ») après avoir tout délégué. Les opérations de niveau compte lisent le modèle lui-même : `k` crée
  des dossiers et des collections de premier niveau; pour les calendriers, `r`, `1` et `iw` ouvrent la boîte d’ordonnancement et la boîte d’envoi du propriétaire.
  Délégation = un partage de compte à la personne adjointe; boîte d’équipe = un partage de compte sur le compte partagé à un groupe.
- **Droits d’envoi** : `as` (De = l’adresse du propriétaire) ou `on-behalf` (De = le propriétaire, Expéditeur = la personne qui agit,
  RFC 5322 §3.6.2). Vérifiés par `SharingService.sendAs` pour la soumission SMTP, EmailSubmission de JMAP, MCP et iMIP.
- **Valeurs par défaut** : les nouveaux comptes reçoivent le modèle `anyone: { calendar: '0' }` quand `store.ini [sharing]
freebusy = tenant` (la valeur par défaut), ce qui rend explicite le comportement actuel des disponibilités entre utilisateurs locaux.

## 3. Le magasin : la couche unique de vérification d’accès {#3-store-the-single-access-check-layer}

```
IMAP / POP3 / JMAP (+MCP) / DAV / Sieve / submission
        │  Actor (principal, own account, tenant, admin role)
        ▼
SharingService ── openMail(actor, account) → MailView       (AccountStore + rights)
   │             openGroupware(actor, account) → GroupwareView (GroupwareStore + rights + per-user)
   │             accounts(actor), sendAs, resolveGrantee, account shares, ShareEvents, watchAccess
   ├── PrincipalResolver (auth, over DirectoryBackend)
   ├── StoreService / GroupwareService (owner's data, opened with { perUser })
   ├── AccountSharingDriver (per account: collection ACLs, templates, settings, per-user calendar rows)
   └── ShareIndexDriver (global reverse index + subscription counts)
```

- Chaque protocole ouvre chaque compte, le sien compris, par `sharingServiceRef`. Les vues conservent l’API de
  `AccountStore`/`GroupwareStore`, de sorte que le code des protocoles change peu : les refus arrivent sous la forme `STORE_NO_MAILBOX` /
  `STORE_NO_PERMISSION` et `GW_NO_COLLECTION`/`GW_NO_OBJECT` / `GW_NO_PERMISSION`, qui correspondent déjà à des codes de réponse IMAP,
  à des erreurs JMAP et à des statuts DAV. `StoreService.open` subsiste pour la livraison, l’administration, la sauvegarde, la vérification et
  l’indexeur de recherche, qui agissent en tant que système.
- **Vérité et découverte.** Les ACL vivent avec l’objet dans le compte du propriétaire : les ACL de dossiers de courriel sur
  `AccountDriver.getAcl/setAcl` existant; les ACL de collections, les modèles, les paramètres et les lignes de calendrier par utilisateur sur le nouveau
  `AccountSharingDriver`, dans les validations propres au compte (mémoire, fichier de compte SQLite, lignes Postgres). La sauvegarde, l’exportation
  et la suppression de compte les emportent. L’**index de partage** (`ShareIndexDriver`, un par installation : une table en mémoire, un
  `sharing.sqlite` à côté du magasin SQLite, une table Postgres) associe bénéficiaire → (compte, objet, droits) et compte les abonnements de chaque
  entité par compte. Il répond à « ce que je peux voir »; il n’accorde jamais rien. Le changement d’ACL est validé d’abord,
  puis la ligne d’index; `haraka store verify` compare et répare. Une ligne périmée peut faire apparaître ou disparaître un élément de la liste jusqu’à
  la réparation, mais jamais l’ouvrir.
- Les **vérifications** s’exécutent à chaque appel sur l’ACL courante; un cache invalidé par le changement d’`acl` de l’objet est permis.
  Les changements de droits s’appliquent donc à la commande suivante d’une session active (état sélectionné d’IMAP compris : les commandes qui suivent
  le retrait de `r` reçoivent `NO [NOPERM]`, ce que permet la RFC 4314 §5.1.1).
- **Liste.** `accounts(actor)` : le compte de la personne, puis les comptes qui ont des lignes d’index pour la personne qui agit, ses groupes ou
  `anyone` dans son locataire, chacun avec l’espace de noms (autres/partagé), les genres, l’abonnement, le droit d’envoi et `mayCreate`.
  `MailView.mailboxes()` ne liste que les dossiers `l`, avec `myRights`.
- **Notification des changements.** La session d’un bénéficiaire du partage s’abonne aux balises du compte propriétaire (le notificateur est déjà propre à chaque
  compte); la vue écarte les balises et les entrées du journal des modifications qui concernent des objets qu’elle ne peut pas voir, ainsi que les entrées par utilisateur des autres
  entités. L’état du compte bouge tout de même pour des changements invisibles; cela révèle une activité, non un contenu (la RFC
  8621 permet des changements d’état sans changement visible). Octrois : `setAcl`/`setAccountShare` écrivent un `ShareEvent` dans
  le compte propre de chaque bénéficiaire individuel (sa balise réveille ses sessions) et publient sur le canal d’accès du bénéficiaire
  (`watchAccess` : l’entité, ses groupes, `anyone@tenant`); les octrois à un groupe ou à `anyone` n’écrivent aucun ShareEvent (la RFC 9670
  §3 le permet). JMAP utilise `watchAccess` pour recalculer la session, et IMAP pour
  LIST/NOTIFY.
- **Copie entre comptes.** IMAP COPY/MOVE entre espaces de noms et Email/copy de JMAP utilisent `MailView.copyFrom` :
  même blob (adressé par le contenu, aucune copie d’octets), nouvelle ligne de message dans la cible; un déplacement supprime la source après la
  validation de la cible.

## 4. État par utilisateur et état partagé {#4-per-user-and-shared-state}

| État                                                                                                                | Propriétaire                | Bénéficiaire du partage                                                                                                                             | Pourquoi                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| \Seen                                                                                                               | la colonne des drapeaux     | le sien (mode par utilisateur, par défaut pour les comptes individuels); celui du propriétaire (mode partagé, par défaut pour les comptes partagés) | le droit `s` de la RFC 4314 « conserver les informations lu/non lu d’une session à l’autre » est propre à chaque utilisateur; les non lus d’une supérieure ou d’un supérieur doivent survivre à la lecture de la personne adjointe. Une boîte d’équipe veut un seul état de non lu |
| autres drapeaux, mots-clés                                                                                          | partagés                    | partagés                                                                                                                                            | RFC 4314 §5.2 « droits sur les drapeaux partagés » : \Answered, \Flagged et les $étiquettes sont l’état de l’équipe                                                                                                                                                                |
| abonnement à un dossier (IMAP SUBSCRIBE, JMAP isSubscribed)                                                         | le sien                     | le sien                                                                                                                                             | RFC 8621 §2 : DOIT être propre à chaque utilisateur                                                                                                                                                                                                                                |
| métadonnées /private                                                                                                | les siennes                 | les siennes                                                                                                                                         | RFC 5464                                                                                                                                                                                                                                                                           |
| nom du calendrier, couleur, sortOrder, isVisible, timeZone, includeInAvailability, alertes par défaut, isSubscribed | la collection               | sa propre copie (`PerUserCollection`), à partir du nom, de la couleur et du fuseau horaire du propriétaire et des valeurs par défaut pour le reste  | jmap-calendars §4.3                                                                                                                                                                                                                                                                |
| mots-clés d’événement, couleur, freeBusyStatus, useDefaultAlerts, alerts (aussi par occurrence)                     | dans l’événement            | les siens (`PerUserEvent`)                                                                                                                          | jmap-calendars §5.4; données CalDAV par utilisateur                                                                                                                                                                                                                                |
| alarmes qui se déclenchent                                                                                          | les alertes du propriétaire | les alertes propres au bénéficiaire, seulement sur les calendriers abonnés et visibles                                                              | découle de la ligne précédente                                                                                                                                                                                                                                                     |

- Le \Seen par utilisateur est une fonction du pilote : `MailStoreDriver.open(account, signal, { perUser })` rend propres à cette entité
  \Seen (drapeaux, STORE, APPEND, COPY, compteurs d’état, firstUnseen, recherche, journal des modifications), les abonnements et les métadonnées /private.
  Chaque changement par utilisateur prend un MODSEQ de compte : CONDSTORE, QRESYNC et l’état JMAP n’ont donc besoin de rien de nouveau.
- Le mode de lecture est `AccountSharingSettings.seen`, défini pour chaque compte par son propriétaire ou par une administration.
- DAV pour un bénéficiaire du partage : les octets stockés, dont les VALARM du propriétaire sont remplacés par ceux du bénéficiaire, TRANSP tiré de son
  freeBusyStatus; l’ETag est dérivé de l’ETag stocké et du jeton de la ligne par utilisateur. Un PUT qui ne change que
  des parties par utilisateur exige `s` et passe par `setPerUser`; tout le reste exige `w`. Les fonctions de découpage et de fusion se trouvent dans
  `haraka-suite/groupware`, que DAV et JMAP partagent.

## 5. Surfaces des protocoles {#5-protocol-surfaces}

### 5.1 IMAP {#51-imap}

- NAMESPACE (RFC 2342) : personnel `""`, autres utilisateurs `"Other Users/"`, partagé `"Shared Folders/"` avec le
  délimiteur de la session; préfixes tirés de `imap.ini [namespace] other, shared` (`namespaceResponse`, `placeOf`, `nameOf`). Les dossiers des autres
  utilisateurs sont `Other Users/<owner login>/<path>`; ceux d’un compte partagé sont `Shared Folders/<account
name>/<path>`. CREATE/RENAME personnel sous un préfixe donne `NO [CANNOT]`.
- LIST sur tous les dossiers (motif \*) inclut chaque dossier `l` de tous les comptes accessibles, avec des substituts `\Noselect \HasChildren` pour
  les préfixes et les racines de propriétaires (RFC 4314 §4 : `l` signifie listé; LIST ne répond jamais NO). LSUB / LIST (SUBSCRIBED) montre
  les abonnements propres à la personne qui agit. LIST-EXTENDED RETURN (MYRIGHTS, STATUS) et LIST-METADATA fonctionnent pour chaque dossier.
- SELECT/EXAMINE/STATUS exigent `r`; READ-ONLY quand aucun de `i`, `e` et des droits sur les drapeaux partagés (`w`, `t`, et `s` en
  mode lu partagé) n’est détenu (RFC 4314 §5.2). FLAGS et PERMANENTFLAGS reflètent les droits. FETCH ne définit \Seen
  qu’avec `s`. STORE, APPEND, COPY et MOVE suivent la RFC 4314 §4 (`STORE_NO_PERMISSION` seulement quand aucun drapeau ne peut être défini).
- MYRIGHTS exige un droit connu; GETACL, SETACL, DELETEACL, LISTRIGHTS exigent `a`. Les identifiants de SETACL passent par
  `resolveGrantee`, les droits par `changeRights`; LISTRIGHTS répond obligatoires `""` et facultatifs
  `l r s w i p k x t e a c d` (aucun lié). L’identifiant du propriétaire : SETACL/DELETEACL `NO [CANNOT]`, les droits obligatoires de LISTRIGHTS
  sont tous. La sortie utilise `imapRights` (ajoute `c`, `d`).
- METADATA sur le dossier d’une autre personne exige `l` et l’un de `rswip` (RFC 5464 §3.1); /private est propre à chaque utilisateur.
- IDLE/NOTIFY sur des dossiers partagés passent par les balises du compte propriétaire, à travers la vue. GETQUOTAROOT nomme la racine
  du propriétaire. URLAUTH reste désactivé.
- POP3 reste limité à la boîte de réception de la personne qui agit.

### 5.2 JMAP et MCP {#52-jmap-and-mcp}

- Session : le compte de la personne (`isPersonal: true`) plus, selon la RFC 9670 §1.4, chaque compte accessible qui a au moins
  un objet abonné (`AccessibleAccount.subscribed`), `isPersonal: false`, `isReadOnly` tiré de `readOnly`, `name` l’adresse
  principale du propriétaire. `accountCapabilities` par compte : `mail` (+ `mayCreateTopLevelMailbox` tiré de `mayCreate`)
  quand il a des dossiers; `submission` seulement avec un droit d’envoi; `contacts`/`calendars` quand il a des collections
  (`mayCreateCalendar`, `mayCreateAddressBook` tirés de `mayCreate`); `quota` en lecture seule (celui du propriétaire); jamais
  `vacationresponse` ni `sieve` pour le compte d’une autre personne. Tout compte détenu par une entité porte
  `urn:ietf:params:jmap:principals:owner { accountIdForPrincipal: <own account>, principalId }`, et tout compte
  qui a du courriel porte `urn:ietf:params:jmap:mail:share`; le compte de la personne porte aussi
  `urn:ietf:params:jmap:principals { currentUserPrincipalId }`.
  L’état de la session change quand `watchAccess` se déclenche.
- Les nouveaux octrois abonnent automatiquement le bénéficiaire quand il est nommé directement (un individu); les octrois à un groupe ou à `anyone`
  commencent sans abonnement, pour qu’un partage à toute l’entreprise n’inonde pas chaque session. Les partages sans abonnement se
  trouvent par `Principal/get` (`accounts`) et par `/get` de Mailbox/Calendar/AddressBook dans ce compte.
- Principal/get, /query, /changes (`cannotCalculateChanges` pour LDAP), /queryChanges au moyen de `PrincipalResolver.search`
  dans le locataire de la personne qui agit, plus la pseudo-entité `anyone`. Principal/set : `forbidden` pour tout (RFC 9670 §6.1,
  usurpation). Capacités par entité : `mail:share { mayShareWith }`, calendriers `{ accountId,
mayGetAvailability, mayShareWith, calendarAddress }`.
- ShareNotification/get, /changes, /query, /queryChanges, /set (destroy seulement) au moyen de `shareEvents` /
  `dismissShareEvents`; les droits dans la notification sont la vue JMAP des lettres au moment de l’événement.
- `shareWith` sur Mailbox, Calendar et AddressBook : lisible par les détenteurs de `a` (sinon null), modifiable avec `a` sous
  `checkGrant`; le propriétaire dans la table donne `invalidProperties`; au plus `store.ini [sharing] max_grants` (100) entrées.
- Pour les courriels : un dossier sans `r` masque ses courriels; un courriel est visible quand l’un de ses dossiers est lisible;
  `$seen` exige `s` et les autres mots-clés exigent `w` sur chaque dossier du courriel (RFC 8621 §2); les changements de mailboxIds exigent `i`
  sur les dossiers ajoutés et `te` sur les dossiers retirés. Email/copy entre comptes utilise `copyFrom`. Le téléchargement d’un blob exige `r` sur un
  dossier qui le contient.
- Identity dans le compte d’une autre personne ne liste les identités du propriétaire qu’avec un droit d’envoi; EmailSubmission vérifie
  `sendAs`; `on-behalf` ajoute `Sender:` avec l’adresse de la personne qui agit. La copie dans Envoyés va dans le dossier
  \Sent du compte partagé quand la personne qui agit y détient `i`, sinon dans le sien (le client choisit par onSuccessUpdateEmail).
- Gestion de la délégation pour les propriétaires : capacité propre au fournisseur `https://harakamail.com/jmap/delegation` avec
  `Delegation/get` et `Delegation/set` (les partages de compte du compte de la personne), de sorte que la messagerie Web reste uniquement JMAP.
- CalendarEvent : règles de §4/§5.4 (mayWriteAll, mayWriteOwn, mayRSVP, propriétés par utilisateur); l’envoi de messages d’ordonnancement
  pour un événement du propriétaire écrit `sentBy` (l’adresse de calendrier de la personne qui agit).
- Principal/getAvailability compte les calendriers dotés de `0` pour la personne qui agit (modèle par défaut : tout le monde dans le locataire).
- MCP passe par la couche de méthodes JMAP : les outils des utilisateurs acceptent un `account` facultatif (tiré de `account_list`); l’envoi exige
  à la fois la portée `mail:send` et un droit d’envoi.

### 5.3 CalDAV / CardDAV {#53-caldav--carddav}

- Les racines et les collections des autres utilisateurs répondent par `GroupwareView` : une racine liste les collections que la personne qui agit connaît;
  les collections inconnues donnent 404.
- **Montages.** Chaque collection partagée abonnée apparaît aussi dans la racine propre du bénéficiaire sous un nom par utilisateur
  (`shared-<owner login>-<name>`, renommable), avec `CS:shared` / `DAV:share-access` en lecture ou en lecture-écriture dans son
  resourcetype ou ses propriétés; les requêtes faites par le montage s’adressent à la collection du propriétaire avec les droits du bénéficiaire. Les clients
  Apple et DAVx⁵ ne regardent que la racine propre de l’utilisateur. Supprimer un montage désabonne (draft-pot §4.7.4).
- Partage : POST `application/davsharing+xml` `DAV:share-resource` (draft-pot-webdav-resource-sharing-04) et le
  `CS:share` d’Apple appellent le même octroi (`read` → préréglage de lecture, `read-write` → préréglage d’écriture, `no-access` → retrait), avec
  partage instantané (draft-pot §4.5.2) : aucune acceptation d’invitation; le bénéficiaire reçoit un `ShareEvent`. `DAV:invite`,
  `CS:invite` et `DAV:acl` sont servis aux détenteurs de `a`. La méthode ACL de la RFC 3744 reste non prise en charge (403).
- Délégation : les entités deviennent des collections dotées des entités de groupe `calendar-proxy-read` et `calendar-proxy-write`
  (`/dav/principals/<account>/calendar-proxy-read/`, caldav-proxy d’Apple). Leur `DAV:group-member-set` est la liste des
  bénéficiaires dont le modèle de calendrier atteint au moins le préréglage de lecture ou d’écriture; un PROPPATCH du propriétaire définit le partage de compte
  (lecture → `lrs0`, écriture → `lrswite012`, les autres genres intacts). `CS:calendar-proxy-read-for`/`-write-for` sur une
  entité proviennent de l’index de partage. OPTIONS annonce `calendar-proxy` et `resource-sharing`.
- Ordonnancement au nom d’une autre personne (RFC 6638 + SENT-BY de la RFC 5545) : la modification, par une personne déléguée, d’un événement que le propriétaire organise envoie
  REQUEST/CANCEL avec `ORGANIZER;SENT-BY=<actor>`; le changement de PARTSTAT par une personne déléguée pour le propriétaire envoie REPLY avec
  `ATTENDEE;SENT-BY`. L’iMIP vers des destinataires externes part De la part du propriétaire avec Expéditeur la personne qui agit (aucun droit d’envoi requis :
  le `iw`/`1` du modèle de calendrier fait foi).
- Annuaire d’entreprise : un carnet d’adresses virtuel en lecture seule `directory` dans la racine des carnets d’adresses de chaque utilisateur et dans son compte JMAP
  (entités individuelles, partagées et de groupe du locataire; groupes sous la forme `KIND:group` avec leurs membres), construit à partir de
  `PrincipalResolver.search`; sync-token = version de l’annuaire quand le serveur dorsal en a une, sinon chaque synchronisation est
  complète. `store.ini [sharing] directory_book` (activé par défaut).

### 5.4 Soumission, Sieve, livraison {#54-submission-sieve-delivery}

- Soumission SMTP (587/465, authentifiée) : l’en-tête From doit être une adresse que `sendAs` permet : les adresses propres et les
  alias qui se résolvent vers l’entité, les octrois `as`, et les octrois `on-behalf` quand Sender est l’adresse propre de la personne qui agit;
  sinon `550 5.7.1`. `smtp.ini [listener:*] sender_check = true` sur les points d’écoute de soumission par défaut.
- Sieve `fileinto "Other Users/<owner>/<folder>"` exige `p` pour le propriétaire du script sur la cible; sans lui, le
  message est conservé dans la boîte de réception et l’erreur est consignée (l’échec décrit à la RFC 5228 §4.1 conserve le message).
- La livraison à support@ est une livraison locale ordinaire dans le compte partagé.

### 5.5 Fichiers {#55-files}

Les dossiers de fichiers sont un quatrième genre, `files`, avec les lettres `lrwixa` (préréglage de lecture `lr`, d’écriture `lrwix`, de gestion `lrwixa`).
Ils diffèrent des autres genres de trois façons :

- Les droits sur un dossier sont l’union de ses propres entrées et de celles de chaque dossier au-dessus de lui, calculée à chaque vérification. Un déplacement
  change les droits de toute la sous-arborescence. Les dossiers de courriel, les calendriers et les carnets d’adresses copient l’ACL de leur parent à la création.
- Aucun modèle d’`AccountShare` ne couvre les fichiers; partager tout revient à une entrée sur le dossier racine.
- La suppression faite par un bénéficiaire du partage déplace le nœud vers la corbeille du propriétaire.

Les lettres, la correspondance JMAP et DAV et le tableau des opérations se trouvent dans la [référence de Fichiers](files.md#rights). Les cas `files`
de la matrice sont `FILES_MATRIX` dans `conformance/sharing/matrix.ts`, exécutés par les suites de tests WebDAV et JMAP.

## 6. Matrice d’application (le test de sécurité) {#6-enforcement-matrix-the-security-test}

`ENFORCEMENT_MATRIX` (`conformance/sharing/matrix.ts`) est la source; `expandMatrix()` transforme chaque ligne en
cas (propriétaire, bénéficiaire, chaque lettre manquante, aucune, groupe, anyone, autre locataire, révoqué; voir l’en-tête du fichier). `conformance/sharing/` et le `sharing-matrix.test.ts` de chaque protocole exécutent chaque cas sur un
vrai serveur. Le tableau ci-dessous est produit par
`node -e "import('./conformance/sharing/matrix.ts').then(m=>process.stdout.write(m.matrixMarkdown()))"` à partir de la racine du dépôt.

| id                            | objet               | opération                                                                                  | exige                       | préalable | si refusé                           | si masqué                           |
| ----------------------------- | ------------------- | ------------------------------------------------------------------------------------------ | --------------------------- | --------- | ----------------------------------- | ----------------------------------- |
| imap.list                     | dossier             | LIST sur tous les dossiers l’affiche                                                       | l                           |           | non listé                           | non listé                           |
| imap.lsub                     | dossier             | LIST (SUBSCRIBED) sur tous les dossiers l’affiche après SUBSCRIBE                          | l                           |           | non listé                           | non listé                           |
| imap.subscribe                | dossier             | SUBSCRIBE                                                                                  | l                           |           | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.status                   | dossier             | STATUS (MESSAGES UNSEEN)                                                                   | r                           | l         | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.select                   | dossier             | SELECT                                                                                     | r                           | l         | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.examine                  | dossier             | EXAMINE                                                                                    | r                           | l         | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.select.read-write        | dossier             | SELECT répond [READ-WRITE]                                                                 | l’une des lettres iwte      | lr        | [READ-ONLY]                         | [READ-ONLY]                         |
| imap.fetch.seen               | dossier             | FETCH BODY[] définit \Seen                                                                 | s                           | lr        | \Seen non défini, OK                | \Seen non défini, OK                |
| imap.store.seen               | dossier             | STORE +FLAGS (\Seen)                                                                       | s                           | lr        | NO [NOPERM]                         | NO [NOPERM]                         |
| imap.store.deleted            | dossier             | STORE +FLAGS (\Deleted)                                                                    | t                           | lr        | NO [NOPERM]                         | NO [NOPERM]                         |
| imap.store.keyword            | dossier             | STORE +FLAGS (\Flagged $Label)                                                             | w                           | lr        | NO [NOPERM]                         | NO [NOPERM]                         |
| imap.store.mixed              | dossier             | STORE +FLAGS (\Seen \Flagged) enregistre \Flagged                                          | w                           | lrs       | \Flagged non enregistré, OK         | \Flagged non enregistré, OK         |
| imap.append                   | dossier             | APPEND                                                                                     | i                           |           | NO [NOPERM]                         | NO [TRYCREATE]                      |
| imap.append.seen              | dossier             | APPEND (\Seen) conserve \Seen                                                              | s                           | lri       | \Seen non enregistré, OK            | \Seen non enregistré, OK            |
| imap.append.deleted           | dossier             | APPEND (\Deleted) conserve \Deleted                                                        | t                           | lri       | \Deleted non enregistré, OK         | \Deleted non enregistré, OK         |
| imap.append.keyword           | dossier             | APPEND ($Label) conserve $Label                                                            | w                           | lri       | $Label non enregistré, OK           | $Label non enregistré, OK           |
| imap.copy.into                | dossier             | COPY depuis un dossier personnel vers lui                                                  | i                           |           | NO [NOPERM]                         | NO [TRYCREATE]                      |
| imap.copy.from                | dossier             | COPY depuis lui vers un dossier personnel                                                  | r                           | l         | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.move.from                | dossier             | MOVE depuis lui vers un dossier personnel                                                  | t et e                      | lr        | NO [NOPERM]                         | NO [NOPERM]                         |
| imap.expunge                  | dossier             | EXPUNGE                                                                                    | e                           | lrt       | NO [NOPERM]                         | NO [NOPERM]                         |
| imap.close                    | dossier             | CLOSE expurge                                                                              | e                           | lrt       | rien d’expurgé, OK                  | rien d’expurgé, OK                  |
| imap.create.child             | dossier             | CREATE <it>/Child                                                                          | k                           | l         | NO [NOPERM]                         | NO [NOPERM]                         |
| imap.delete                   | dossier             | DELETE                                                                                     | x                           | l         | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.rename                   | dossier             | RENAME vers un dossier de même niveau (le modèle de compte a k)                            | x                           | l         | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.myrights                 | dossier             | MYRIGHTS                                                                                   | l’une des lettres lrikxa    |           | NO [NONEXISTENT]                    | NO [NONEXISTENT]                    |
| imap.getacl                   | dossier             | GETACL                                                                                     | a                           | l         | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.listrights               | dossier             | LISTRIGHTS <it> pour une autre personne                                                    | a                           | l         | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.setacl                   | dossier             | SETACL <it> colleague lr                                                                   | a                           | lr        | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.setacl.beyond            | dossier             | SETACL <it> colleague lrw (accorde w)                                                      | aw                          | lr        | NO [NOPERM]                         | NO [NOPERM]                         |
| imap.deleteacl                | dossier             | DELETEACL <it> colleague                                                                   | a                           | l         | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.metadata.get             | dossier             | GETMETADATA <it> /shared/comment                                                           | l + l’une des lettres rswip |           | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.metadata.set             | dossier             | SETMETADATA <it> avec /private/comment et la valeur x                                      | l + l’une des lettres rswip |           | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.notify                   | dossier             | IDLE sur lui voit EXISTS après un ajout du propriétaire                                    | r                           | l         | aucune mise à jour                  | aucune mise à jour                  |
| imap.quotaroot                | dossier             | GETQUOTAROOT nomme la racine du propriétaire                                               | r                           | l         | NO [NOPERM]                         | NO [NONEXISTENT]                    |
| imap.create.top               | compte (dossiers)   | CREATE sous Other Users/<owner>/New                                                        | k                           |           | NO [NOPERM]                         | NO [NOPERM]                         |
| sieve.fileinto                | dossier             | fileinto vers Other Users/<owner>/<it> dans le script de la personne qui agit              | p                           |           | conservé dans la boîte de réception | conservé dans la boîte de réception |
| smtp.from.as                  | compte (envoi)      | soumission avec From : l’adresse du propriétaire                                           | envoi as                    |           | 550 5.7.1                           | 550 5.7.1                           |
| smtp.from.on-behalf           | compte (envoi)      | soumission avec From : l’adresse du propriétaire et Sender : celle de la personne qui agit | envoi on-behalf             |           | 550 5.7.1                           | 550 5.7.1                           |
| jmap.mailbox.get              | dossier             | Mailbox/get le liste                                                                       | l                           |           | notFound                            | notFound                            |
| jmap.mailbox.sharewith.get    | dossier             | Mailbox/get shareWith n’est pas null                                                       | a                           | l         | shareWith null                      | notFound                            |
| jmap.mailbox.sharewith.set    | dossier             | Mailbox/set shareWith pour colleague avec mayReadItems                                     | a                           | lr        | forbidden                           | notFound                            |
| jmap.mailbox.sharewith.beyond | dossier             | Mailbox/set shareWith pour colleague avec maySetKeywords                                   | aw                          | l         | forbidden                           | forbidden                           |
| jmap.mailbox.rename           | dossier             | Mailbox/set name                                                                           | x                           | l         | forbidden                           | notFound                            |
| jmap.mailbox.child            | dossier             | Mailbox/set create avec parentId lui                                                       | k                           | l         | forbidden                           | invalidProperties                   |
| jmap.mailbox.destroy          | dossier             | Mailbox/set destroy                                                                        | x                           | l         | forbidden                           | notFound                            |
| jmap.mailbox.subscribe        | dossier             | Mailbox/set isSubscribed (par utilisateur)                                                 | l                           |           | notFound                            | notFound                            |
| jmap.email.query              | dossier             | Email/query inMailbox lui                                                                  | r                           | l         | aucun identifiant                   | aucun identifiant                   |
| jmap.email.get                | dossier             | Email/get d’un courriel qui n’est que dans lui                                             | r                           | l         | notFound                            | notFound                            |
| jmap.email.blob               | dossier             | télécharger le blob d’un courriel qui n’est que dans lui                                   | r                           | l         | 404                                 | 404                                 |
| jmap.email.seen               | dossier             | Email/set keywords/$seen                                                                   | s                           | lr        | forbidden                           | forbidden                           |
| jmap.email.keyword            | dossier             | Email/set keywords/$flagged                                                                | w                           | lr        | forbidden                           | forbidden                           |
| jmap.email.add                | dossier             | Email/set mailboxIds l’ajoute                                                              | i                           | l         | forbidden                           | invalidProperties                   |
| jmap.email.remove             | dossier             | Email/set mailboxIds le retire                                                             | t et e                      | lr        | forbidden                           | forbidden                           |
| jmap.email.destroy            | dossier             | Email/set destroy d’un courriel qui n’est que dans lui                                     | t et e                      | lr        | forbidden                           | forbidden                           |
| jmap.email.import             | dossier             | Email/import dans lui                                                                      | i                           | l         | forbidden                           | invalidProperties                   |
| jmap.email.copy.from          | dossier             | Email/copy du compte du propriétaire vers le compte personnel                              | r                           | l         | notFound                            | notFound                            |
| jmap.email.copy.into          | dossier             | Email/copy du compte personnel vers lui                                                    | i                           | l         | forbidden                           | invalidProperties                   |
| jmap.mailbox.top              | compte (dossiers)   | Mailbox/set create avec parentId null (mayCreateTopLevelMailbox)                           | k                           |           | forbidden                           | accountNotFound                     |
| jmap.submission.as            | compte (envoi)      | EmailSubmission/set avec une Identity du compte du propriétaire                            | envoi as                    |           | forbiddenFrom                       | accountNotFound                     |
| jmap.submission.on-behalf     | compte (envoi)      | EmailSubmission/set ajoute Sender : la personne qui agit                                   | envoi on-behalf             |           | forbiddenFrom                       | accountNotFound                     |
| mcp.mail.read                 | dossier             | mail_search avec le compte du propriétaire                                                 | r                           | l         | aucun résultat                      | aucun résultat                      |
| mcp.mail.send-as              | compte (envoi)      | mail_send depuis l’adresse du propriétaire (portée mail:send)                              | envoi as                    |           | erreur d’outil forbiddenFrom        | erreur d’outil forbiddenFrom        |
| jmap.calendar.get             | calendrier          | Calendar/get le liste                                                                      | l                           |           | notFound                            | notFound                            |
| jmap.calendar.sharewith       | calendrier          | Calendar/set shareWith pour colleague avec mayReadItems                                    | a                           | lr        | forbidden                           | notFound                            |
| jmap.calendar.destroy         | calendrier          | Calendar/set destroy                                                                       | x                           | l         | forbidden                           | notFound                            |
| jmap.calendar.per-user        | calendrier          | Calendar/set color (par utilisateur)                                                       | l                           |           | notFound                            | notFound                            |
| jmap.event.get                | calendrier          | CalendarEvent/get                                                                          | r                           | l         | notFound                            | notFound                            |
| jmap.event.create             | calendrier          | CalendarEvent/set create dans lui                                                          | iwte                        | l         | forbidden                           | invalidProperties                   |
| jmap.event.update             | calendrier          | CalendarEvent/set title                                                                    | iwte                        | lr        | forbidden                           | forbidden                           |
| jmap.event.update-own         | calendrier          | CalendarEvent/set title d’un événement dont la personne qui agit est propriétaire          | 2                           | lr        | forbidden                           | forbidden                           |
| jmap.event.destroy            | calendrier          | CalendarEvent/set destroy                                                                  | iwte                        | lr        | forbidden                           | forbidden                           |
| jmap.event.per-user           | calendrier          | CalendarEvent/set alerts (par utilisateur)                                                 | s                           | lr        | forbidden                           | forbidden                           |
| jmap.event.rsvp               | calendrier          | CalendarEvent/set participationStatus du propriétaire                                      | 1                           | lr        | forbidden                           | forbidden                           |
| jmap.availability             | calendrier          | Principal/getAvailability du propriétaire compte ses événements                            | 0                           |           | aucune période occupée              | aucune période occupée              |
| jmap.calendar.create          | compte (calendrier) | Calendar/set create (mayCreateCalendar)                                                    | k                           |           | forbidden                           | accountNotFound                     |
| jmap.addressbook.get          | carnet d’adresses   | AddressBook/get le liste                                                                   | l                           |           | notFound                            | notFound                            |
| jmap.card.get                 | carnet d’adresses   | ContactCard/get                                                                            | r                           | l         | notFound                            | notFound                            |
| jmap.card.write               | carnet d’adresses   | ContactCard/set (modification)                                                             | iwte                        | lr        | forbidden                           | forbidden                           |
| jmap.addressbook.sharewith    | carnet d’adresses   | AddressBook/set shareWith                                                                  | a                           | lr        | forbidden                           | notFound                            |
| jmap.addressbook.destroy      | carnet d’adresses   | AddressBook/set destroy                                                                    | x                           | l         | forbidden                           | notFound                            |
| dav.home.list                 | calendrier          | PROPFIND de profondeur 1 sur la racine du propriétaire le liste                            | l                           |           | non listé                           | non listé                           |
| dav.collection.propfind       | calendrier          | PROPFIND de profondeur 0 sur lui                                                           | r                           | l         | 403 need-privileges                 | 404                                 |
| dav.object.get                | calendrier          | GET d’un événement                                                                         | r                           | l         | 403 need-privileges                 | 404                                 |
| dav.report                    | calendrier          | REPORT calendar-query / sync-collection                                                    | r                           | l         | 403 need-privileges                 | 404                                 |
| dav.put.new                   | calendrier          | PUT d’un nouvel événement (bind)                                                           | i                           | lr        | 403 need-privileges                 | 403 need-privileges                 |
| dav.put.update                | calendrier          | PUT d’un événement modifié (write-content)                                                 | w                           | lr        | 403 need-privileges                 | 403 need-privileges                 |
| dav.put.own                   | calendrier          | PUT d’un événement modifié que la personne qui agit organise (mayWriteOwn)                 | 2                           | lr        | 403 need-privileges                 | 403 need-privileges                 |
| dav.put.per-user              | calendrier          | PUT qui ne change que ses VALARM                                                           | s                           | lr        | 403 need-privileges                 | 403 need-privileges                 |
| dav.delete.object             | calendrier          | DELETE d’un événement (unbind)                                                             | t et e                      | lr        | 403 need-privileges                 | 403 need-privileges                 |
| dav.proppatch.per-user        | calendrier          | PROPPATCH displayname / calendar-color (par utilisateur)                                   | l                           |           | 404                                 | 404                                 |
| dav.proppatch.owner           | calendrier          | PROPPATCH calendar-description                                                             | x                           | l         | 403 need-privileges                 | 404                                 |
| dav.delete.collection         | calendrier          | DELETE sur l’URL du propriétaire                                                           | x                           | l         | 403 need-privileges                 | 404                                 |
| dav.acl.read                  | calendrier          | PROPFIND DAV:acl / DAV:invite                                                              | a                           | lr        | propriété 403                       | propriété 403                       |
| dav.share                     | calendrier          | POST share-resource (ou CS:share) qui accorde la lecture                                   | a                           | lr        | 403 need-privileges                 | 404                                 |
| dav.card.put                  | carnet d’adresses   | PUT d’une nouvelle vCard                                                                   | i                           | lr        | 403 need-privileges                 | 403 need-privileges                 |
| dav.card.get                  | carnet d’adresses   | GET d’une vCard                                                                            | r                           | l         | 403 need-privileges                 | 404                                 |
| dav.mkcalendar                | compte (calendrier) | MKCALENDAR dans la racine du propriétaire                                                  | k                           |           | 403 need-privileges                 | 404                                 |
| dav.inbox                     | compte (calendrier) | PROPFIND de la boîte d’ordonnancement du propriétaire                                      | r                           |           | 404                                 | 404                                 |
| dav.schedule.reply            | compte (calendrier) | PUT du PARTSTAT du propriétaire sur une invitation (REPLY avec SENT-BY)                    | 1                           |           | 403 need-privileges                 | 404                                 |
| dav.schedule.invite           | compte (calendrier) | PUT d’un événement que le propriétaire organise (REQUEST avec SENT-BY)                     | iw                          |           | 403 need-privileges                 | 404                                 |
| dav.freebusy                  | calendrier          | POST VFREEBUSY dans la boîte d’envoi, pour le propriétaire, compte ses événements          | 0                           |           | non compté                          | non compté                          |

Invariants que la suite vérifie en plus des lignes (un test chacun) :

1. Les droits du propriétaire sont `SUPPORTED_RIGHTS[kind]` et ne peuvent être modifiés ni par SETACL, ni par shareWith, ni par le partage DAV.
2. « Inconnu » et « inexistant » reçoivent des réponses identiques à l’octet près en IMAP (réponse `NO [NONEXISTENT]`), en JMAP (`notFound`) et en DAV (réponse
   404), y compris pour GETACL/MYRIGHTS sur des dossiers inconnus et pour des identifiants d’entités d’autres locataires.
3. `resolveGrantee` donne une seule réponse pour les identifiants inconnus, d’un autre locataire ou qui ne sont pas des cibles.
4. \Seen par utilisateur : B qui lit dans le compte de A laisse intact le nombre de non lus de A; en mode partagé, il le change. Les abonnements,
   les métadonnées /private, les propriétés par utilisateur des calendriers et les alertes ne fuient jamais d’une entité à l’autre.
5. POP3 ne montre que la boîte de réception de la personne; la réponse d’absence et les scripts Sieve d’un autre compte ne sont jamais accessibles.
6. Une entité partagée ne peut s’authentifier par aucun mécanisme.
7. L’IDLE/NOTIFY, la notification JMAP, la synchronisation DAV d’un bénéficiaire voient les changements du propriétaire sur les objets visibles et aucune donnée
   des objets invisibles.
8. Un octroi à un individu crée une ShareNotification (JMAP) pour lui; une révocation aussi.
9. La suppression d’une entité retire ses entrées partout (`forgetPrincipal`); son identifiant ne retrouve jamais l’accès.
   `deletePrincipal` supprime aussi son compte avec les partages qu’il a accordés; une conservation à des fins juridiques refuse d’abord.
10. Les messages qu’un bénéficiaire ajoute comptent dans le quota du propriétaire; une copie entre comptes ne stocke aucun nouveau blob.
11. Une administration qui définit des octrois par l’API d’administration ne peut toujours pas ouvrir les données du compte.
12. Retirer B d’un groupe révoque l’accès de B dans le délai `membership_ttl`, sans changement d’ACL.

## Configuration (toutes dans `store.ini [sharing]`) {#config-all-storeini-sharing}

| Clé                           | Défaut   | Signification                                                                        |
| ----------------------------- | -------- | ------------------------------------------------------------------------------------ |
| `enabled`                     | true     | false : aucun partage (compte propre seulement)                                      |
| `membership_ttl`              | 60       | secondes pendant lesquelles une session met en cache l’appartenance aux groupes      |
| `max_grants`                  | 100      | entrées par ACL d’objet (jmap-mail-sharing §3.5)                                     |
| `users_may_share_with_anyone` | false    | les utilisateurs peuvent accorder `anyone` (les administrations le peuvent toujours) |
| `freebusy`                    | `tenant` | `tenant` : le modèle de calendrier des nouveaux comptes est `anyone: 0`; `none`      |
| `directory_book`              | true     | le carnet d’adresses virtuel de l’entreprise                                         |

## Sources {#sources}

Lues pour cette conception (conception indépendante, 07 §10a.3) : draft-ietf-jmap-filenode-22 §6 (fichiers), RFC 4314, RFC 2086, RFC 2342, RFC 5258, RFC 5464, RFC 8620, RFC 8621,
RFC 9670, RFC 9610, draft-ietf-jmap-calendars-35, draft-ietf-jmap-mail-sharing-03, RFC 3744, RFC 6638, RFC 5545
(SENT-BY), RFC 5322 §3.6.2, draft-pot-webdav-resource-sharing-04, Apple CalendarServer caldav-proxy.txt et
caldav-sharing.txt (documents Apache-2.0). Aucun programme de serveur n’a été consulté.
