---
sourceHash: "2db0a65a0eed"
sections:
  "haraka-v4-user-guide": "232c0773e51c"
  "install": "7fff35a86a31"
  "ports": "8700220df758"
  "setting-up-dns": "e7348cd3b942"
  "domains-and-users": "71b4378d2dce"
  "mail-clients": "fe921737e3f4"
  "calendars-and-contacts": "c6dd2e824a0a"
  "files": "358e8ff5575d"
  "webmail": "6ff1d2d9421d"
  "masked-addresses": "515d9b33e39a"
  "booking-pages": "fbc17bb098f1"
  "video-calls-in-bookings-and-meetings": "98a24f88f890"
  "serve-a-website-from-haraka": "b20df3a8dcca"
  "filters": "f6ee5708f5ed"
  "bounces-and-auto-replies": "b230e94773c7"
  "ai-assistants-mcp": "aba1823c8dcc"
  "milters-policy-servers-and-scanners": "bd821bd2d5c7"
  "admin": "c2500e1091ae"
  "durability-fsync": "fd617f6f7aa1"
  "backups": "d46576c53577"
  "cluster": "55e91d77de32"
  "migrating-from-another-server": "01f740a11b6d"
  "upgrading-from-haraka-v3": "0a4769b08e26"
status: reviewed
translatedBy: agent
reviewedBy: agent-review-rd2
---

# Guide de l’utilisateur de Haraka v4 {#haraka-v4-user-guide}

Haraka v4 est un serveur unique pour un domaine de courriel : SMTP en entrée et en sortie, IMAP, POP3, JMAP, ManageSieve, une messagerie Web à `/webmail` et une interface d’administration à `/admin`. Les guides pas à pas commencent par [Un serveur de courriel en 15 minutes](start/mail-server.md).

## Installation {#install}

### Depuis npm {#from-npm}

