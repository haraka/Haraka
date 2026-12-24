---
sourceHash: "43276a754748"
sections:
  "files": "d4559d6515e2"
  "turn-it-on-or-off": "269cb59d541e"
  "mount-the-files": "e486759c14b6"
  "names": "49db21675907"
  "trash": "1a90125507b0"
  "sharing": "ca1b6504d404"
  "storage-and-quota": "bd3dc498d15b"
  "limits": "0ba1ef6c259b"
  "jmap-filenode-experimental": "d6bf59820e21"
  "backups-and-garbage-collection": "e779ba102159"
  "security": "a64eaf7cf511"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd3
---

# Fichiers {#files}

Chaque compte dispose d’un espace de fichiers privé : des dossiers et des fichiers, conservés sur le serveur à côté du
courriel. Vous y accédez de trois façons, et les trois montrent les mêmes fichiers :

- **WebDAV**, à l’adresse `https://<host>/dav/files/<account>/` : montez-le dans le Finder, dans l’Explorateur Windows
  ou avec `rclone`, ou ouvrez des fichiers directement depuis Office.
- **La messagerie Web** : la vue Fichiers permet de téléverser, de télécharger, de déplacer, de partager et de
  restaurer.
- **JMAP FileNode**, pour les programmes. C’est un projet de norme [expérimental](#jmap-filenode-experimental).

Fichiers n’est ni un client de synchronisation, ni un éditeur de documents, ni un service de liens de partage. Il n’y a
pas de liens publics, pas de versions de fichiers et pas de recherche dans le contenu des fichiers. Voir
[Limites](#limits).

L’interface WebDAV et JMAP, les codes d’erreur et les limites sont décrits dans la
[référence de Fichiers](../../reference/files.md) (en anglais).

## Activer ou désactiver {#turn-it-on-or-off}

Fichiers est activé par défaut. Désactivez-le là où il le faut :

| Portée       | Marche à suivre                                                                                                                                                                                                                                                                              |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tout         | `files.ini [main] enabled = false`. WebDAV, JMAP, la messagerie Web et MCP n’offrent alors aucun fichier. Les données restent.                                                                                                                                                               |
| Un protocole | `dav.ini [files] enabled = false` (WebDAV) ou `jmap.ini [files] enabled = false` (JMAP et la messagerie Web).                                                                                                                                                                                |
| Un domaine   | Interface d’administration → Domaines → le domaine → **Fichiers** : décochez **Stockage de fichiers pour les comptes de ce domaine**. Les comptes dont l’adresse principale est dans ce domaine n’ont alors plus de fichiers, quel que soit le protocole. Les fichiers déjà stockés restent. |

Toutes les clés sont décrites dans la [référence de configuration](../../reference/generated/config.md#filesini) (en anglais).

## Monter les fichiers {#mount-the-files}

Utilisez l’adresse courriel complète du compte comme nom d’utilisateur et un **mot de passe d’application** comme mot de
passe. Créez-en un dans l’interface d’administration, sous **Mon compte**, avec la portée `files` : il ouvre les
montages de fichiers et rien d’autre, de sorte qu’un lecteur enregistré sur un ordinateur ne peut pas lire le courriel.
Un mot de passe de portée `http`, ou sans portée, fonctionne aussi. Utilisez un mot de passe d’application par
ordinateur. Un compte protégé par TOTP ne peut pas utiliser son mot de passe habituel avec WebDAV, il en faut donc un.

Votre adresse est `https://<host>/dav/files/<account>/`. `<account>` est un identifiant que le serveur vous attribue.
**Mon compte**, dans l’interface d’administration (`https://<host>/admin/`), affiche l’adresse complète avec un bouton
de copie. L’adresse `https://<host>/dav/files/` fonctionne aussi : elle contient un seul dossier, nommé par cet
identifiant.

Le montage exige HTTPS. Windows et Office refusent un mot de passe sur HTTP simple, et le serveur fait de même, sauf
s’il s’exécute avec `allow_insecure` pour le développement.

### Finder (macOS) {#macos-finder}

1. Dans le Finder, choisissez **Aller → Se connecter au serveur** (⌘K).
2. Saisissez l’adresse et cliquez sur **Se connecter**.
3. Choisissez **Utilisateur enregistré**. Saisissez votre adresse courriel et le mot de passe d’application. Cochez
   **Mémoriser ce mot de passe dans mon trousseau** si vous voulez qu’il soit conservé.

Le lecteur apparaît dans la barre latérale, sous Emplacements. Le Finder affiche l’espace libre selon votre quota.

Le Finder écrit des fichiers `.DS_Store` et `._name` dans les dossiers qu’il ouvre. Le serveur les garde en mémoire,
hors de votre liste de fichiers, de votre quota et de la corbeille, et les oublie après une heure sans utilisation ou
au redémarrage; le Finder les écrit de nouveau. Pour empêcher le Finder d’écrire `.DS_Store` sur les lecteurs réseau,
exécutez `defaults write com.apple.desktopservices DSDontWriteNetworkStores true`.

### Windows {#windows}

1. Activez le service **WebClient** : Services → WebClient → Démarrer (réglez-le sur Automatique).
2. Ouvrez **Ce PC → Connecter un lecteur réseau**. Choisissez une lettre de lecteur.
3. Dans **Dossier**, saisissez l’adresse. Cochez **Se connecter à l’aide d’informations d’identification différentes**,
   puis cliquez sur **Terminer**.
4. Saisissez votre adresse courriel et le mot de passe d’application.

À partir d’une invite de commandes :

```
net use Z: https://mail.example.com/dav/files/<account>/ /user:you@example.com *
```

Windows limite ce que le service WebClient accepte. Ce sont des paramètres de Windows, non du serveur :

- Un fichier de plus de 50 000 000 d’octets ne se télécharge pas tant que vous n’avez pas augmenté
  `FileSizeLimitInBytes` (4 Go au plus) dans le registre, sous `HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters`.
  Redémarrez ensuite le service WebClient.
- Chaque requête doit se terminer en 60 secondes (`SendReceiveTimeoutInSec`), et un téléversement de plus de
  30 minutes échoue.
- Un dossier de plus d’un millier d’entrées environ peut ne pas s’afficher.
- Après une tentative échouée, Windows retient pendant 60 secondes que le serveur n’est pas WebDAV. Attendez, ou
  redémarrez le service.
- « Erreur système 67 » signifie que l’adresse est en HTTP simple. Utilisez HTTPS.

Microsoft Office ouvre un document du lecteur réseau pour le modifier, prend un verrou tant qu’il est ouvert et
l’enregistre de nouveau par WebDAV. Si une autre personne détient le verrou, Office ouvre le fichier en lecture seule.
Un verrou abandonné par la personne qui le détenait prend fin de lui-même après une heure au plus.

### iPhone et iPad {#iphone-and-ipad}

L’app Fichiers se connecte uniquement aux serveurs SMB. Elle ne peut donc pas monter WebDAV. Utilisez une application
compatible WebDAV (par exemple Documents, ou Cyberduck pour iOS) avec l’adresse, votre adresse courriel et un mot de passe
d’application. La vue Fichiers de la messagerie Web fonctionne dans Safari.

### rclone {#rclone}

```ini
[haraka]
type = webdav
url = https://mail.example.com/dav/files/<account>/
vendor = rclone
user = you@example.com
pass = <output of: rclone obscure APP-PASSWORD>
```

```
rclone ls haraka:
rclone sync ~/Documents haraka:Documents
rclone mount haraka: ~/haraka
```

`vendor = rclone` conserve les heures de modification des fichiers. Le serveur ne stocke aucune somme de contrôle, donc
`rclone sync` compare la taille et l’heure; `--checksum` ne fonctionne pas. Les noms qui ne diffèrent que par la casse
sont le même nom ici : la synchronisation d’une arborescence Linux qui contient à la fois `Foo` et `foo` échoue au
second.

### Autres clients {#other-clients}

Cyberduck et Mountain Duck fonctionnent avec la même adresse et les mêmes informations d’identification. Mountain Duck prend un verrou
à l’ouverture d’un fichier. Cyberduck ne peut pas enregistrer les métadonnées d’un fichier, car le serveur ne stocke
pas les propriétés mortes de WebDAV. `curl -T file URL --user
you@example.com` téléverse un fichier.

## Noms {#names}

Les noms suivent des règles que tous les clients peuvent respecter :

- Les noms sont uniques dans un dossier, sans égard à la casse : `Report.pdf` et `report.PDF` ne peuvent pas exister
  ensemble. La casse que vous avez saisie est conservée.
- Au plus 255 octets en UTF-8. Un chemin peut contenir au plus 1 024 octets et 32 niveaux de dossiers.
- Pas de `/`, pas de caractères de contrôle et aucun des caractères `< > : " \ | ? *`. Un nom ne doit pas se terminer
  par une espace ou un point.
- `Trash` et `Shared with me` sont réservés au premier niveau.
- Les noms sont stockés en Unicode sous leur forme composée (NFC). Le nom décomposé d’un Mac trouve le même fichier.

## Corbeille {#trash}

Supprimer dans la messagerie Web ou par WebDAV déplace le fichier ou le dossier vers le dossier **Corbeille** du premier
niveau. La corbeille garde en mémoire le dossier d’origine, de sorte que **Restaurer** y remet l’élément. Si ce dossier n’existe
plus, l’élément va au premier niveau et vous en êtes informé.

- La corbeille compte dans votre quota tant qu’elle n’est pas vidée.
- Les éléments de la corbeille plus anciens que `files.ini [trash] keep` (30 jours) sont supprimés définitivement par un
  balayage toutes les heures.
- Supprimer dans la corbeille, **Vider la corbeille** et **Supprimer définitivement** retirent les fichiers pour de bon.
- Les fichiers de verrouillage d’Office et les fichiers temporaires que des programmes créent puis abandonnent à chaque
  enregistrement (`~$*`, `.~lock.*#`, `*.tmp`, `*.swp`) sont supprimés définitivement, et non mis à la corbeille.
- Un fichier que vous remplacez en enregistrant par-dessus n’est pas conservé. Il n’y a pas de versions.

L’espace disque est libéré plus tard : les octets d’un fichier purgé sont retirés au prochain nettoyage des blobs
inutilisés (ramasse-miettes), qui s’exécute chaque jour (`store.ini [gc] interval`) ou sur demande avec
`haraka store gc`. Un blob est conservé pendant 48 heures après la dernière référence qui le désignait.

## Partage {#sharing}

Partagez un **dossier** avec une autre personne qui utilise ce serveur, dans la messagerie Web : ouvrez le menu du
dossier, choisissez **Partager**, puis choisissez une personne ou un groupe.

| Niveau                    | La personne peut                                          |
| ------------------------- | --------------------------------------------------------- |
| Peut consulter            | lister et lire                                            |
| Peut modifier             | aussi ajouter, renommer, déplacer, remplacer et supprimer |
| Peut modifier et partager | aussi partager le dossier plus loin                       |

- Le dossier et tout son contenu reçoivent l’accès. L’accès vient du dossier ou de n’importe quel dossier au-dessus de
  lui : déplacer un dossier dans un dossier partagé revient à le partager.
- Il n’y a pas de liens publics, et pas de partage avec des personnes d’autres serveurs.
- Une personne qui supprime quelque chose dans votre dossier partagé le déplace dans **votre** corbeille. Elle ne peut
  pas voir votre corbeille.
- La personne le voit sous **Partagé avec vous** dans la messagerie Web et peut le masquer. Avec WebDAV, un dossier de
  premier niveau nommé **Shared with me** liste chaque dossier partagé sous la forme `<folder> (<owner>)`.
- Le partage se règle dans la messagerie Web et avec JMAP. WebDAV ne fait que suivre ce qui est partagé.

## Stockage et quota {#storage-and-quota}

Les fichiers et le courriel partagent **un seul** quota, la limite de stockage du compte. La personne administratrice la définit sous
Comptes → le compte → Quota. Les calendriers et les contacts doivent tenir dans ce que le courriel et les fichiers
laissent.

- Les fichiers ne provoquent jamais de non-livraison de courriel. La livraison du courriel ignore l’espace que les fichiers
  utilisent.
- Un téléversement est refusé quand le courriel et les fichiers dépasseraient ensemble le quota. WebDAV répond
  `507 Insufficient Storage`; la messagerie Web indique qu’il n’y a pas assez d’espace de stockage.
- La corbeille compte. Videz-la pour libérer de l’espace.
- Sans quota défini, seul le disque limite un compte.

L’interface d’administration affiche l’utilisation de chaque compte à côté de son quota.

## Limites {#limits}

| Élément                             | Limite                                                              |
| ----------------------------------- | ------------------------------------------------------------------- |
| Taille d’un fichier                 | 2 Go par défaut; `files.ini [limits] max_file_size`, 5 Gio au plus. |
| Fichiers et dossiers dans un compte | 1 000 000 par défaut; `[limits] max_nodes`, 0 pour aucune limite.   |
| Entrées dans un dossier             | 100 000                                                             |
| Entrées dans une copie              | 10 000                                                              |

Un téléversement interrompu ne peut pas être repris. Si la connexion est coupée pendant un téléversement, rien n’est
stocké et l’ancien fichier reste.

Derrière un mandataire inverse, augmentez en conséquence la taille maximale du corps des requêtes et les délais
d’attente de lecture et d’envoi du mandataire, sinon les gros téléversements échouent au mandataire.

## JMAP FileNode (expérimental) {#jmap-filenode-experimental}

Le serveur offre `urn:ietf:params:jmap:filenode`, la capacité du
[projet de norme JMAP FileNode, révision 22](https://datatracker.ietf.org/doc/draft-ietf-jmap-filenode/). Ce projet n’est pas une
norme. Les noms, les propriétés et le comportement peuvent changer dans la prochaine version du projet, et le serveur suit ces changements. La
session liste aussi `https://harakamail.com/jmap/filenode-draft` avec `"revision": 22` et `"experimental": true`;
consultez cette entrée avant de vous appuyer sur un format d’échange.

Utilisez-le pour les programmes. La [référence](../../reference/files.md#jmap) (en anglais) liste ce qui est pris en
charge, ce que le serveur ajoute (`harakamail.com:trashedFrom`) et ce qu’il omet.

## Sauvegardes et nettoyage des blobs {#backups-and-garbage-collection}

Les octets des fichiers vivent dans le magasin de blobs et l’arborescence des dossiers dans les bases de données des
comptes, de sorte que la [sauvegarde](README.md#backups) habituelle couvre les fichiers.

## Sécurité {#security}

- Chaque téléchargement porte `Content-Disposition: attachment`, un `Content-Security-Policy` valant `default-src 'none';
sandbox` et `X-Content-Type-Options: nosniff`, avec WebDAV comme avec JMAP. Le serveur sert vos fichiers depuis la
  même adresse que la messagerie Web, si bien qu’un navigateur ne doit jamais les afficher comme une page.
- `/dav/files` n’accepte que l’authentification Basic (mots de passe d’application) et les jetons Bearer. Le témoin de la messagerie Web y
  est refusé.
- Un lecteur monté sur un ordinateur partagé garde le mot de passe d’application. Révoquez-le sous **Mon compte** si
  vous perdez l’ordinateur.
- Le type de média d’un fichier est celui que le client a envoyé. Le serveur n’analyse pas les fichiers.
- Sous une conservation à des fins juridiques, les fichiers supprimés restent sur le serveur sous forme de copies
  masquées : [référence](../../reference/files.md#legal-hold) (en anglais).
