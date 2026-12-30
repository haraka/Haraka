---
sourceHash: "648bca0eb123"
sections:
  "files-reference": "37a95570425a"
  "where-it-lives": "9c589a20d13f"
  "names-and-limits": "f46c5eaaaa6d"
  "rights": "97e20ab755dd"
  "errors": "517d9e0e1200"
  "webdav": "66c5dc43dec8"
  "jmap": "16488f086afa"
  "mcp": "48ef1428a970"
  "quota": "0e4cf7cc537c"
  "blob-lifetime-and-garbage-collection": "8351e25aadc0"
  "legal-hold": "2ce6791945ee"
  "backup": "c8adc1399a2f"
status: machine
translatedBy: agent
---

# Référence de Fichiers {#files-reference}

Le magasin de fichiers, son montage WebDAV, les méthodes JMAP FileNode et les limites qu’ils partagent. Le mode d’emploi se trouve dans le
[guide de Fichiers](../guide/files.md). Les droits et le partage en général sont traités dans [Partage](sharing.md).

## Où se trouve le code {#where-it-lives}

| Quoi                                                                                   | Où                                                                        |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Types, limites, règles de noms, ETag, en-têtes de téléchargement, forme de `files.ini` | `packages/kernel/suite/src/files/` (`#files`)                             |
| Tables, moteur, réserve de quota, ramasse-miettes, balayage                            | `packages/kernel/suite/src/store/`                                        |
| WebDAV (`/dav/files`)                                                                  | `packages/kernel/suite/src/dav/files/`                                    |
| JMAP FileNode                                                                          | `packages/kernel/suite/src/jmap/files/`                                   |
| Vue Fichiers de la messagerie Web                                                      | `packages/kernel/suite/src/webmail/`, `packages/kernel/suite/ui/webmail/` |
| Outils MCP                                                                             | `packages/kernel/suite/src/mcp/jmap/files.ts`                             |
| Lettres de droits et préréglages                                                       | `packages/kernel/haraka/src/core/rights.ts`                               |

Tous les protocoles appellent un seul `FileStore` : une règle s’applique donc de la même façon par WebDAV, JMAP, la messagerie Web et MCP.

Sources : RFC 4918, RFC 4331, RFC 9110, RFC 9530, RFC 8620, RFC 9404, RFC 9425, RFC 9670, RFC 4314,
draft-ietf-jmap-filenode-22, Microsoft MS-WDV et la documentation Microsoft sur WebClient, rclone et Go `x/net/webdav`
(MIT/BSD) ainsi que les notes sur le client sabre/dav (BSD).

## Noms et limites {#names-and-limits}

Une seule fonction `validateName` sert tous les protocoles.

| Règle                      | Valeur                                                                                                                                                                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unicité                    | Dans chaque dossier, sans égard à la casse (`foldName`). La casse saisie est conservée. JMAP : `caseInsensitiveNames: true`.                                                                                                                                   |
| Unicode                    | Stocké en NFC. JMAP refuse les autres formes; WebDAV normalise d’abord.                                                                                                                                                                                        |
| Longueur du nom            | 255 octets UTF-8 (`MAX_NAME_BYTES`)                                                                                                                                                                                                                            |
| Interdit                   | `/`, NUL, caractères de contrôle (C0, DEL, C1), demi-codets isolés, U+FFFE, U+FFFF, `< > : " \ \| ? *`, les noms `.` et `..`, une espace ou un point à la fin                                                                                                  |
| Réservés au premier niveau | `Trash`, `Shared with me`                                                                                                                                                                                                                                      |
| Profondeur                 | 32 niveaux (`MAX_DEPTH`); un nœud de premier niveau est au niveau 1                                                                                                                                                                                            |
| Chemin                     | 1 024 octets (`MAX_PATH_BYTES`)                                                                                                                                                                                                                                |
| Entrées par dossier        | 100 000 (`MAX_CHILDREN`)                                                                                                                                                                                                                                       |
| Nœuds dans une copie       | 10 000 (`MAX_SUBTREE_NODES`)                                                                                                                                                                                                                                   |
| Nœuds par compte           | `files.ini [limits] max_nodes`, 1 000 000 par défaut                                                                                                                                                                                                           |
| Taille d’un fichier        | `files.ini [limits] max_file_size`, 2 Go par défaut, 5 Gio au plus (`MAX_FILE_SIZE_CEILING`)                                                                                                                                                                   |
| Verrous par compte         | 1 000 (`MAX_LOCKS_PER_ACCOUNT`)                                                                                                                                                                                                                                |
| Balayage d’une requête     | 10 000 lignes (`QUERY_MAX_ROWS`)                                                                                                                                                                                                                               |
| Noms de débris             | `.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`, `~$*`, `.~lock.*#`, `*.tmp`, `*.swp` (`isTransientName`) : supprimés définitivement, non mis à la corbeille                                                                                                    |
| Noms parasites             | `._*` et `.DS_Store`, `Thumbs.db`, `desktop.ini`, `.Spotlight-V100`, `.Trashes`, `.fseventsd`, `.TemporaryItems`, `.apdisk`, `.metadata_never_index`, comparés comme des noms (`isScratchName`) : WebDAV les tient hors de l’arborescence, voir Noms parasites |