Node 24.22 ou plus récent. La façon de l’obtenir, l’installation et l’unité systemd sont décrites dans [Un serveur de courriel en 15 minutes](start/mail-server.md#install).

`haraka-suite` est le serveur complet : chaque commande `npx haraka …` de ce guide s’écrit ici `haraka-suite …`. `npm i -g haraka` installe seulement le serveur de courriel (SMTP en entrée et en sortie, les modules d’extension v3) sous la commande `haraka`; si haraka-suite est aussi installé globalement, `haraka` exécute lui aussi le serveur complet. Dans un projet, `npm i haraka-suite` donne `npx haraka`.

### Quickstart

Un essai à partir d’un clone de [haraka/Haraka](https://github.com/haraka/Haraka), branche `v4`, avec votre propre compte utilisateur : quickstart écrit l’installation dans `.work/trial` du clone et ajoute 10 000 à chaque port (SMTP sur 10025, soumission sur 10587, l’interface Web sur 10443, le tout sur 127.0.0.1). Il n’exige donc aucun accès root.

```sh
git clone -b v4 https://github.com/haraka/Haraka.git && cd Haraka
npm ci
npm run quickstart -- example.com --dir .work/trial --port-offset 10000
npx haraka -c .work/trial
```

Une vraie installation (son propre utilisateur, `/srv/haraka`, les ports standard) suit [Un serveur de courriel en 15 minutes](start/mail-server.md). Une unité systemd lance le même binaire `haraka` : `ExecStart=/usr/bin/node <checkout>/node_modules/.bin/haraka -c /srv/haraka` avec `WorkingDirectory=<checkout>`. `packages/kernel/haraka/src/cli.ts` est le serveur de courriel sans la suite et refuse une installation de la suite.

Quickstart écrit `config/`, `data/` et `queue/` dans le répertoire d’installation. Il crée le premier exploitant (`admin@<domain>`, mot de passe affiché une seule fois), les alias `postmaster@` et `abuse@` du domaine, une clé DKIM et un certificat autosigné. Il affiche les enregistrements DNS à publier et les vérifie auprès des serveurs de noms de la zone, jamais par le résolveur du serveur, de sorte que le cache de celui-ci ne garde aucune réponse « aucun enregistrement » une fois que vous les publiez. Il refuse un répertoire qui contient déjà une configuration; ne le relancez à cet endroit qu’avec `--force`, qui conserve le compte admin et la clé DKIM. La configuration n’est mise en place qu’une fois entièrement écrite : une exécution interrompue n’exige donc pas `--force`.

Le certificat est autosigné. Définissez `[acme] enabled=true` dans `config/onboard.ini` pour obtenir un certificat Let’s Encrypt (HTTP-01 sur le port 80), ou placez votre propre certificat dans `config/tls_key.pem` et `config/tls_cert.pem`.

### Docker

Chaque version publie le serveur complet sous le nom `ghcr.io/haraka/haraka`, pour amd64 et arm64. Balises : la version (`4.0.0`), `4` et `latest` pour la version la plus récente, `next` pour la préversion la plus récente (la seule jusqu’à la 4.0.0, donc les exemples l’utilisent). L’image s’exécute sous un utilisateur sans privilèges et garde l’installation (configuration, courriels, file d’attente) dans un seul volume, à `/data`. Installez Docker comme l’indique [docs.docker.com](https://docs.docker.com/engine/install/), et exécutez `docker` en tant que root ou comme membre du groupe `docker`.

```sh
docker run -d --name haraka --restart unless-stopped --read-only --tmpfs /tmp \
  -e HARAKA_DOMAIN=example.com -e HARAKA_PUBLIC_IPS=203.0.113.10 -v haraka-data:/data \
  -p 25:25 -p 587:587 -p 465:465 -p 143:143 -p 993:993 -p 80:80 -p 443:443 \
  ghcr.io/haraka/haraka:next
docker logs haraka                          # the DNS records to publish
docker exec haraka cat /data/admin.password
```

Au premier démarrage sur un volume vide, quickstart s’exécute pour `HARAKA_DOMAIN`. `HARAKA_PUBLIC_IPS` (séparées par des espaces) sont les adresses publiques du serveur : sans elles, les enregistrements affichés n’ont aucun enregistrement A/AAAA et le SPF ne nomme aucune adresse. `HARAKA_HOST` (le nom d’hôte de messagerie, `mail.<domain>` par défaut) et `HARAKA_ADMIN` sont facultatifs. Le mot de passe de l’administration est écrit dans `/data/admin.password` (mode 0600), jamais dans le journal du conteneur ni sur une ligne de commande. Les démarrages suivants exécutent l’installation du volume et ignorent ces variables. POP3 (110, 995) et ManageSieve (4190) écoutent aussi; publiez ces ports pour les utiliser.

Pour construire votre propre image : exécutez-la sous un utilisateur sans privilèges (`USER`). Docker 20.10 et les versions suivantes définissent `net.ipv4.ip_unprivileged_port_start=0` dans chaque conteneur, de sorte que cet utilisateur lie le port 25 sans capacités; ailleurs, passez `--sysctl net.ipv4.ip_unprivileged_port_start=0`. Un démarrage en root consigne un avertissement dans le journal.

La ligne de commande s’exécute dans le conteneur, sous l’utilisateur du serveur :

```sh
docker exec haraka haraka-suite config check -c /data
echo 'their-password' | docker exec -i haraka haraka-suite auth -c /data user add alice@example.com --password-stdin
```

Avec Compose, depuis un clone (il construit l’image quand le registre n’a pas encore de `4`) :

```sh
HARAKA_DOMAIN=example.com docker compose -f packages/kernel/suite/docker/compose.yaml up -d
docker compose -f packages/kernel/suite/docker/compose.yaml exec haraka cat /data/admin.password
```

`--profile filter` ajoute Rspamd et Valkey pour la cote de pourriel; `compose.yaml` explique comment activer la vérification.

## Ports

| Port      | Utilisation                                                                                                                        |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 25        | MX entrant (STARTTLS)                                                                                                              |
| 587       | soumission (STARTTLS, AUTH obligatoire)                                                                                            |
| 465       | soumission sur TLS implicite                                                                                                       |
| 143 / 993 | IMAP (STARTTLS) / IMAPS                                                                                                            |
| 4190      | ManageSieve                                                                                                                        |
| 80        | défis ACME HTTP-01; toute autre requête redirige vers 443                                                                          |
| 443       | HTTPS : messagerie Web, JMAP, CalDAV/CardDAV, fichiers WebDAV, administration, autoconfig, politique MTA-STS, un site Web statique |

Les points d’écoute sont des sections `[listener:<name>]` dans `smtp.ini`, `imap.ini`, `managesieve.ini` et `http.ini`.

Pour retirer AUTH du port 25 pendant que les utilisateurs soumettent leurs messages sur 587 et 465, définissez `[listener:mx] auth = none` : EHLO n’y annonce aucun AUTH et une commande AUTH reçoit `500 5.5.1 Unrecognized command`. Les points d’écoute de soumission gardent `auth = required` et annoncent les mécanismes de `auth.ini [main] mechanisms`.

### TLS postquantique {#post-quantum-tls}

Chaque point d’écoute et le client SMTP sortant offrent l’échange de clés hybride `X25519MLKEM768` (ML-KEM-768 avec X25519) et reviennent à X25519 quand l’autre partie ne le prend pas en charge. Cela protège le trafic enregistré contre un déchiffrement ultérieur par un ordinateur quantique. Il faut OpenSSL 3.5 ou plus récent, que fournissent les versions officielles de Node 24.22 et suivantes; un Node lié à un OpenSSL système plus ancien consigne un avertissement au démarrage. La livraison sortante enregistre le groupe négocié dans ses tentatives TLS.

## Configurer le DNS {#setting-up-dns}

Ouvrez le domaine dans l’interface d’administration (**Domaines** → le domaine → l’onglet **DNS**, ou l’étape des enregistrements de l’assistant de configuration). L’onglet indique d’abord où le DNS est hébergé : « Votre DNS est hébergé chez Amazon Route 53 (zone example.com) », ce qu’elle trouve à partir des enregistrements SOA et NS de la zone.

### Route 53 ou Cloudflare : un seul bouton {#route-53-or-cloudflare-one-button}

1. Saisissez les informations d’identification une fois par hébergeur DNS (par locataire; les informations d’identification d’un locataire servent seulement à ses propres domaines). Elles sont vérifiées auprès de l’hébergeur, stockées chiffrées avec `auth.ini [main] secret_key` et jamais affichées de nouveau.
   - Route 53 : une clé d’accès, ou le rôle AWS du serveur lui-même (un profil d’instance EC2; pour les exploitants seulement, et jamais pour le domaine d’un locataire). La carte affiche la politique IAM dont la clé a besoin, limitée à la zone hébergée : `route53:GetHostedZone`, `ListResourceRecordSets` et `ChangeResourceRecordSets` sur `arn:aws:route53:::hostedzone/<id>`, plus `ListHostedZonesByName` sur `*` à moins que vous ne saisissiez l’ID de la zone hébergée.
   - Cloudflare : un jeton d’API avec **Zone · DNS · Edit** sur cette zone seulement.
2. **Voir l’aperçu** liste chaque enregistrement : création, mise à jour (seulement de ce que ce serveur a publié auparavant), inchangé, conflit, ou à la main (un nom hors de la zone). Les conflits sont les enregistrements de quelqu’un d’autre : un enregistrement SPF existant (l’aperçu montre l’enregistrement fusionné), un MX qui envoie le courrier ailleurs, un enregistrement là où doit aller un CNAME, un nom pour lequel Cloudflare agit comme mandataire. Cochez la case **Remplacer** de chaque enregistrement à modifier.
3. **Appliquer N modifications** n’écrit que ces modifications, conserve tous les autres enregistrements au même nom et ouvre une fenêtre qui les attend. Chaque enregistrement passe de **Publication** à **Publié** (les serveurs de noms de la zone l’ont), puis à **Visible** (un résolveur indépendant, le chemin qu’empruntent les serveurs de réception, l’a montré), avec un minuteur; la fenêtre revérifie à intervalles croissants et indique quand chaque enregistrement est visible. Avec `[acme] enabled`, elle montre aussi le certificat des noms `mta-sts`, `autoconfig` et `autodiscover`, que le serveur commande dès que leurs enregistrements sont publiés.

#### Comment la vérification DNS lit le DNS {#how-the-dns-check-reads-dns}

Chaque enregistrement est recherché auprès de chaque résolveur de `onboard.ini [dns] check_resolvers` (`host` ou `host:port`; vide = chacun des résolveurs système de cette machine, interrogé séparément, pour qu’un cache de la machine ne masque pas ce que voient les autres). Un résolveur sur la boucle locale est le cache propre de ce serveur; n’y listez un résolveur public que si vous voulez qu’il soit interrogé. Un enregistrement qu’un résolveur ne montre pas est aussi demandé aux serveurs de noms de la zone, trouvés par ses enregistrements NS. Un résolveur dont la recherche a échoué ne montre rien : il ne passe jamais le verdict au cache de cette machine.

- **OK** : les serveurs de noms ont exactement le bon enregistrement, ou tous les résolveurs le montrent. Les caches des résolveurs ne changent jamais le statut, ne font jamais échouer la vérification et ne comptent jamais comme avertissements.
- **Propagation** : une pastille neutre et une note, « Certains résolveurs servent encore l’ancienne réponse pendant environ N minutes », sous un enregistrement OK tant qu’un résolveur ne le montre pas encore. Le sélecteur détaille ce que chaque source a vu : « vu », ou « pas vu » avec les minutes qu’il reste à son cache (le décompte du résolveur, sinon le TTL négatif de la zone, le plus petit du TTL de l’enregistrement SOA et de son champ MINIMUM : 15 minutes sur Route 53). Le sommaire indique « N enregistrements en cours de propagation ». La fenêtre de publication attend que ces enregistrements deviennent **Visibles**, et le serveur ne commande le certificat d’un hôte client qu’à ce moment (l’autorité de certification interroge des résolveurs, pas seulement les serveurs de noms). Après cinq minutes, elle offre **Attendre encore 5 minutes** ou **Fermer**.
- **Visible** (`visible` dans le rapport) : les serveurs de noms ont le bon enregistrement et un résolveur indépendant l’a montré au cours des 15 dernières minutes. Une revérification ne le retire pas : le serveur retient la dernière observation de chaque enregistrement (en mémoire, bornée, oubliée quand la valeur attendue change ou que les serveurs de noms perdent l’enregistrement) et affiche « vu par 172.31.0.2 à 21 h 38 ».
- **Manquant** ou **Incorrect** : les serveurs de noms n’ont pas l’enregistrement ou en détiennent une autre valeur, quoi que montrent les résolveurs.
- **Avertissement** : les serveurs de noms ont l’enregistrement et aucun résolveur ne l’a montré une minute après l’expiration du TTL négatif. Un cache ne l’explique pas : vérifiez que les enregistrements NS du domaine chez son bureau d’enregistrement désignent ces serveurs.
- **Vérification impossible** (`unknown`) : la recherche a échoué auprès de chaque source (délai dépassé, SERVFAIL, refus). La page nomme la recherche, le résolveur et la raison. Elle est d’abord redemandée une fois après une courte pause, et elle ne fait jamais échouer la vérification à elle seule.

**Trouvé** montre ce que détient la source qui décide; la note sous un enregistrement indique ce que chaque source a vu quand elles diffèrent. **Revérifier** redemande toujours; le serveur ne garde aucune réponse d’une vérification à l’autre. Après une publication, et quand une revérification trouve le résolveur de cette machine avec une ancienne réponse que contredisent les serveurs de noms, le serveur exécute `<flush_command> flush_zone <name>` (`[dns] flush_command`, `unbound-control` par défaut), puis redemande. Il ne fait rien si le programme n’est pas installé ou si le paramètre est vide. Unbound exige `remote-control: control-enable: yes`.

### Autres hébergeurs DNS {#other-dns-hosts}

La carte contient un lien vers les instructions de l’hébergeur. Copiez chaque valeur depuis le tableau des enregistrements, ou **Télécharger le fichier de zone** pour l’importer. Les enregistrements sont ceux qu’affiche quickstart : MX, A/AAAA pour l’hôte de messagerie, SPF, DKIM, DMARC (commence à `p=quarantine`), MTA-STS et TLS-RPT, enregistrements SRV des clients, `autoconfig`/`autodiscover`, et découverte CalDAV/CardDAV (`SRV` et `TXT path=/dav/` à `_caldavs._tcp` et `_carddavs._tcp`).

### DNS inverse et port 25 {#reverse-dns-and-port-25}

Le DNS inverse (PTR) est défini par le titulaire de l’adresse, pas dans votre zone : demandez à votre fournisseur d’hébergement de faire pointer chaque adresse vers l’hôte de messagerie. Sur une adresse IP élastique AWS :

```sh
aws ec2 modify-address-attribute --allocation-id eipalloc-... --domain-name mail.example.com
```

L’enregistrement A doit d’abord renvoyer cette adresse. Beaucoup de services infonuagiques bloquent aussi le port 25 sortant pour les nouveaux comptes (sur AWS, demandez la levée de la limite d’envoi de courriels); la vérification DNS le sonde (`onboard.ini [doctor] port25_probe`).

### Garder la configuration en bon état {#keeping-it-right}

Le serveur vérifie le DNS de chaque domaine toutes les heures (`onboard.ini [monitor] interval`). Tant qu’une vérification échoue, chaque page d’administration affiche une bannière rouge (ambre pour un conseil) qui nomme le domaine et l’enregistrement, avec un lien vers la vérification; chaque problème explique pourquoi il importe et donne la valeur exacte à définir. Le serveur repère aussi les pièges courants : plusieurs enregistrements SPF, un SPF de plus de 10 recherches DNS, DMARC `p=quarantine`/`p=reject` avant que la clé DKIM soit vérifiée, un CNAME à la racine du domaine, un MX qui pointe ailleurs et un PTR absent ou erroné. Les personnes qui administrent un locataire ne voient que leurs propres domaines. La métrique `haraka_dns_checks{status}` compte les vérifications aux fins d’alerte.

## Domaines et utilisateurs {#domains-and-users}

Connectez-vous à `https://<host>/admin/` en tant qu’exploitant.

- **Domaines** : ajoutez un domaine; l’assistant affiche ses enregistrements DNS, les publie là où il le peut (voir [Configurer le DNS](#setting-up-dns)) et les vérifie en direct. La rotation des clés DKIM se fait depuis la même page. Un nouveau domaine est créé avec `postmaster@` et `abuse@` (RFC 5321 §4.5.1, RFC 2142), des alias de sa première personne administratrice. Redirigez-les ou supprimez-les sous **Alias** à votre guise. `npx haraka roles ensure -c <dir>` ajoute ceux qui manquent à chaque domaine local (une installation antérieure à cette version) et affiche ce qu’il a ajouté.
- **Domaines relais, domaines alias et adresse fourre-tout** : sous **Ajouter un domaine**, une personne exploitante choisit le type. *Relais* : le courrier du domaine est accepté puis transmis. *Alias* : chaque adresse est livrée au même nom dans le domaine dont il est l’alias. La page d’un domaine change le type plus tard (**Traitement du courrier**) et définit ou retire le compte **Adresse fourre-tout**, qui reçoit le courrier adressé à un domaine local qu’aucun compte, alias ou liste ne détient. Sans compte fourre-tout, ce courrier est refusé.
- **Sous-adresses** : `matt+news@` joint `matt@` (RFC 5233). La page d’un domaine définit les caractères qui introduisent une sous-adresse : avec `+-`, `matt-news@` fonctionne aussi. Vide signifie aucun; non défini suit auth.ini `[main] separators` (`+` par défaut). L’adresse existante la plus longue l’emporte : `mary-jane+news@` joint `mary-jane@` avant `mary@`. Les adresses de liste de diffusion (`team+subscribe@`, les adresses de non-livraison et de désabonnement dans les courriels de liste) joignent la liste quel que soit le paramètre. Depuis un terminal : `haraka auth domain set <domain> --separators <chars>|default`. Les domaines LDAP utilisent ceux de auth.ini.
- **Comptes** : ajoutez des utilisateurs (avec un mot de passe, un quota et des rôles, donc un exploitant ou une administration du locataire en une seule étape), des alias et des groupes.
- **Mots de passe d’application** : chaque utilisateur les crée sous **Mon compte** dans l’interface d’administration. Utilisez-en un par client; les portées le limitent à `smtp`, `imap`, `pop3`, `sieve`, `http` ou `files`.
- **Langue** : la page d’un domaine a une carte **Langue**, _Langue par défaut_, pour les personnes du domaine qui n’en ont choisi aucune : _Valeur par défaut du serveur_, _English_ ou _Français (Canada)_. Depuis un terminal : `haraka auth domain set <domain> --language en|fr-CA|default`. La valeur par défaut du serveur est `i18n.ini [main] language`. L’ensemble du paramètre est décrit dans [Langues](languages.md).
- **Transfert** : le courrier qui sort par un alias, un groupe ou un `redirect` Sieve est scellé avec ARC (RFC 8617) au nom du domaine de l’installation, signé avec sa clé DKIM, de sorte que le destinataire voit toujours les résultats SPF, DKIM et DMARC de l’expéditeur. Quickstart écrit `arc.ini [seal] domain`; sans cela, rien n’est scellé. L’expéditeur de l’enveloppe est réécrit (SRS) avec `deliver.ini [srs] secret`.

Depuis un terminal : `npx haraka auth -c <dir> user add …`.

## Clients de courriel {#mail-clients}

Thunderbird, Outlook et l’application de courriel d’Apple se configurent d’eux-mêmes à partir de l’adresse courriel (autoconfig, Autodiscover, `.mobileconfig`). Paramètres manuels :

|      | Serveur                           | Port                        | Sécurité | Authentification                           |
| ---- | --------------------------------- | --------------------------- | -------- | ------------------------------------------ |
| IMAP | hôte de messagerie                | 993                         | TLS      | mot de passe ou mot de passe d’application |
| SMTP | hôte de messagerie                | 465 (TLS) ou 587 (STARTTLS) |          | idem                                       |
| POP3 | hôte de messagerie                | 995                         | TLS      | idem                                       |
| JMAP | `https://<host>/.well-known/jmap` | 443                         | TLS      | idem                                       |

Le nom d’utilisateur est l’adresse courriel complète.

## Calendriers et contacts {#calendars-and-contacts}

Chaque compte a un calendrier (`Calendar`) et un carnet d’adresses (`Contacts`), créés à la première utilisation. Ils se synchronisent par CalDAV et CardDAV à `https://<host>/dav/` et par JMAP; la messagerie Web utilise JMAP. Quickstart affiche les deux URL.

Utilisez un mot de passe d’application avec la portée `http` pour chaque application de calendrier ou de contacts (voir [Domaines et utilisateurs](#domains-and-users)). Le nom d’utilisateur est l’adresse courriel complète.

- **iPhone, iPad, Mac** : ouvrez `https://<host>/mobileconfig?email=<you@domain>` dans Safari et installez le profil (Réglages → Général → VPN et gestion de l’appareil sur iOS; Réglages Système → Confidentialité et sécurité → Profils sur macOS). Un seul profil ajoute les comptes de courriel, de calendrier et de contacts; chacun demande le mot de passe d’application. Le profil est signé avec le certificat TLS du serveur : l’appareil l’affiche donc comme « Vérifié » quand ce certificat vient d’une autorité de certification qu’il approuve (Let’s Encrypt par `[acme]`); avec un certificat autosigné, il avertit que le profil n’est pas vérifié. Sans le profil : Réglages → Calendrier → Comptes → Ajouter un compte → Autre → Ajouter un compte CalDAV, serveur `<host>` (contacts : Ajouter un compte CardDAV).
- **Thunderbird** : ajoutez d’abord le compte de courriel. Son fichier autoconfig nomme les URL CalDAV et CardDAV. Pour les ajouter à la main : Carnet d’adresses → Nouveau carnet d’adresses → Ajouter un carnet d’adresses CardDAV, et Calendrier → Nouveau calendrier → Sur le réseau, les deux avec votre adresse et `https://<host>/dav/`.
- **DAVx⁵ (Android)** : ajoutez un compte avec « Se connecter avec une adresse courriel » et le mot de passe d’application. L’application trouve le serveur à partir des enregistrements `_caldavs._tcp`/`_carddavs._tcp`. Sans eux, choisissez « Se connecter avec une URL et un nom d’utilisateur » et saisissez `https://<host>/dav/`.

La découverte à partir d’une simple adresse exige les enregistrements SRV et TXT de [Configurer le DNS](#setting-up-dns). Sans eux, les clients essaient `https://<domain>/.well-known/caldav` et `/.well-known/carddav`. L’hôte de messagerie répond aux deux par une redirection vers `/dav/`; si le site Web de votre domaine est hébergé ailleurs, faites-lui rediriger les deux chemins vers `https://<host>/dav/`. La vérification DNS teste les enregistrements et les redirections.

## Fichiers {#files}

Chaque compte a des dossiers et des fichiers, accessibles par WebDAV à `https://<host>/dav/files/<account>/`, dans la messagerie Web et par JMAP. Utilisez un mot de passe d’application avec la portée `files` pour un lecteur monté. Les fichiers partagent le quota de stockage du compte avec les courriels. La page d’un domaine a un interrupteur **Fichiers**. [Fichiers](files.md) explique le montage, le partage, la corbeille et les limites.

## Messagerie Web {#webmail}

`https://<host>/webmail/`. Connectez-vous avec votre adresse et votre mot de passe, ou appuyez sur **Utiliser une clé d’accès**. Appuyez sur `?` pour afficher les raccourcis clavier. La recherche accepte `from:`, `to:`, `subject:`, `has:attachment`, `before:`, `after:` et d’autres; les opérateurs restent en anglais dans toutes les langues. Les paramètres contiennent les identités (nom, « Répondre à », adresse Cci ajoutée à chaque message envoyé depuis l’identité, signatures en texte brut et en texte enrichi), la réponse d’absence et la langue : **Paramètres → Apparence → Langue** est _Automatique_ (la langue de votre navigateur), _English_ ou _Français (Canada)_, et vous suit sur chaque appareil ([Langues](languages.md)).

**Paramètres → Apparence** contient le thème, la couleur d’accent (bleu, violet, sarcelle, vert, rose ou orange), la densité (_Confortable_ ou _Compact_), le volet de lecture (_Désactivé_, _À droite_ ou _En bas_) et ce que la liste des messages affiche (un aperçu de chaque message, les initiales de l’expéditeur). Ces choix suivent votre compte sur chaque appareil, comme la langue; l’appareil en garde aussi une copie pour que la page s’ouvre dans le bon thème. Le bouton _Thème et mise en page_ de la barre du haut change le thème, la densité et le volet de lecture sans quitter le courrier.

**Paramètres → Apparence → Fenêtre de rédaction** choisit où s’ouvre un nouveau message, une réponse ou un transfert : _Volet complet_ (par défaut) ou _Ancrée_. Ce choix reste sur l’appareil et ne suit pas votre compte, parce qu’il dépend de l’écran. Une fenêtre ancrée flotte en bas à droite et mesure 520 px de large. Plusieurs peuvent être ouvertes en même temps : celles qui ne tiennent pas côte à côte se replient en barre de titre, et six fenêtres au plus sont ouvertes. Chaque fenêtre a les boutons _Réduire_, _Ouvrir dans le volet complet_ et _Fermer_. `Esc` ferme une fenêtre et enregistre son brouillon dans Brouillons, et `Ctrl+Enter` l’envoie. Les brouillons enregistrés automatiquement, les pièces jointes, le texte enrichi, _Programmer l’envoi_ et _Annuler_ fonctionnent comme dans le volet complet. Sur un téléphone, ou dans une fenêtre de moins de 701 pixels, un message s’ouvre toujours dans le volet complet, et un deuxième message ferme et enregistre le premier. La palette de commandes offre _Fenêtre de rédaction : Ancrée_ et _Fenêtre de rédaction : Volet complet_.

Appuyez sur `Ctrl+K` (`⌘K` sur un Mac) pour ouvrir la palette de commandes. Tapez pour trouver une commande, puis appuyez sur `Enter` : aller à un dossier, au Calendrier, aux Contacts ou aux Fichiers, rédiger, rechercher, ouvrir les paramètres ou l’une de leurs pages, changer le thème, la couleur d’accent, la densité ou le volet de lecture, afficher les raccourcis ou se déconnecter. Les flèches parcourent la liste, `Esc` la ferme et, sans texte saisi, elle présente les dernières commandes utilisées. Dans l’éditeur de texte enrichi, `Ctrl+K` reste à l’éditeur; la palette s’ouvre depuis les autres champs. L’indicateur de stockage sous les dossiers montre la part du stockage du compte qui est utilisée. Il prend une couleur d’avertissement à partir de 80 % et une couleur d’erreur à partir de 95 %, et il est absent quand le compte n’a pas de limite de stockage.

Les **étiquettes** sont des pastilles de couleur posées sur les messages. **Paramètres → Étiquettes** en crée une avec un nom, l’une des 12 couleurs et l’une des 12 icônes, la renomme, la recolore et la supprime. La barre latérale des dossiers les liste sous **Étiquettes**, et un clic sur l’une montre ses messages. Une étiquette ne déplace pas un message : il reste dans son dossier, et la liste d’une étiquette cherche dans tous les dossiers, sauf Corbeille et Pourriels. Posez une étiquette sur les conversations sélectionnées avec le bouton **Étiquette**, la touche `l`, le menu de la ligne, la palette de commandes (_Étiqueter comme : …_) ou en les glissant sur une étiquette de la barre latérale; sur un téléphone, **Autres actions** offre **Étiquettes**. Une pastille portant le nom de l’étiquette s’affiche dans la liste et au-dessus du message ouvert. **Paramètres → Filtres** offre l’action _Appliquer une étiquette_. Supprimer une étiquette la retire de tous les messages; la boîte de dialogue indique combien et nomme les règles de filtre qui l’utilisent. Les étiquettes suivent votre compte sur tous vos appareils et figurent dans sa sauvegarde. Elles appartiennent à votre propre boîte : un compte partagé n’en montre aucune. Un message porte au plus 64 mots-clés qui ne sont pas des drapeaux système, et un compte au plus 100 étiquettes. Les clients IMAP et les scripts Sieve voient une étiquette comme le mot-clé `$label.<name>` : [Mots-clés d’étiquettes](../reference/label-keywords.md).

Sur un téléphone, le message ouvert a une seule barre du haut : Retour, Archiver, Supprimer, la conversation précédente et la suivante avec votre position dans la liste, et **Autres actions** (Déplacer vers, Marquer comme lu ou non lu, Ajouter un drapeau, Pourriel). **Répondre**, **Répondre à tous** et **Transférer** restent au bas de l’écran. L’en-tête d’un message montre l’expéditeur et la date; **Détails** ajoute les destinataires, le dossier et l’en-tête complet, et le menu propre à chaque message (⋯) contient sa source et le reste.

Un message ouvert a une icône de bouclier dans la ligne sous l’expéditeur. Cliquez ou touchez-la, ou appuyez sur Entrée ou Espace, pour ouvrir une fiche avec les résultats SPF, DKIM et DMARC et l’indication que la dernière connexion vue par votre serveur utilisait TLS; Échap la ferme. **Détails**, dans la fiche, affiche la source du message. Les quatre états sont vérifié (DMARC réussi, ou DKIM ou SPF réussi pour le domaine de l’adresse de l’expéditeur), partiellement vérifié, échec (DMARC échoué) et aucun résultat enregistré. Votre serveur a noté ces résultats à l’arrivée du message. L’icône lit seulement le champ `Authentication-Results` du dessus, et seulement si ce serveur ou son MTA frontal l’a écrit, et seulement le champ `Received` du dessus pour TLS; un champ écrit par un expéditeur ne prouve rien. Les résultats indiquent si le domaine de l’expéditeur est authentique. Ils n’indiquent pas que le message est sûr ou digne de confiance, ni qu’il est chiffré ou privé. La ligne TLS ne couvre que le dernier saut de serveur à serveur vu par votre serveur.

La messagerie Web et l’interface d’administration portent le nom de l’hôte sur lequel vous les ouvrez (`<host> mail`, `<host> admin`) : un serveur qui dessert plusieurs domaines montre donc à chacun son propre nom. Les clés `[main] title` de `webmail.ini` et `admin.ini` ne s’affichent que sur un hôte que le serveur ne dessert pas.

Paramètres → Notifications → _Activer les notifications_ donne au navigateur ou à l’application de l’écran d’accueil le service Web Push, qui fonctionne même quand la page est fermée. Il envoie les nouveaux messages de la boîte de réception et les alertes de vos événements (votre propre compte et les calendriers partagés auxquels vous êtes abonné), chacun dans sa propre notification, avec le titre et l’heure de début de l’événement. Sont omis : les brouillons, les alertes acquittées, les événements annulés et les événements que vous avez refusés. Le serveur envoie les alertes échues jusqu’à 10 minutes avant le démarrage du serveur. Le même interrupteur commande les deux. _Désactiver les notifications_, au même endroit, met fin à l’abonnement poussé sur le serveur et dans le navigateur; le navigateur continue d’accepter les notifications du site, de sorte qu’une nouvelle activation ne redemande rien.

Paramètres → Notifications → _Afficher le nombre de messages non lus sur l’icône de l’application_ (activé par défaut) place le nombre de courriels non lus de votre boîte de réception sur l’icône d’une application installée ou de l’écran d’accueil. Les autres dossiers et les comptes partagés ne comptent pas. L’absence de courriel non lu, le paramètre désactivé et la déconnexion effacent tous ce nombre. iPhone et iPad exigent iOS 16.4, la messagerie Web ajoutée à l’écran d’accueil et les notifications autorisées pour elle. Certains lanceurs Android affichent un point au lieu du nombre. Une notification pour un nouveau courriel définit le nombre, et l’ouverture de la messagerie Web le met à jour. Lire des courriels sur un autre appareil n’envoie aucune notification : tant que vous n’ouvrez pas la messagerie Web, le nombre peut donc être trop élevé.

### Report de messages {#snooze}

**Reporter** masque une conversation jusqu’à l’heure que vous choisissez. Appuyez sur `b`, utilisez le bouton en forme
d’horloge d’une ligne, le bouton **Reporter** de la barre d’outils, le menu de la conversation (sur un téléphone : **Autres
actions**) ou la palette de commandes (*Reporter jusqu’à…*), ou déposez des conversations sur le dossier **Reportés**.
Choisissez *Plus tard aujourd’hui* (dans trois heures), *Ce soir* (18 h), *Demain*, *Cette fin de semaine* (samedi) ou
*La semaine prochaine* (lundi), tous à 8 h sauf les deux premiers, ou une date et une heure. Les heures suivent le fuseau horaire de votre appareil. Le report le
plus long est d’un an. **Annuler** dans le message du bas le retire.

Une conversation reportée passe dans le dossier **Reportés**, que le serveur crée au premier report et garde abonné. Chaque
ligne y montre l’heure du retour, et la conversation ouverte la montre aussi, avec **Annuler le report**, qui la remet
en place tout de suite. Reporter une conversation déjà reportée change son heure. Sortir un message reporté du dossier à la
main, ou le supprimer, annule son report.

C’est le serveur qui réveille le message : il revient même avec tous les onglets fermés et vous déconnecté. Il retourne dans le dossier d’où il a été reporté (la boîte de
réception si ce dossier n’existe plus), marqué comme non lu et daté de ce moment, donc en haut de la liste. Il compte
comme un nouveau message : le nombre de messages non lus augmente, et une notification est envoyée lorsqu’il revient dans la boîte de réception. Après un redémarrage, le serveur réveille tout de suite ce qui est arrivé à échéance pendant l’arrêt.

**IMAP et autres clients.** Le dossier Reportés est un dossier ordinaire et abonné, avec l’attribut `\Snoozed` : un message
reporté reste visible et consultable dans tous les clients, et n’est jamais perdu. Un client IMAP ne peut pas reporter de message, ni copier,
déplacer ou ajouter du courrier dans ce dossier (le serveur répond `NO [CANNOT]`). Au réveil, le client voit le message
quitter le dossier Reportés et un nouveau message arriver, avec un nouvel UID. Avec JMAP, la capacité est
`urn:ietf:params:jmap:mail:snooze` : donnez à la propriété `snoozed` du message la valeur `{ "until": "<UTCDate>", "moveToMailboxId": "<id>" }` pour
le reporter, ou `null` pour le ramener. Le report fonctionne dans votre propre compte seulement, pas dans un compte partagé. Un script Sieve ne peut pas classer de courrier dans le dossier Reportés (`fileinto "Snoozed"`, le nom du dossier ou son usage `\\Snoozed`). ManageSieve, JMAP et l’éditeur de filtres des paramètres refusent un tel script en donnant la raison, et l’éditeur de règles n’offre pas le dossier. Un script enregistré plus tôt qui le fait laisse le message dans la boîte de réception et consigne une ligne au journal, car un message classé là n’a pas d’heure de retour et rien ne le réveillerait.

### Rester connecté {#staying-signed-in}

Les formulaires de connexion de la messagerie Web et de l’interface d’administration ont la case **Garder ma session ouverte sur cet appareil**, cochée par défaut. Le choix s’applique de la même façon à la connexion par mot de passe, par code d’authentification et par clé d’accès. Les pages de connexion et d’autorisation OAuth des applications connectées offrent une clé d’accès, mais n’ont pas cette case (une connexion par clé d’accès n’y est pas mémorisée), et une session obtenue par `POST /auth/token` n’est mémorisée que si son corps contient `remember: true` : sinon, elle suit `idle` et `absolute`.

| `auth.ini [web]`    | par défaut | s’applique à                                                                                  |
| ------------------- | ---------- | --------------------------------------------------------------------------------------------- |
| `remember_idle`     | `30d`      | une session cochée prend fin après cette durée d’inutilisation                                |
| `remember_absolute` | `180d`     | une session cochée prend fin après cette durée à compter de la connexion, utilisée ou non     |
| `idle`              | `8h`       | une session non cochée prend fin après cette durée d’inutilisation                            |
| `absolute`          | `30d`      | une session non cochée prend fin après cette durée à compter de la connexion, utilisée ou non |

Ce qui garde une session active : l’utilisation. Chaque utilisation repousse la fin à `idle` après la dernière utilisation, sans jamais dépasser `absolute` après la connexion. Le serveur enregistre une utilisation au plus une fois par dixième de `idle` ou par heure, selon la plus courte des deux. Le témoin de session d’une session cochée a `Max-Age = remember_absolute`, fixé à la connexion, de sorte que le témoin ne survit jamais à l’enregistrement du serveur, et l’enregistrement du serveur, lui, se prolonge à chaque utilisation. Le témoin d’une session non cochée n’a pas d’expiration et prend fin à la fermeture du navigateur. `expiresAt` dans `GET /auth/session` est la fin de la session si elle n’est plus utilisée.

Ce qui met fin à une session : la déconnexion; `idle` ou `absolute` qui s’écoule; _Se déconnecter partout_; un changement de mot de passe (toutes les autres sessions); la désactivation ou la suppression du compte; ou plus de 50 sessions d’un même type pour le compte, ce qui met fin à la moins récemment utilisée. Les sessions de navigateur et les sessions à jeton porteur (`/auth/token`, appels d’outils MCP) se comptent séparément. L’authentification HTTP Basic, avec ou sans mot de passe d’application, ne crée jamais de session. Les modifications des informations d’identification exigent toujours une connexion datant des 5 dernières minutes.

Les installations qui définissent `idle` ou `absolute` les gardent pour les sessions non cochées. Pour garder les personnes connectées plus longtemps, définissez les clés `remember_*`, par exemple `remember_idle = 90d` et `remember_absolute = 365d`.

Les sessions résident dans le magasin clé-valeur. Avec `[kv] backend = auto` sur une installation dotée de l’annuaire SQL (la valeur par défaut), elles survivent à un redémarrage; `backend = memory` met fin à toutes les sessions à chaque redémarrage et sert aux tests. Un Redis doit utiliser `maxmemory-policy noeviction`. `haraka auth -c <dir> sessions <login>` liste les sessions actives d’un compte : ID, type, mémorisée ou non, création, dernière utilisation, fin de chacune si elle n’est plus utilisée et pourquoi (`idle` ou `absolute`), et la fin la plus tardive. Aucun jeton n’est affiché.

iPhone et iPad : Safari et une application ajoutée à l’écran d’accueil gardent des témoins distincts, donc chacun demande une connexion. Ouvrez la messagerie Web sous un seul nom d’hôte (`mail.example.com`, et non aussi son adresse IP ou un autre alias) : un témoin est lié au nom exact. Safari supprime les données qu’un script peut écrire pour un site que vous n’avez pas visité depuis 7 jours; le témoin de session est défini par le serveur et n’en fait pas partie. Un nom d’hôte qui est un CNAME vers un autre domaine peut voir ses témoins plafonnés à 7 jours par Safari : donnez à l’hôte de messagerie ses propres enregistrements d’adresse. Le témoin est `SameSite=Strict`, de sorte qu’un lien venant d’un autre site ou d’une autre application charge la coquille de l’application sans lui; les requêtes de la page elle-même le transportent et la personne reste connectée.

## Adresses masquées {#masked-addresses}

Une adresse masquée (le nom de Fastmail; chez Apple, c’est « Masquer mon adresse courriel ») est une adresse aléatoire qui livre dans votre boîte de réception et garde votre vraie adresse privée : donnez `quiet.otter42@example.com` à un commerce et désactivez-la quand elle se met à envoyer des pourriels.

- **Messagerie Web** : Paramètres → Adresses masquées en crée une, avec une étiquette et un site facultatifs, et les liste avec leur état, leur date de création et leur dernier message. Dans la fenêtre de rédaction, **De → Nouvelle adresse masquée** en crée une et envoie depuis celle-ci. Un message arrivé à une adresse masquée affiche son étiquette à côté de ses dossiers. Y répondre choisit cette adresse dans le champ De.
- **États** : _activée_ livre dans la boîte de réception. _Désactivée_ classe le courriel dans la corbeille, sans passer par les filtres ni les réponses automatiques. _Supprimée_ le refuse à RCPT avec `550 5.1.1`; l’adresse n’est plus jamais redonnée. Une adresse créée par JMAP commence *en attente* : son premier message l’active, et une adresse sans courriel est supprimée après un jour. La messagerie Web, les outils MCP et la ligne de commande en créent d’activées.
- **Envoi** : chaque adresse masquée en attente ou activée est aussi une identité JMAP sans nom, sans Reply-To ni signature, de sorte qu’une réponse envoyée depuis elle ne nomme rien du compte. L’expéditeur de l’enveloppe est l’adresse masquée, aucun champ Sender n’est ajouté, et DKIM signe au nom de son domaine. La soumission SMTP peut envoyer depuis n’importe laquelle des adresses masquées de l’utilisateur qui n’est pas supprimée.
- **Sieve** voit l’adresse masquée comme destinataire de l’enveloppe : `envelope :is "to" "quiet.otter42@example.com"`. Chaque copie porte le mot-clé `$masked.<id>`.
- **Domaines** : une adresse est créée sur le domaine principal du compte. La page d’un domaine dans l’interface d’administration change cela : _tous les comptes ayant une adresse ici_ l’autorise aussi sur ce domaine; _jamais_ la refuse. La page d’un compte liste ses adresses masquées, et une personne administratrice peut en désactiver ou en activer une. Les adresses masquées exigent l’annuaire SQL; avec des annuaires routés, seuls les domaines de l’annuaire de repli en ont.
- **Terminal** : `npx haraka masked -c <dir> list|create|enable|disable|delete --user <login>`, une ligne par adresse.
- **JMAP** : l’extension MaskedEmail de Fastmail, `https://www.fastmail.com/dev/maskedemail` : `MaskedEmail/get`, `/set` et `/changes`. Elle est mise en œuvre à partir de la seule documentation publique de Fastmail (https://www.fastmail.com/dev/). `createdBy` vaut `Webmail`, `App password`, `API`, `CLI` ou le nom du client MCP. Un utilisateur peut en créer 50 par heure (`rateLimit` au-delà). `emailPrefix` doit laisser de la place aux chiffres dans une partie locale de 64 octets (RFC 5321 §4.5.3.1.1), donc il compte au plus 61 caractères.
- **MCP** : `masked_email_create`, `masked_email_list` et `masked_email_update`.

## Pages de réservation {#booking-pages}

Une page de réservation permet à n’importe qui de réserver du temps avec vous, comme le font les horaires de rendez-vous de Google Calendar : vous partagez `https://<mail domain>/book/<address>`, une personne visiteuse choisit une heure libre et donne un nom et une adresse courriel, et la réservation devient aussitôt un événement dans votre calendrier.

- **Messagerie Web** : Paramètres → Pages de réservation crée, modifie, désactive et supprime des pages, copie le lien d’une page, l’ouvre et liste les réservations à venir. Une page a un titre, une adresse (unique dans votre domaine de courriel), le nom que voient les personnes visiteuses (_Nom affiché_; par défaut votre nom d’affichage, jamais votre adresse), une description, une durée et la fréquence des heures de début proposées, des heures hebdomadaires (plusieurs plages par jour) dans un fuseau horaire, un préavis minimum (4 heures par défaut) et le nombre de jours à l’avance où l’on peut réserver (60 par défaut), des marges avant et après une réservation, un plafond de réservations par jour, un lieu (du texte ou un lien de réunion), le calendrier où vont les réservations (par défaut : votre calendrier par défaut), les calendriers vérifiés pour les conflits (par défaut : chaque calendrier qui compte pour la disponibilité), et *Langue de la page* : _Langue de la personne visiteuse_ (la valeur par défaut), _English_ ou _Français (Canada)_. La langue détermine la page, la confirmation, l’invitation et le texte de l’événement que reçoit la personne visiteuse, et elle est conservée avec chaque réservation. L’avis destiné au propriétaire suit la langue du propriétaire ([Langues](languages.md)).
- **Domaines** : la même adresse peut exister une fois par domaine de courriel, à des fins différentes : `harakamail.com/book/meet` et `sergeant.org/book/meet` sont deux pages. Une page appartient au domaine de courriel de l’adresse principale de son propriétaire au moment où elle est créée et y reste si les adresses du propriétaire changent plus tard; son lien garde ce domaine. L’hôte de la requête de la personne visiteuse choisit la page : un domaine de courriel local, ou un hôte placé sous l’un d’eux (`mx.sergeant.org`; le plus long domaine l’emporte). Un hôte placé sous aucun domaine de courriel local reçoit le même 404 qu’une page inconnue. Les liens des confirmations et des invitations restent sur l’origine qu’a utilisée la personne visiteuse. La limite par page compte par domaine et par adresse.
- **Heures libres** : les heures hebdomadaires dans le fuseau de la page, jour par jour, de sorte qu’elles gardent leur heure locale malgré le passage à l’heure d’été, moins le temps occupé des calendriers vérifiés (les événements récurrents sont développés; les événements transparents, annulés et refusés ne comptent pas), moins les marges, le préavis et l’horizon. Le calendrier où vont les réservations est toujours vérifié.
- **La personne visiteuse** choisit un jour dans une bande d’une semaine, puis une heure, dans son propre fuseau horaire (détecté, modifiable), sans connexion et sans suivi. La page, son API et son `.ics` ne montrent jamais votre adresse; seule l’invitation vous nomme comme ORGANIZER, adresse à laquelle répond le calendrier de la personne visiteuse. Le serveur revérifie l’heure sous un verrou tenu par propriétaire, de sorte que deux personnes visiteuses n’obtiennent jamais la même plage horaire. La réservation est confirmée aussitôt : l’événement vous a comme ORGANIZER et la personne visiteuse comme ATTENDEE ayant accepté, et la personne visiteuse reçoit une REQUEST iMIP comme toute invitation que vous envoyez (et dans les mêmes limites). La confirmation et l’invitation portent un lien signé, `/book/<address>/b/<token>`, où la personne visiteuse ajoute l’événement à un calendrier (`.ics`), le déplace (une REQUEST mise à jour) ou l’annule (un CANCEL; l’événement quitte votre calendrier). Quand l’adresse de la page change ou que la page est supprimée, l’ancienne adresse continue de servir ces liens (sauf pour déplacer) jusqu’à la fin de la dernière réservation faite sur elle, et personne d’autre ne peut la prendre entre-temps. _Me prévenir par courriel des réservations_ (activé pour une nouvelle page) vous envoie aussi un avis pour chaque réservation, déplacement et annulation.
- **Abus** : les réservations, les déplacements et les annulations sont limités par adresse de client et par page (`jmap.ini [booking] per_ip`, `per_page`, `window`), et une même adresse courriel détient au plus `open_per_email` réservations non terminées sur une page. Le formulaire a un champ caché que seuls les scripts remplissent. Une page inconnue, une page désactivée et une page d’un domaine refusé répondent toutes le même 404.
- **Administration** : la page d’un domaine dans l’interface d’administration a un interrupteur _Pages de réservation_ (activé par défaut) pour les comptes dont l’adresse principale s’y trouve, et un interrupteur _Appels vidéo_ ([ci-dessous](#video-calls-in-bookings-and-meetings)). `jmap.ini [booking] enabled` désactive la fonctionnalité pour le serveur; `public_url` définit l’origine des liens des invitations quand les personnes visiteuses joignent le serveur sous un nom qui n’est pas l’un des siens (par défaut `[main] public_url`, sinon celui de la requête elle-même), ainsi que le schéma et le port des URL des pages dans la session JMAP. Une personne visiteuse qui arrive sur l’un des noms du serveur (l’hôte d’un site statique aussi) obtient des liens sur ce nom.
- **JMAP** : `https://harakamail.com/jmap/booking` : `BookingPage/get`, `/set` et `/changes`, et `Booking/get` pour les réservations à venir. `BookingPage.domain` est le domaine de courriel de la page, défini par le serveur et en lecture seule. Le champ `url` de la capacité de session indique où sont servies les nouvelles pages de l’utilisateur : `<scheme>://<the primary address's mail domain>/book/`; la messagerie Web et MCP renvoient vers une page existante sur son propre `domain`, avec ce schéma et ce port. Son `videoProvider` est le fournisseur d’appels vidéo chargé (`VideoProvider.id`), ou null, et son `videoCalls` indique si les nouvelles réunions de cet utilisateur obtiennent un appel (un fournisseur est chargé et l’interrupteur _Appels vidéo_ du domaine est activé). Les pages sont conservées avec le compte; l’index des adresses par domaine se trouve dans le service clé-valeur.
- **MCP** : `booking_page_list`, `booking_page_create`, `booking_page_update` et `booking_list`.
- **Appels vidéo** : une page peut demander un appel vidéo par réservation; [la section suivante](#video-calls-in-bookings-and-meetings) en parle, ainsi que des appels des événements ordinaires.

## Appels vidéo dans les réservations et les réunions {#video-calls-in-bookings-and-meetings}

Une page de réservation a un interrupteur _Appel vidéo_. Quand un fournisseur d’appels vidéo est chargé, chaque réservation obtient un appel : l’invitation et le `.ics` de la personne visiteuse portent le lien pour s’y joindre, et le propriétaire anime l’appel depuis Paramètres → Pages de réservation.

- **Le fournisseur est un module d’extension** ([`haraka-plugin-jitsi`](https://github.com/haraka/haraka-plugin-jitsi#readme) pour Jitsi as a Service ou votre propre Jitsi Meet, qui contient aussi les étapes d’installation; d’autres plus tard) : il fournit le service `video.provider` par `videoProviderRef` de `haraka` ([écrire un module d’extension](plugins/writing.md#a-service-plugin-video-calls-for-bookings)). Au plus un est chargé par serveur : un second fait échouer le démarrage, en nommant les deux. Sans aucun fournisseur chargé, une page peut quand même être enregistrée avec la vidéo activée (l’exploitant pourra ajouter le module plus tard), mais ses réservations se poursuivent sans appel, le journal le signale une fois par page, chacune de ces réservations est comptée dans `haraka_booking_video_fallbacks_total`, et le tableau de bord de l’administration compte les pages sous _N pages de réservation demandent des appels vidéo, mais aucun fournisseur vidéo n’est chargé_.
- **Ce que reçoit une réservation** : les `virtualLocations` de l’événement portent le lien d’animation, et sa description dit `Video call: <link>`, de sorte que le propriétaire anime l’appel depuis la messagerie Web ou n’importe quel client CalDAV. La confirmation, l’invitation (iMIP, aussi une mise à jour ou une annulation) et le `.ics` de la personne visiteuse portent le lien de participation et jamais celui d’animation : le serveur échange l’un pour l’autre dans tout ce qu’il envoie à une personne invitée. Déplacer ou annuler une réservation conserve les mêmes liens : la salle relève du fournisseur, indexée par l’ID de la réservation.
- **Les liens sont ceux de ce serveur** : `/book/<address>/j/<token>` (une personne invitée) et `/book/<address>/h/<token>` (l’animation). Le lien de participation est le jeton de réservation signé de la personne visiteuse; il répond par un 302 vers la salle du fournisseur dans l’intervalle `[start − 15 min, end + 1 h]`, et par une page indiquant que l’appel n’est pas encore ouvert, ou est terminé, en dehors de celui-ci. Le lien d’animation exige une session de messagerie Web comme propriétaire de la page : déconnecté, il redirige vers la connexion et revient; connecté en tant que quelqu’un d’autre, il répond 403 en nommant le propriétaire. Une page inconnue, un lien invalide et une réservation annulée donnent le même 404 que toute page de réservation. Un fournisseur qui ne peut pas créer de salle, ou qui ne peut pas s’y joindre, ne fait jamais échouer la réservation : elle se poursuit sans appel, et un lien pour s’y joindre répond 503.
- **Le contrat du fournisseur** : `meeting(booking)` crée une salle et renvoie les deux chemins ci-dessus (le noyau refuse tout autre chemin, de sorte qu’un fournisseur ne peut pas envoyer une personne visiteuse vers une autre origine); `join(booking, role)` renvoie son URL pour quelqu’un que le noyau a déjà autorisé, et ne voit jamais de session. Aucune donnée personnelle au-delà de celles de l’événement : le nom et l’adresse de la personne visiteuse restent avec le moteur. La réunion d’un événement est le même appel avec l’adresse de page réservée `ev` et aucune page : un fournisseur qui sert des réservations sert des réunions sans changement.

### Réunions : appels vidéo pour les événements ordinaires {#meetings-video-calls-on-ordinary-events}

Quand un fournisseur est chargé et que l’interrupteur du domaine est activé, l’éditeur d’événements de la messagerie Web a une case _Ajouter un appel vidéo_. Elle est cochée pour un nouvel événement qui compte une personne invitée en plus de vous, décochée sans personne invitée, et suit les personnes invitées jusqu’à ce que vous la cochiez ou la décochiez vous-même. Elle n’est pas offerte pour les événements récurrents ou qui durent toute la journée, pour les événements qu’une autre personne organise, ni quand aucun fournisseur n’est chargé ou que l’interrupteur du domaine est désactivé.

- **L’interrupteur** : la page d’un domaine dans l’interface d’administration a _Appels vidéo pour les nouvelles réunions_ (activé par défaut). Il décide si les nouveaux événements des comptes dont l’adresse principale s’y trouve obtiennent un appel; les événements qui en ont déjà un le gardent. L’annuaire le stocke comme `DomainInfo.videoCalls` (schéma v6 de l’annuaire SQL, `domains.video_calls`; null : activé), l’API d’administration comme `videoCalls` sur le domaine.
- **Un lien de participation partagé, un lien d’animation** : toutes les personnes invitées reçoivent le même lien de participation, `/book/ev/j/<token>`; vous, propriétaire du calendrier où se trouve l’événement, animez l’appel par `/book/ev/h/<token>`. Votre événement stocké porte le lien d’animation (`virtualLocations.video`, et `Video call: <link>` dans la description, comme pour une réservation); tout ce que le serveur envoie aux personnes invitées (l’invitation, une mise à jour, une annulation) porte le lien de participation et jamais celui d’animation, le même échange que pour les réservations. Les liens suivent les règles d’origine des liens de réservation.
- **Plage d’accès et routes** : le lien de participation répond par un 302 vers la salle du fournisseur de 15 minutes avant le début actuel de l’événement jusqu’à une heure après sa fin actuelle; déplacer l’événement déplace donc la fenêtre et garde le lien. Le lien d’animation répond comme celui d’une réservation : redirection vers la connexion si vous êtes déconnecté, 403 pour un autre utilisateur, 302 pour vous à tout moment. Le jeton nomme votre compte et l’UID de l’événement et il est signé avec la clé de réservation du serveur, de sorte qu’il n’ouvre que cet événement. Supprimer l’événement, décocher l’appel vidéo, rendre l’événement récurrent ou l’annuler fait que les deux liens donnent le même 404 qu’un lien inconnu; le cocher de nouveau crée un nouveau lien.
- **JMAP** : `CalendarEvent/set` accepte `harakamail.com:video` (`true` ajoute l’appel, `false` le retire; jamais stocké), et `CalendarEvent/get` renvoie `true` pour un événement qui en a un. Un nouvel événement sans la propriété obtient un appel quand il compte une personne invitée autre que la personne organisatrice et que le domaine de l’utilisateur le permet; en demander un qui n’est pas disponible, ou sur un événement récurrent ou organisé par quelqu’un d’autre, échoue avec `invalidProperties`. Un fournisseur qui ne peut pas créer de salle ne fait jamais échouer l’événement : il est enregistré sans appel et le journal en donne la raison. Les écritures CalDAV n’obtiennent aucun appel.
- **La messagerie Web** affiche _Se joindre à l’appel vidéo_ dans l’éditeur et la fenêtre contextuelle de l’événement, et sur l’invitation que contient un message.
- **MCP** : `calendar_create_event` accepte `video`.

## Servir un site Web depuis Haraka {#serve-a-website-from-haraka}

Le point d’écoute HTTPS sert aussi un site Web statique : le résultat de `nuxt generate`, de Hugo ou du simple HTML. Pointez `http.ini [static] root` vers le répertoire :

```ini
; config/http.ini
[main]
host = 0.0.0.0
port = 443
tls = true

[static]
root = /srv/site/current
hosts = example.com, www.example.com
canonical_host = example.com
```

- Le site répond à `/` et à tout chemin qu’aucun autre point de montage ne revendique. `/webmail`, `/admin`, `/api/v1`, `/jmap`, `/dav` et `/.well-known/…` gardent leurs propres chemins.
- Avec `hosts`, seuls ces noms obtiennent le site, et `www.example.com` redirige vers `example.com`. L’hôte de messagerie garde sa redirection de `/` vers `/webmail/`. Sans `hosts`, tous les noms obtiennent le site.
- Les noms ont besoin d’enregistrements DNS qui pointent vers ce serveur, et d’un certificat. Avec `[acme]` activé, commandez-en un : `POST /api/v1/onboard/certificates` avec `{"names": ["example.com", "www.example.com"]}`.
- `/guides/dns` sert `guides/dns`, `guides/dns/index.html` ou `guides/dns.html`. Une page absente obtient le `404.html` du site avec le statut 404.
- Les fichiers sous `/_nuxt/` (sauf `/_nuxt/builds/`) sont mis en cache pendant un an comme immuables; définissez `immutable` pour les autres chemins hachés. Tout le reste est mis en cache pendant `max_age` (1 minute).
- Construisez des copies `.br` et `.gz` à côté des fichiers (Nuxt : `nitro.compressPublicAssets`); Haraka envoie celle que le navigateur accepte. Sans elles, le texte de plus de 1 Ko est compressé à chaque requête.
- Le `csp` par défaut convient à un site Nuxt sans origine tierce. Ajoutez les origines d’où vos pages chargent des ressources.
- Les requêtes apparaissent dans le journal d’accès (`http.ini access_log`) et dans `haraka_http_requests_total` avec `mount="/"`.
- Le port 80 redirige vers https (301, même hôte et même chemin, `canonical_host` appliqué) et répond toujours aux défis ACME HTTP-01. `http.ini [redirect] enabled = false` le désactive; `port` le déplace. Il remplace `onboard.ini [acme] listen`, qui devient alors inutilisé.

Déployez une nouvelle version en échangeant un lien symbolique par un renommage, de sorte qu’aucune requête ne voie un site à moitié copié et qu’aucun rechargement ne soit nécessaire :

```sh
rsync -a .output/public/ /srv/site/releases/$SHA/
ln -s releases/$SHA /srv/site/current.new && mv -T /srv/site/current.new /srv/site/current
```

Une modification de `[static]` prend effet quand `http.ini` est enregistré, ou sur SIGHUP.

## Filtres {#filters}

Les filtres sont des scripts Sieve (RFC 5228). Modifiez-les dans la messagerie Web, ou avec n’importe quel client ManageSieve sur le port 4190. `fileinto`, `vacation`, `redirect`, `reject`, `imap4flags` et la plupart des extensions RFC fonctionnent. Une réponse d’absence part une fois par expéditeur et par période.

## Messages de non-livraison et réponses automatiques {#bounces-and-auto-replies}

Le courrier venant d’Internet peut porter un expéditeur d’enveloppe falsifié. Après avoir accepté le message, Haraka n’envoie rien à cet expéditeur, sauf s’il a été vérifié : un client authentifié ou approuvé, un SPF `pass`, ou une signature DKIM valide du domaine de l’expéditeur (ou d’un domaine parent). Activez les vérifications `spf` et `dkim` dans `config/plugins`; sans elles, aucun expéditeur d’Internet n’est considéré comme vérifié.

- Refusés avant le 250 : les boîtes aux lettres inconnues et désactivées et les boîtes aux lettres pleines, à RCPT; un message à un seul destinataire qui dépasse le quota ou que le filtre du destinataire rejette, à la fin de DATA.
- Non envoyés à un expéditeur non vérifié : les messages de non-livraison et les avis de retard, les réponses d’absence, et les messages de non-livraison du courrier transféré (adresses SRS). Chaque message de non-livraison omis est consigné dans le journal avec son ID de file d’attente. Les avis de réussite (`NOTIFY=SUCCESS`) ne sont jamais envoyés à un expéditeur non vérifié, et les messages de non-livraison qui lui sont destinés ne portent que les en-têtes.
- `outbound.ini [dsn] unverified = send` renvoie les messages de non-livraison, les avis de retard, les réponses d’absence et les messages de non-livraison SRS aux expéditeurs non vérifiés (en-têtes seulement).

## Assistants d’IA (MCP) {#ai-assistants-mcp}

Des assistants comme Claude, VS Code ou Cursor se connectent à `https://<mail host>/mcp` et, après que vous les avez autorisés dans le navigateur, lisent et organisent vos courriels, calendriers, contacts et filtres en votre nom. L’envoi exige son propre droit d’accès. Configuration par client, droits d’accès et façon de se déconnecter : [Assistants d’IA](ai-assistants.md).

## Milters, serveurs de politique et analyseurs {#milters-policy-servers-and-scanners}

`haraka/external` relie Haraka à des filtres qui s’exécutent hors de lui. Ajoutez le nom du module d’extension à `config/plugins` et une section à `config/external.ini`; le [README du paquet haraka](../../../packages/kernel/haraka/README.md) (en anglais) liste chaque clé.

- **Milter** (Rspamd, OpenDKIM, clamav-milter, …) : `milter` dans `config/plugins`, puis `[milter.rspamd]` avec `socket = inet:127.0.0.1:11332`. Un milter en panne fait échouer temporairement le courrier, sauf avec `on_error = continue`.
- **Serveur de politique** (postgrey, policyd-spf, …) : `policy`, puis `[policy.postgrey]` avec `socket = unix:/run/postgrey.sock` (vérifié à RCPT; `stage = mail` ou `data` pour les autres points).
- **Analyseur MTA Hooks** (HTTP/JSON, projet Internet degennaro-mta-hooks-02) : `mtahooks`, puis `[mtahooks.<label>]` avec `discovery = https://…/.well-known/mta-hooks` et `token = …`, `socket = unix:/…` pour un analyseur local, ou `command = node /opt/scanner/index.js` pour que Haraka l’exécute sous le modèle de droits d’accès de Node. Chaque ligne `grant[] = /path` autorise un type de changement; sans `relax`, un analyseur ne peut que rendre un verdict plus strict.

## Administration {#admin}

L’interface d’administration affiche aussi la file d’attente (réessayer, lever la quarantaine d’un élément, supprimer) et l’envoi en masse (suspendre, reprendre), les bannissements, les certificats et l’état de santé du serveur. Elle existe en anglais et en français canadien : **Mon compte → Langue** ([Langues](languages.md)). Les mêmes actions se trouvent dans l’API HTTP sous `/api/v1` (informations d’identification d’exploitant); un module d’extension ou un service peut ajouter des routes ([Étendre l’API](plugins/extending-the-api.md)). Des échecs de connexion répétés bannissent l’adresse IP du client pendant un certain temps (`ban.ini`); levez le bannissement sous Bannissements.

Les routes de la file d’attente, de santé et d’explication acceptent `Authorization: Bearer <token>`. Le jeton est `http.ini [admin] token` ou, quand ce champ est vide, celui que le serveur écrit dans `<install dir>/data/admin.token` au premier démarrage avec `http.ini [main] enabled` (lisible seulement par l’utilisateur du serveur). La ligne de commande `haraka` le lit; les scripts sur le serveur le peuvent aussi. Aucune adresse n’est approuvée sans jeton, pas même localhost : un mandataire inverse sur le même hôte fait paraître chaque visiteur comme local. Supprimez le fichier et redémarrez pour le changer. Un jeton dans `<install dir>/admin.token` (4.0.0-alpha.16 et antérieures) passe dans `data/` au prochain démarrage. Le serveur doit pouvoir écrire dans `data/`; le répertoire d’installation lui-même peut appartenir à un autre utilisateur (une image de conteneur).

Derrière un mandataire inverse, définissez `http.ini [main] trusted_proxies` sur l’adresse du mandataire (et `proxy_header = forwarded` s’il envoie l’en-tête `Forwarded` de la RFC 7239); sinon les bannissements et les limites de débit voient chaque visiteur comme le mandataire.

« Se déconnecter partout » (voir [Rester connecté](#staying-signed-in)) met fin à chaque session Web, autorisation OAuth et mot de passe d’application d’un compte : dans les paramètres de la messagerie Web, dans l’interface d’administration (Mon compte, ou la page d’un compte pour les exploitants), ou par `haraka auth -c <dir> user sign-out-everywhere <login>`. Un changement de mot de passe fait la même chose, sauf pour la session en cours et les mots de passe d’application; son formulaire a une case décochée « Révoquer aussi les mots de passe d’application (déconnecter les applications de courriel) » (`user passwd --revoke-app-passwords` en ligne de commande).

## Durabilité (fsync) {#durability-fsync}

Par défaut, Haraka v4 synchronise le courrier sur le disque avant de répondre `250` : le fichier de file d’attente (`queue.ini [main] fsync`) et, pour les boîtes aux lettres locales, le fichier du compte, le blob et le catalogue des blobs (`store.ini [main] fsync`). Les deux valent `true` par défaut.

Définir l’un ou l’autre à `false` sacrifie la durabilité au profit du débit (sous Linux, plusieurs fois plus de messages par seconde sur un stockage réseau) :

| paramètre                        | ce qui n’est plus synchronisé                                                                                                                                                                                                                               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queue.ini [main] fsync = false` | chaque fichier de file d’attente et le répertoire de la file, avant `250` et quand une livraison est enregistrée                                                                                                                                            |
| `store.ini [main] fsync = false` | les fichiers de compte store-sqlite (`synchronous = OFF`), les blobs et répertoires blob-fs, les segments blob-pack, les entrées de répertoire des nouveaux segments et le catalogue (`synchronous = OFF`); ne s’applique qu’aux pilotes SQLite, fs et pack |

- **Plantage du processus** (Haraka tué, mémoire insuffisante, un bogue) : rien n’est perdu. Les données sont dans le cache du système d’exploitation et arrivent sur le disque plus tard.
- **Panne de courant, plantage du noyau, machine virtuelle arrêtée brutalement** : les courriels acceptés dans les dernières secondes peuvent être perdus, après que l’expéditeur a reçu `250`. Les expéditeurs ne les renvoient pas. Un fichier du magasin peut aussi nécessiter la récupération de SQLite au prochain démarrage.

Le serveur consigne un avertissement dans le journal au démarrage pour chaque paramètre désactivé. L’annuaire (`auth.ini`), l’index FTS5 et la maintenance (récupération, compactage) se synchronisent toujours.

### Livraison locale directe (`deliver.ini [main] direct_local`) {#direct-local-delivery-deliverini-main-direct_local}

Avec `direct_local = true` dans `deliver.ini [main]` (`false` par défaut), le courrier SMTP sans relais dont tous les destinataires acceptés sont locaux est livré directement dans le magasin de courrier à la fin de DATA, au lieu d’écrire d’abord un fichier de file d’attente. SMTP ne renvoie `250` qu’après la validation durable du magasin (en respectant `store.ini [main] fsync`). Ce mode élimine les fsync de la file et l’arriéré de traitement de la file, et applique de façon synchrone les refus de quota et de Sieve. Les erreurs transitoires du magasin, les messages différés, les messages mixtes local/distant et `NOTIFY=SUCCESS` reviennent automatiquement à la file, de sorte qu’aucun message n’est perdu ni livré en double. Il consomme moins de processeur et de mémoire par message. Avec `fsync` activé, chaque session attend sa propre validation synchronisée : sous Linux, il accepte donc moins de messages par seconde que la voie de la file ([bancs d’essai](../../BENCHMARKS.md) (en anglais)); avec `fsync = false`, il est plus rapide.

## Sauvegardes {#backups}

`haraka backup` copie l’installation vers une destination; `haraka restore` la remet en place. Les deux s’exécutent sous l’utilisateur propriétaire des données, et `-c <dir>` désigne la racine de l’installation (le répertoire qui contient `config/`), comme pour les autres commandes.

```sh
haraka backup /mnt/backups/haraka        # one backup now
haraka backup s3://my-bucket/haraka      # to a bucket
haraka backup --list /mnt/backups/haraka # the dated sets there
haraka restore /mnt/backups/haraka       # the latest set, into an install with empty directories
haraka restore /mnt/backups/haraka --set 2026-12-01
```

La destination est un répertoire, ou `s3://bucket/prefix`; le compartiment et le préfixe viennent de l’URL, le reste de `store.ini [s3]` (`endpoint`, `region`, `force_path_style`). Les clés viennent de la première de ces sources qui en a :

1. `store.ini [s3]` `access_key_id` et `secret_access_key` (`session_token`).
2. L’environnement : `AWS_ACCESS_KEY_ID` et `AWS_SECRET_ACCESS_KEY` (`AWS_SESSION_TOKEN`).
3. Le rôle de l’instance EC2, par IMDSv2 (`AWS_EC2_METADATA_SERVICE_ENDPOINT` déplace le service de métadonnées). Les clés sont conservées jusqu’à cinq minutes avant leur expiration, et récupérées de nouveau quand S3 les refuse comme expirées. Définissez `[s3] region` sur la région du compartiment.

Une sauvegarde contient les secrets de l’installation : les clés DKIM, les clés TLS et la clé secrète de `auth.ini`. La commande crée les répertoires en `0700` et les fichiers en `0600`. Gardez la destination privée; le chiffrement au repos relève de la destination (chiffrement côté serveur S3, un volume chiffré).

#### Un rôle en ajout seul {#an-append-only-role}

Une sauvegarde ne fait que lister et déposer : elle ne lit ni ne supprime jamais rien à la destination. Un rôle qui ne peut rien faire d’autre empêche un serveur compromis de lire ou de supprimer ses sauvegardes :

<!-- prettier-ignore -->
```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "s3:ListBucket", "Resource": "arn:aws:s3:::my-bucket" },
    { "Effect": "Allow", "Action": ["s3:PutObject", "s3:AbortMultipartUpload"], "Resource": "arn:aws:s3:::my-bucket/haraka/*" }
  ]
}
```

Définissez `keep = 0` (ci-dessous), puisque supprimer d’anciens jeux exige `s3:DeleteObject`, et faites-les expirer avec une règle de cycle de vie sur `haraka/daily/`, jamais sur `haraka/blobs-pack/`. `haraka backup --list` n’exige que `s3:ListBucket`. Une restauration exige `s3:GetObject` : exécutez-la là où vous avez des clés qui peuvent lire.

### Planification {#schedule}

`config/backup.ini` exécute la sauvegarde dans le serveur, comme la collecte des blobs inutilisés :

```ini
[backup]
dest = s3://my-bucket/haraka
interval = 24h
keep = 14
alert_after = 36h
```

Un `dest` vide désactive la planification; `haraka backup <dest>` fonctionne toujours. Une exécution réussie conserve les `keep` jeux quotidiens les plus récents et supprime les plus anciens; `keep = 0` ne supprime rien. Quand la destination refuse les suppressions et que `keep` dépasse 0, l’exécution échoue après que `latest.txt` a été écrit, avec un message qui indique la solution. Une exécution en échec, ou l’absence de succès pendant `alert_after`, envoie un courriel aux exploitants une fois, puis au plus une fois par jour tant qu’elle échoue, et une dernière fois quand une exécution réussit. Le tableau de bord de l’interface d’administration et `GET /api/v1/store/maintenance` montrent la dernière exécution et son erreur. [Toutes les clés](../../reference/generated/config.md) (en anglais).

### Ce qui est copié {#what-is-copied}

Chaque magasin a un contributeur de sauvegarde qui sait le copier de façon cohérente. La commande les exécute en trois phases :

1. Bases de données : chaque base SQLite par la sauvegarde en ligne de SQLite, jamais par un simple `cp` d’un fichier actif. Il s’agit des bases de comptes (courriel, calendriers, contacts, fichiers, compteurs de quota), de `sharing.sqlite` (reconstruisible avec `haraka store verify --repair`), de l’annuaire (utilisateurs, domaines, alias), des listes, de la liste d’exclusion et des jetons de bulk-inject, selon ce qui existe.
2. Blobs : le pack de blobs (`data/blobs-pack/`) ou le magasin fs, après les bases de données, de sorte que chaque blob nommé par une copie de base de données se trouve dans la copie; les blobs en trop sont inoffensifs. L’index du pack et l’index de recherche ne sont pas copiés : une restauration reconstruit le premier, et le serveur le second.
3. Fichiers : `queue/`, `config/`, le répertoire d’archives de conservation, et le reste de `data/` (`booking.key`, `image-proxy.key`, `vapid.json`, `admin.token`).

La collecte des blobs inutilisés pourrait supprimer un blob qu’une copie de base de données plus ancienne nomme encore; la commande la suspend donc depuis avant la première copie de base de données jusqu’à ce que le dernier blob soit copié. Une collecte en cours se termine d’abord, et celle qui arrive à échéance entre-temps s’exécute à son prochain passage. Cela couvre `haraka store gc` et la planification du serveur dans chaque processus de l’installation.

Après la copie, chaque copie de base de données est ouverte et vérifiée (`PRAGMA integrity_check`) et la taille de chaque objet à la destination est comparée. La commande affiche un résumé et se termine avec un code non nul en cas d’échec.

### Ce que contient la destination {#what-the-destination-holds}

```text
blobs-pack/segments/0000000001.seg   blob segments, shared by every set
daily/2026-12-01/manifest.json       the contributors and what each wrote
daily/2026-12-01/<contributor>/...   databases, queue, config and keys, as plain files
latest.txt                           the newest complete set, written last
```

Les segments scellés du pack ne changent jamais : un segment déjà à la destination n’est donc pas renvoyé; le segment auquel le serveur ajoute encore des données est renvoyé quand sa taille diffère. Le compactage réécrit les blobs vivants dans de nouveaux segments et supprime les anciens, et l’exécution suivante envoie les nouveaux; la conservation ne supprime jamais un segment, de sorte que cet espace ne fait que croître. Une deuxième exécution le même jour réécrit le jeu de ce jour : elle fait d’abord pointer `latest.txt` vers le jeu complet précédent (un fichier vide s’il n’y en a pas) et dépose un marqueur d’incomplétude comme `manifest.json`, puis écrase les objets qu’elle écrit et remplace le manifeste en dernier. Les objets de l’exécution précédente qu’elle n’écrit pas de nouveau restent; une restauration ne lit que ce que le manifeste nomme. Les dates sont en UTC. Un jeu dont le manifeste est le marqueur, ou est absent, n’est pas terminé : `--list` affiche `no manifest (unfinished, or not made by haraka backup)` pour lui (aussi pour un jeu écrit par un ancien script), et `restore` le refuse.

Une sauvegarde refuse de démarrer quand la configuration choisit un magasin qu’aucun contributeur ne couvre (`postgres has no backup contributor: install or enable one, or back it up yourself and set [backup] skip = postgres`). Un nom dans `skip` est sauvegardé par vous, et le manifeste l’enregistre. Un module d’extension ajoute un contributeur pour son propre magasin : [Sauvegarder ce qu’un module d’extension stocke](plugins/writing.md#backing-up-what-a-plugin-stores).

### Restauration {#restore}

1. Installez `haraka`, `haraka-suite` et chaque module d’extension dont le jeu nomme le contributeur, et arrêtez le serveur. La restauration lit les modules à charger dans la configuration du jeu.
2. Mettez les mêmes chemins en place : les fichiers de configuration contiennent des chemins absolus (`store.ini`, `queue.ini`), et une restauration écrit chaque fichier au chemin d’où la sauvegarde l’a lu.
3. `haraka restore <dest> -c <root>`. La commande refuse, sans rien changer, quand un répertoire cible n’est pas vide. Elle reconstruit l’index du pack de blobs, vérifie chaque base de données restaurée et affiche les problèmes qu’elle trouve.
4. Démarrez le serveur et exécutez `haraka store verify`.

`haraka store export <login>` n’écrit que les courriels, les calendriers et les contacts; ce n’est pas une sauvegarde.

## Grappe de serveurs {#cluster}

Plusieurs nœuds Haraka peuvent servir les mêmes boîtes aux lettres. Ils partagent une base de données PostgreSQL (magasin de courrier, index de recherche, notifications de changement, annuaire) et un compartiment compatible S3 (corps des messages). Le courrier livré sur un nœud apparaît aussitôt dans IMAP IDLE, la notification poussée JMAP et la messagerie Web de chacun des autres nœuds. Placez les nœuds derrière un équilibreur de charge TCP, ou listez-les tous comme hôtes MX.

`config/store.ini` sur chaque nœud :

```ini
[main]
driver = postgres
blob = s3
search = postgres
notifier = postgres

[postgres]
url = postgres://haraka:secret@db.internal:5432/mail
; schema = haraka_store
; pool_max = 10

[search]
; schema = haraka_search
; ranking = bm25        ; needs the pg_textsearch extension; default tsvector

[s3]
endpoint = https://s3.eu-west-1.amazonaws.com
region = eu-west-1
bucket = example-mail
prefix = blobs/
access_key_id = AKIA...
secret_access_key = ...
; force_path_style = true   ; MinIO, Garage and most non-AWS servers
```

`config/auth.ini` sur chaque nœud, afin que tous les nœuds voient les mêmes utilisateurs et les mêmes sessions Web :

```ini
[directory]
backend = postgres
url = postgres://haraka:secret@db.internal:5432/mail
```

Les secrets peuvent venir de l’environnement : `url = ${env:DATABASE_URL}`, ou remplacez n’importe quelle clé par `HARAKA_STORE__POSTGRES__URL`, `HARAKA_STORE__S3__SECRET_ACCESS_KEY`, et ainsi de suite.

- Chaque nœud crée ou met à niveau les schémas de base de données au démarrage; les nœuds peuvent démarrer ensemble.
- Le recul automatique de l’envoi (un `421` d’un fournisseur qui ralentit les IP d’un nœud) atteint tous les nœuds avec `outbound.ini [shaping] backend = postgres` (ou `redis`, pour Redis ou Valkey) et la même `url` sur chacun.
- Chaque nœud garde sa propre `queue/` et livre le courrier qu’il a accepté. La [sauvegarde](#backups) intégrée couvre les magasins SQLite et fs ou pack. Sauvegardez la base de données avec `pg_dump` et le compartiment avec le versionnage du compartiment, et définissez `backup.ini [backup] skip = postgres, s3` pour la sauvegarde de `queue/` et de `config/`.
- Les sessions Web et les compteurs de bannissement résident dans l’annuaire Postgres (`auth.ini [kv] backend = auto`); Redis/Valkey est facultatif.
- La collecte des blobs inutilisés s’exécute une fois par installation, sur le premier processus, de n’importe quel nœud, qui la réclame (`store.ini [gc] interval`); `haraka store gc` l’exécute à la main.

## Migrer depuis un autre serveur {#migrating-from-another-server}

Copiez les boîtes aux lettres avec imapsync, les contacts et les calendriers par CardDAV/CalDAV, et les filtres Sieve par ManageSieve, sans les mots de passe des utilisateurs : [Migrer depuis Dovecot et Postfix](migrating.md).

## Mise à niveau depuis Haraka v3 {#upgrading-from-haraka-v3}

Le guide de mise à niveau complet est [v3 vers v4 : chaque changement](../../../packages/kernel/haraka/v3-to-v4.md) (en anglais). En bref :

- Les modules d’extension v3 s’exécutent sans changement par la couche de compatibilité : listez-les dans `config/plugins` comme avant.
- Un module qui lève une exception ou rejette donne maintenant un échec temporaire (`451`/`421`), de sorte que le courrier est réessayé et non perdu. Définissez `on_error = continue` pour un module afin de garder le comportement de la v3.
- SMTP plus strict : les commandes envoyées avant la réponse de fin de DATA reçoivent `503`; une fin de ligne LF seule reçoit `500`; un second `MAIL` dans une transaction reçoit `503`; des paramètres MAIL/RCPT inconnus reçoivent `555`.
- Configuration : un `.ini` par service (`smtp.ini`, `imap.ini`, `jmap.ini`, `auth.ini`, `store.ini`, `outbound.ini`, …), vérifié selon un schéma au démarrage; une clé qu’aucun schéma ne définit est un avertissement au démarrage. `haraka config check -c <dir>` signale les deux comme des erreurs. N’importe quelle clé peut être remplacée par `HARAKA_<FILE>__<SECTION>__<KEY>`. Les services démarrent dans l’ordre de `config/services`.
- Le répertoire de file d’attente v3 est lu et livré sur place.

Les questions ouvertes sur la v4 sont dans [Questions ouvertes](../../OPEN-QUESTIONS.md) (en anglais).