Les clés de configuration de `files.ini`, de `dav.ini [files]` et de `jmap.ini [files]` figurent dans la
[référence de configuration générée](../../reference/generated/config.md#filesini) (en anglais).

## Droits {#rights}

Un dossier porte des droits sous forme de lettres RFC 4314. Un fichier n’en a pas en propre : il utilise ceux de son dossier parent. Les droits sur un dossier sont
l’union des entrées qui le visent et de celles de chaque dossier au-dessus de lui, calculée au moment de la vérification d’une requête. Déplacer un dossier
change d’un coup les droits de toute sa sous-arborescence. Le propriétaire détient toujours toutes les lettres.

| Lettre | Permet                                                                            | JMAP `FileNodeRights`    | Privilège WebDAV                            |
| ------ | --------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------- |
| `l`    | lister le dossier et voir ses enfants                                             | fait partie de `mayRead` | lecture (noms)                              |
| `r`    | lire le contenu et les propriétés                                                 | `mayRead` (`lr`)         | `DAV:read`                                  |
| `w`    | remplacer le contenu, changer le type de média et les heures, prendre des verrous | `mayModifyContent`       | `DAV:write-content`, `DAV:write-properties` |
| `i`    | ajouter des enfants; copier ou déplacer vers le dossier                           | `mayAddChildren`         | `DAV:bind`                                  |
| `x`    | renommer, déplacer hors du dossier, supprimer                                     | `mayRename`, `mayDelete` | `DAV:unbind`                                |
| `a`    | lire et modifier la liste de contrôle d’accès (ACL)                               | `mayShare`               | `DAV:read-acl`, `DAV:write-acl`             |

Préréglages : lecture `lr`, écriture `lrwix`, gestion `lrwixa`. `mayRename` et `mayDelete` partagent `x` : un client qui leur donne
des valeurs différentes reçoit `invalidProperties`.

| Opération                                                                                            | Exige                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Voir qu’un nœud existe                                                                               | l’une des lettres `l r i x a` sur le nœud (dossier) ou sur son parent (fichier); ou le nœud est un ascendant d’un dossier partagé avec la personne qui agit |
| Lister un dossier                                                                                    | `l`                                                                                                                                                         |
| Lire le contenu                                                                                      | `r`                                                                                                                                                         |
| Créer dans un dossier; copier ou déplacer vers un dossier                                            | `i` sur le dossier cible                                                                                                                                    |
| Remplacer le contenu, changer le type de média ou les heures; verrouiller, renouveler, déverrouiller | `w`                                                                                                                                                         |
| Renommer ou déplacer hors du dossier                                                                 | `x` sur le nœud (fichier : sur son parent), plus `r` sur le nœud et `i` sur la cible                                                                        |
| Supprimer                                                                                            | `x`. Pour toute personne autre que le propriétaire, le nœud est déplacé vers la corbeille **du propriétaire**                                               |
| Copier                                                                                               | `r` sur la source, `i` sur la cible                                                                                                                         |
| Lire ou modifier l’ACL d’un dossier                                                                  | `a`                                                                                                                                                         |
| Détruire définitivement, restaurer, vider la corbeille                                               | propriétaire seulement                                                                                                                                      |

Un ascendant qui n’est visible que parce qu’un dossier situé sous lui est partagé est renvoyé sans propriétés de contenu. Un nœud
que la personne qui agit ne peut pas voir reçoit la même réponse qu’un nœud inexistant, dans tous les protocoles.

Le partage se limite aux dossiers et aux utilisateurs de ce serveur. Il n’y a pas de liens publics. La suppression faite par une personne bénéficiaire du partage est une destruction du point de vue de cette personne : le nœud
disparaît de sa vue et se retrouve dans la corbeille du propriétaire. Les utilisateurs partagent avec `ShareKind` `files`; la
[référence du partage](sharing.md) décrit le modèle.

## Erreurs {#errors}

| Code du magasin                                       | WebDAV                                                      | JMAP `FileNode/set`                                        |
| ----------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------- |
| `FILES_NO_NODE`                                       | 404                                                         | `notFound`; `invalidProperties` pour un `parentId` inconnu |
| `FILES_NO_PERMISSION`                                 | 403 avec `DAV:need-privileges`                              | `forbidden`                                                |
| `FILES_EXISTS`                                        | 412 avec `Overwrite: F`; 405 pour MKCOL sur un nom existant | `alreadyExists` avec `existingId`                          |
| `FILES_NOT_DIRECTORY`, `FILES_IS_DIRECTORY`           | 409 / 405                                                   | `invalidProperties`                                        |
| `FILES_HAS_CHILDREN`                                  | non utilisé : DELETE est récursif                           | `nodeHasChildren`                                          |
| `FILES_CYCLE`, `FILES_NAME_INVALID`, `FILES_TOO_DEEP` | 403 / 409                                                   | `invalidProperties`                                        |
| `FILES_ROLE`                                          | 403                                                         | `forbidden` ou `alreadyExists`                             |
| `FILES_TOO_MANY`                                      | 507                                                         | `limit`                                                    |
| `FILES_TOO_BIG`                                       | 413                                                         | `tooLarge`                                                 |
| `FILES_OVER_QUOTA`                                    | 507 avec `DAV:quota-not-exceeded`                           | `overQuota`                                                |
| `FILES_PRECONDITION`                                  | 412                                                         | `stateMismatch`                                            |
| `FILES_LOCKED`                                        | 423                                                         | `forbidden`                                                |
| `FILES_NO_LOCK`                                       | 412                                                         | non utilisé                                                |
| `FILES_BLOB_MISSING`                                  | 500                                                         | `blobNotFound`                                             |
| `FILES_DIGEST`                                        | 400                                                         | 400 pour une écriture directe                              |
| `FILES_EXPIRED`                                       | 403 avec `DAV:valid-sync-token`                             | `cannotCalculateChanges`                                   |
| `FILES_BUSY`                                          | 503 avec `Retry-After: 1`                                   | `serverUnavailable`                                        |
| `FILES_UNAVAILABLE`                                   | 503 avec `Retry-After: 30`                                  | `serverUnavailable`                                        |
| `FILES_CORRUPT`                                       | 500                                                         | `serverUnavailable`                                        |

Un nœud que la personne qui agit ne peut pas voir reçoit 404 en WebDAV et `notFound` en JMAP, avec le même texte qu’un nœud inexistant.

## WebDAV {#webdav}

Montage : `/dav/files/<account>/`, à côté du montage CalDAV et CardDAV `/dav/`. `<account>` est l’identifiant du compte dans le magasin.
`/dav/files/` lui-même est une collection en lecture seule qui liste les comptes que l’utilisateur peut ouvrir.

| Disposition                                                | Signification                                                                                                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `/dav/files/<account>/`                                    | la racine du compte                                                                                                                         |
| `/dav/files/<account>/Trash/`                              | la corbeille, un vrai dossier de premier niveau                                                                                             |
| `/dav/files/<account>/Shared with me/<folder> (<owner>)/…` | un dossier qu’un autre utilisateur a partagé, exécuté dans le compte du propriétaire avec les droits de la personne bénéficiaire du partage |

**Authentification.** Basic (le mot de passe du compte, ou un mot de passe d’application de portée `files`, `http` ou sans portée) et Bearer. Une session
par témoin reçoit 403 pour toute méthode sauf OPTIONS. Il n’y a pas de CORS. Basic exige TLS ou un pair en boucle locale. Le défi 401 indique le domaine d’authentification (realm) et
`charset="UTF-8"`. Les mots de passe erronés partagent la limitation des autres connexions HTTP.

**Classe.** `DAV: 1, 2, 3`, `MS-Author-Via: DAV`. OPTIONS reçoit une réponse avant l’authentification et ne révèle pas si un
chemin existe.

| Méthode          | Comportement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROPFIND`       | Profondeur `0` ou `1`. Profondeur `infinity` ou absente sur un dossier : 403 `DAV:propfind-finite-depth`. Une liste est coupée à `max_propfind_members` avec une entrée 507.                                                                                                                                                                                                                                                                                                                                                                                  |
| `PROPPATCH`      | Seulement les propriétés d’heure de Windows : `Win32CreationTime` et `Win32LastModifiedTime` sont stockées; `Win32LastAccessTime` et `Win32FileAttributes` sont acceptées puis abandonnées. Toute autre propriété : 403 `DAV:cannot-modify-protected-property`.                                                                                                                                                                                                                                                                                               |
| `GET`, `HEAD`    | Fichiers : `Content-Length`, `ETag`, `Last-Modified`, un seul `Range` (206, 416), `If-Range`, requêtes conditionnelles. Dossiers : 200 et une courte réponse lisible.                                                                                                                                                                                                                                                                                                                                                                                         |
| `PUT`            | Écrit en flux dans le magasin de blobs, puis valide le nœud en une seule étape. Un téléversement interrompu ou trop gros ne stocke rien et l’ancien contenu reste. 201 pour un nouveau fichier, 204 pour un fichier remplacé, avec `ETag`. `If-Match` et `If-None-Match` s’appliquent à la validation. Un parent inexistant : 409. `Content-Range` : 400. `Content-Encoding` autre que `identity` : 415. `Repr-Digest` ou `Content-Digest` avec `sha-256` est vérifié. `X-OC-Mtime` fixe l’heure de modification et reçoit la réponse `X-OC-Mtime: accepted`. |
| `MKCOL`          | 201. Un nom existant : 405. Un parent inexistant : 409. Un corps : 415.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `DELETE`         | Déplace vers la corbeille (204). Dans la corbeille, détruit. Les noms de débris sont détruits. Un descendant verrouillé, ou que l’utilisateur n’a pas le droit de supprimer, donne un 207 qui le nomme, et rien n’est supprimé.                                                                                                                                                                                                                                                                                                                               |
| `COPY`, `MOVE`   | `Destination` doit être sur le même hôte sous `/dav/files/` (sinon 502). `Overwrite` `T` ou `F`. COPY : profondeur `infinity` ou `0`. Une seule validation pour toute l’arborescence : tout ou rien. Les blobs sont partagés, donc une copie ne déplace aucun octet. MOVE dans un compte conserve l’identifiant du nœud et l’ETag. La corbeille, les racines de compte et les racines de montage ne peuvent être ni déplacées ni supprimées.                                                                                                                  |
| `LOCK`, `UNLOCK` | Verrous d’écriture exclusifs seulement; une demande de verrou partagé reçoit 501. Un LOCK sur un nom inconnu crée un fichier vide (201). Profondeur `0` ou `infinity`.                                                                                                                                                                                                                                                                                                                                                                                        |
| `REPORT`         | `sync-collection` seulement (RFC 6578), niveau 1, profondeur 0 : les changements sous un dossier depuis un jeton de synchronisation. Un jeton inconnu ou expiré : 403 `DAV:valid-sync-token`. Une longue réponse se termine par l’élément 507.                                                                                                                                                                                                                                                                                                                |

Les autres méthodes (`POST`, `PATCH`, `SEARCH`, `MKCALENDAR`) : 405 avec `Allow`.

**Propriétés.** Toutes les propriétés vives sont en lecture seule, sauf les heures Windows ci-dessus. Il n’y a pas de propriétés mortes.

| Propriété                                                    | Valeur                                                                                         |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `resourcetype`, `displayname`                                | les dossiers ont `collection`                                                                  |
| `getcontentlength`, `getcontenttype`, `getetag`              | fichiers; l’ETag est `"<blobId>"`, fort. Les dossiers n’en ont pas                             |
| `getlastmodified`                                            | le `modified` du nœud, toujours en GMT, en secondes entières                                   |
| `creationdate`                                               | RFC 3339, quand elle est connue                                                                |
| `supportedlock`, `lockdiscovery`                             | écriture exclusive                                                                             |
| `quota-used-bytes`, `quota-available-bytes`                  | la réserve du compte : la même sur chaque ressource. `available` est omis sans limite de quota |
| `current-user-privilege-set`                                 | selon les droits de l’utilisateur                                                              |
| `iscollection`, `Win32CreationTime`, `Win32LastModifiedTime` | pour les clients Microsoft                                                                     |
| `sync-token`, `supported-report-set`                         | dossiers seulement; absentes de `allprop`                                                      |

Les propriétés non prises en charge (Apple, ownCloud, Nextcloud, `sha1hex` de Fastmail, `Win32LastAccessTime`) reçoivent 404 dans un 207.

**Verrous.** Un verrou appartient à l’utilisateur qui l’a pris et vaut pour toutes ses sessions. Les jetons ont la forme
`urn:uuid:<v4>`. Les verrous sont stockés : un redémarrage les conserve. Le délai est celui demandé, au plus `dav.ini [files] lock_timeout` (1 heure par défaut, aussi le délai par défaut). Une écriture sur un nœud verrouillé par JMAP, la messagerie Web ou MCP réussit seulement pour le propriétaire du verrou;
les autres reçoivent `forbidden`. Une requête qui exige un jeton et n’en fournit pas reçoit 423 `DAV:lock-token-submitted`.

**Noms parasites.** Le Finder et Windows écrivent du fouillis dans chaque dossier qu’ils ouvrent. Par WebDAV, un nom parasite (tableau
ci-dessus) qui n’est pas un vrai nœud vit dans une zone en mémoire. PUT, GET, HEAD, PROPFIND, PROPPATCH des heures Windows,
DELETE, MKCOL, COPY, MOVE, LOCK et UNLOCK s’y appliquent comme à un fichier ou à un dossier; un dossier parasite contient des entrées parasites.
La liste du vrai dossier montre ces entrées, mais REPORT `sync-collection`, JMAP, la messagerie Web, MCP, le quota, la corbeille,
le journal des modifications et le stockage de blobs ne les voient jamais. Une entrée appartient à l’utilisateur qui l’a écrite, dans le dossier où il l’a
écrite : le propriétaire d’un dossier partagé ne voit pas les entrées d’une personne invitée. Toutes les vérifications d’une vraie requête s’exécutent d’abord. Voir une
entrée exige `l` sur le dossier et en modifier une exige `i`. Un vrai nœud de même nom l’emporte, donc aucune migration n’est nécessaire;
`~$*`, `.~lock.*#`, `*.tmp` et `*.swp` restent de vrais fichiers. COPY ou MOVE entre un nom parasite et un vrai nom donne 403
`h:scratch-name`. Un verrou parasite est un enregistrement avec un jeton et un délai que rien n’applique : les écritures n’ont donc pas besoin d’en-tête `If`,
et un nouveau LOCK remplace l’ancien.

Les bornes sont des constantes : 1 Mio par entrée, 4 Mio et 256 entrées par utilisateur, 64 Mio et 4 096 entrées pour tous les utilisateurs. L’entrée la moins
récemment utilisée part en premier. Une entrée expire une heure après sa dernière utilisation. Un PUT qui dépasse une borne répond tout de même 201 ou 204
et abandonne l’entrée : un GET ultérieur donne 404. La zone vit dans un seul processus : après un redémarrage, ou sur un autre nœud, elle est vide.

**Téléchargements.** Chaque GET envoie `Content-Disposition: attachment`, `Content-Security-Policy: default-src 'none'; sandbox`,
`X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: private, no-cache` et
`Accept-Ranges: bytes`. Les téléchargements JMAP envoient les mêmes en-têtes à partir de la même fonction (`downloadHeaders`).

**Limites.** La taille de corps du montage est `files.ini [limits] max_file_size`. Le point d’écoute n’impose aucun délai de requête à cet égard, et `http.ini body_idle_timeout` abandonne un téléversement bloqué. Un utilisateur exécute au plus `max_concurrent_transfers` téléversements à la fois (503 avec `Retry-After`). Un `Expect: 100-continue` ne reçoit de réponse qu’une fois l’authentification, les droits et le quota vérifiés.

**Conditions dans les corps d’erreur.** `DAV:propfind-finite-depth`, `DAV:lock-token-submitted`, `DAV:lock-token-matches-request-uri`,
`DAV:no-conflicting-lock`, `DAV:cannot-modify-protected-property`, `DAV:quota-not-exceeded`, `DAV:need-privileges`,
`DAV:valid-sync-token`, `DAV:number-of-matches-within-limits`, et, dans l’espace de noms `https://harakamail.com/ns/files`,
`invalid-name`, `path-too-long`, `scratch-name`, `too-many-nodes` et `too-many-locks`.

**Non pris en charge.** Les propriétés mortes, les verrous partagés, les autres rapports, les méthodes ACL de la RFC 3744, `/.well-known/webdav` et
les changements de partage (faits dans JMAP ou la messagerie Web). Un utilisateur dont le domaine a désactivé Fichiers reçoit 403.

## JMAP {#jmap}

Capacité `urn:ietf:params:jmap:filenode`, tirée de [draft-ietf-jmap-filenode-22](https://datatracker.ietf.org/doc/draft-ietf-jmap-filenode/).
Le projet n’est pas définitif. Le serveur le déclare expérimental au moyen d’une seconde capacité de session,
`https://harakamail.com/jmap/filenode-draft`, dont la valeur est `{ "draft": "draft-ietf-jmap-filenode", "revision": 22,
"experimental": true }`. Un changement de format d’échange dans un projet ultérieur est aussi un changement ici.

La capacité figure dans la session et dans les `accountCapabilities` de chaque compte où l’utilisateur détient un droit sur les fichiers,
sauf si `files.ini`, `jmap.ini [files] enabled` ou le commutateur **Fichiers** du domaine la désactive. Valeurs du compte :

| Propriété                       | Valeur                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `maxFileNodeDepth`              | 32                                                                                                    |
| `maxSizeFileNodeName`           | 255                                                                                                   |
| `forbiddenNameChars`            | `<>:"\|?*` (les règles de noms ci-dessus refusent aussi `/` et les caractères de contrôle)            |
| `supportedNodeTypes`            | `Directory`, `File`                                                                                   |
| `fileNodeQuerySortOptions`      | `id`, `name`, `tree`, `nodeType`, `size`, `mediaType`, `created`, `modified`                          |
| `mayCreateTopLevelFileNode`     | `true` dans le compte de l’utilisateur; pour un compte partagé, seulement avec le droit sur la racine |
| `caseInsensitiveNames`          | `true`                                                                                                |
| `webWriteUrlTemplate`           | `<origin>/jmap/files/write/{id}`                                                                      |
| `webUrlTemplate`, `webTrashUrl` | `null`                                                                                                |

Méthodes : `FileNode/get`, `/changes`, `/set`, `/copy`, `/query`, `/queryChanges`. Filtres de requête : `isTopLevel`, `parentId`, `ancestorId`, `descendantId`, `nodeType`, `role`, `hasAnyRole`, `blobId`,
`isExecutable`, `createdBefore` et `createdAfter` (et de même pour `modified` et `accessed`), `minSize`, `maxSize`,
`name`, `nameMatch`, `mediaType`, `mediaTypeMatch` et `text`; tri selon les propriétés ci-dessus. Une requête qui nomme
`ancestorId` ou `descendantId` n’a pas de `/queryChanges`. La chaîne d’état est `f<token>`. Le `/changes` d’une personne bénéficiaire du partage peut répondre `cannotCalculateChanges`.
`FileNode/set` et `/copy` acceptent `onExists` (`null`, `"rename"` ou `"replace"`) et `onDestroyRemoveChildren`.

**Corbeille.** Le projet ne prévoit pas de suppression. Le serveur garde un seul dossier de premier niveau de rôle `trash`; on ne peut ni le renommer,
ni le déplacer, ni le détruire, et aucun client ne définit de rôle. Pour supprimer, déplacez un nœud dedans. La propriété propre au fournisseur
`harakamail.com:trashedFrom` (`{ parentId, name, at }`) consigne l’origine d’un nœud et n’est renvoyée que si elle est nommée dans
`properties`. Pour restaurer, mettez `harakamail.com:trashedFrom` à `null` : le nœud retourne dans son dossier d’origine, ou au
premier niveau si ce dossier n’existe plus, et la réponse porte alors `harakamail.com:restoredToTopLevel: true`. Sortir le
nœud de la corbeille avec un simple `parentId` fonctionne aussi. Le balayage de la corbeille détruit les entrées plus anciennes que
`files.ini [trash] keep`.

**Blobs.** Le contenu entre par `POST /jmap/upload/<accountId>/` (jusqu’à `max_size_upload`) ou directement par
`PUT /jmap/files/write/{id}` (jusqu’à `max_file_size`; un mot de passe d’application de portée `files` y fonctionne). L’écriture directe accepte `If-Match` avec l’identifiant de blob du fichier, et
`Repr-Digest: sha-256` vérifié par rapport à l’identifiant de blob. Téléchargements : `GET /jmap/download/<accountId>/<blobId>/<name>`, avec
`Range`, `If-Range` et `HEAD`; les en-têtes sont ceux de WebDAV. Un `blobId` que désigne un nœud reste valide tant que le
nœud existe. Un téléversement qu’aucun nœud ne référence est retiré après 24 heures.

**Quota** (RFC 9425). Deux objets par compte : `storage` (`octets`, la réserve du courriel et des fichiers;
`types` `Email` et `FileNode`) et `filenodes` (`count`, les nœuds actifs par rapport à `max_nodes`). L’état de `Quota` change
aussi quand un fichier change. Une écriture qui dépasserait l’un ou l’autre donne `overQuota`; une écriture directe répond 507.

**Partage.** `shareWith`, `myRights` et `isSubscribed` se trouvent sur les dossiers. Un accès accordé directement à un utilisateur l’abonne;
un accès accordé à un groupe ou à `anyone` ne l’abonne pas. `shareWith` vaut `{}` pour un dossier que personne ne partage, et null là où l’utilisateur
n’a pas le droit de le lire. Une notification de partage a `objectType` `FileNode`. Le compte du propriétaire apparaît dans la session de la personne bénéficiaire du partage
avec `mayCreateTopLevelFileNode: false`.

**Notifications poussées.** Un changement de fichier parvient aux abonnés EventSource et WebSocket sous la forme d’un changement d’état `FileNode`.

**Non pris en charge.** `SymLink` (`invalidProperties`), le filtre `body` (`unsupportedFilter`), `metadata`,
`privateMetadata` et `xattr`, les écritures `PATCH` (415), la construction et l’extraction d’archives, `blob2` et
`urn:ietf:params:jmap:conditional`.

## MCP {#mcp}

Outils `files_list`, `files_get`, `files_read` (portée `files:read`), `files_write` et `files_trash` (portée `files:write`) :
[Assistants IA](../guide/ai-assistants.md) et [modèle de menaces MCP](mcp-threat-model.md).

## Quota {#quota}

Les fichiers et le courriel partagent le `quota.storage` du compte (la limite de stockage de l’annuaire). L’espace utilisé est la somme des octets du courriel et des
lignes de fichiers actives (corbeille comprise; les lignes retenues par une conservation à des fins juridiques ou en attente de purge ne sont pas comptées). Les calendriers et
les contacts sont limités à ce que la limite laisse après les deux.

- La livraison du courriel ignore le compteur de fichiers : les fichiers ne causent donc jamais de message de non-livraison.
- Une écriture de fichier est refusée quand le courriel et les fichiers ensemble dépasseraient la limite, dans la même transaction qui l’écrit. La couche HTTP refuse aussi tôt, d’après `Content-Length`.
- `max_nodes` est vérifié dans la même transaction.
- Sans limite de quota, aucune vérification d’espace ne s’applique.
- L’API d’administration rapporte un compte à `GET /api/v1/store/usage/<principal id>` : `used`, `limit`, `mail`
  (`bytes`, `messages`), `files` (`bytes`, `nodes`) et `maxNodes`.

## Durée de vie des blobs et ramasse-miettes {#blob-lifetime-and-garbage-collection}

Les fichiers de l’arborescence sont des blobs du magasin de blobs partagé, nommés d’après leur empreinte SHA-256. Deux nœuds de même contenu
partagent un seul blob, et une copie ajoute une ligne, non des octets.

| Événement                                       | Ligne                    | Blob                                                                           |
| ----------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------ |
| Déplacement vers la corbeille, restauration     | déplacée                 | conservé                                                                       |
| Remplacement                                    | même ligne, nouveau blob | l’ancien blob n’est plus référencé                                             |
| Copie                                           | nouvelle ligne           | partagé                                                                        |
| Purge (expiration de la corbeille, destruction) | ligne supprimée          | non référencé; retiré par un ramasse-miettes ultérieur après le délai de grâce |

Le ramasse-miettes considère comme référencé tout blob nommé par un message ou par une ligne de fichier dans n’importe quel état (actif, à la corbeille, en attente de
purge, retenu). Un blob est conservé 48 heures après son stockage, soit plus que la durée de vie de 24 heures d’un
téléversement JMAP.

Le ramasse-miettes s’exécute une fois par installation, à chaque `store.ini [gc] interval` (chaque jour par défaut; `0` le désactive), et sur
demande avec `haraka store gc [--dry-run]`. Le balayage de la corbeille s’exécute à chaque `files.ini [trash] sweep_interval`. Leurs dernières
exécutions figurent à `GET /api/v1/store/maintenance`; l’interface d’administration les affiche sur le tableau de bord et compte comme une tâche à faire un travail qui a échoué ou
qui n’a pas réussi depuis trois intervalles.

## Conservation à des fins juridiques {#legal-hold}

Les fichiers ne sont pas retirés par des politiques d’ancienneté. Le seul retrait automatique est le balayage de la corbeille.

Sur un compte soumis à une conservation à des fins juridiques, les voies de retrait gardent le fichier sous forme de ligne masquée au lieu de le supprimer :

- La destruction d’un fichier, l’expiration de la corbeille et le balayage de purge marquent la ligne comme retenue. Tous les protocoles la masquent, elle ne
  compte plus dans le quota et son blob reste référencé.
- Le remplacement du contenu d’un fichier conserve d’abord une ligne masquée avec l’ancien contenu et les anciennes heures.
- Les déplacements vers la corbeille, les renommages et les déplacements ne détruisent rien et n’exigent aucune action.
- `deleteAccount` est refusé pour un compte retenu.
- Quand une conservation est levée, le balayage suivant supprime les lignes masquées.

Hors de cette version : lister, exporter et lever la conservation de fichiers retenus un par un, une entrée de vérification à leur sujet, `haraka store export`
pour les fichiers (il couvre le courriel, les calendriers et les contacts) et les politiques d’ancienneté pour les fichiers.

## Sauvegarde {#backup}

L’arborescence, les droits, les verrous et les compteurs sont des tables dans la base de données de chaque compte; les octets sont dans le magasin de blobs. La
[procédure de sauvegarde](../guide/README.md#backups) n’exige aucune étape supplémentaire. Un verrou restauré expire de lui-même.
