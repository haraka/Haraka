---
sourceHash: "646780c8bc9f"
sections:
  "testing-with-real-clients": "11e866641004"
  "start": "a0739da2acec"
  "client-setup": "e68cd127ac21"
  "checklist": "5df5f1099df7"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd3
---

# Essais avec de vrais clients {#testing-with-real-clients}

Apple Mail, Calendrier et Contacts de macOS et d’iOS sont vérifiés. Thunderbird (ordinateur et Android), K-9 et DAVx⁵
sont laissés à la communauté : signalez vos résultats, avec la liste de vérification ci-dessous, dans un ticket GitHub.

La v4 n’offre pas `XAPPLEPUSHSERVICE` d’Apple : il exige un certificat de notification poussée pour Apple Mail que seul
macOS Server délivrait. Apple Mail d’iOS reçoit tout de même les nouveaux messages tout de suite tant qu’il est ouvert
(IMAP IDLE); en arrière-plan, il les récupère selon sa propre fréquence.

`examples/clients` exécute toute la suite pour de vrais clients de courriel, de calendrier et de contacts, sur vos
appareils, par Tailscale : Apple Mail, Calendrier et Contacts (macOS et iOS), Thunderbird, DAVx⁵ et Thunderbird
pour Android / K-9.

## Démarrer {#start}

Prérequis : Tailscale connecté sur ce Mac et sur chaque appareil, « HTTPS Certificates » activé (Admin console → DNS),
Docker.

Indiquez à l’exemple le nom et les adresses Tailscale de ce Mac, dans l’environnement ou dans
`examples/clients/local.env` (ignoré par git; l’environnement l’emporte) :

```sh
tailscale status --json   # Self.DNSName without the trailing dot: yourmac.tailnet.ts.net
tailscale ip              # 100.x.y.z and fd7a:115c:a1e0::…
cat > examples/clients/local.env <<'EOF'
HARAKA_CLIENTS_HOST=yourmac.tailnet.ts.net
HARAKA_CLIENTS_ADDRS=100.x.y.z,fd7a:115c:a1e0::…
EOF
```

Sans ces valeurs, `npm run dev:clients -- --tailnet` s’arrête et, quand Tailscale répond, affiche ces deux lignes avec les
valeurs de ce Mac. `tailscale cert` émet le certificat de `HARAKA_CLIENTS_HOST`. La configuration suivie dans git,
`examples/clients/config`, contient les valeurs fictives `yourmac.tailnet.ts.net` et `100.64.0.1,fd7a:115c:a1e0::1`;
chaque démarrage l’écrit dans `.work/clients/config` avec les vraies valeurs, alors modifiez `examples/clients/config`
et redémarrez.

```sh
npm run dev:clients -- --tailnet         # Ctrl-C stops the server; Mailpit keeps running
node examples/clients/check.ts --tailnet # in a second terminal: 11 end-to-end checks against the running server
```

Le script vérifie que Tailscale est actif avec ce nom et ces adresses, exécute `tailscale cert` vers
`.work/clients/tls/`, démarre Mailpit (conteneur `docker` `c-clients-mailpit`), démarre le serveur, crée le compte
partagé `support@` ainsi que des exemples de courriels, d’événements et de contacts au premier démarrage, puis affiche
les adresses ci-dessous.

- Tout réinitialiser : arrêtez, `rm -rf .work/clients/{accounts,blobs-pack,search,queue,dkim} .work/clients/*.sqlite*`,
  démarrez.
- Retirer Mailpit : `docker rm -f c-clients-mailpit`.
- Sans `--tailnet`, `npm run dev:clients` écoute sur la boucle locale avec un certificat pour le nom fictif et
  `localhost`, émis par une autorité de certification locale dans `.work/clients-local/tls/ca.crt`, et n’a besoin d’aucune des deux
  variables (pour les vérifications scriptées seulement : `node examples/clients/check.ts`, qui fait confiance à cette
  autorité). Un navigateur de ce Mac lui fait confiance dès que `ca.crt` est ajouté au trousseau; la clé de l’autorité
  n’est pas conservée, de sorte que l’autorité ne garantit que ce seul certificat.

### Ports {#ports}

macOS laisse un processus sans privilèges se lier aux ports inférieurs à 1024 seulement sur l’adresse générique, et
cette configuration ne doit pas écouter sur toutes les interfaces. Chaque point d’écoute se lie donc aux adresses
Tailscale de ce Mac (`HARAKA_CLIENTS_ADDRS`), sur un port 58xxx. Le profil Apple et le fichier d’autoconfiguration de
Thunderbird portent ces ports.

**Apple Mail d’iOS exige IMAPS sur le port 993.** Apple Mail d’iOS 27.2.1 vérifie un compte sur un autre port TLS implicite
(connexion, ID, fermeture), mais ses connexions de synchronisation vers ce port ouvrent TCP sans jamais envoyer de
ClientHello TLS. Dovecot sur un port non standard obtient le même résultat. Le journal affiche
`TLS handshake timeout: the client sent nothing …` pour chaque connexion du téléphone. Activez les ports standards (une
redirection pf sur les adresses Tailscale et la boucle locale, qui exige sudo), puis redémarrez et réinstallez le
profil :

```sh
examples/clients/standard-ports.sh on      # 993 465 587 995 4190 443 → 58993 58465 58587 58995 58190 58443
npm run dev:clients -- --tailnet           # now hands out 993/465/587/995 in the profile and autoconfig
examples/clients/standard-ports.sh off     # undo; status shows the rules
```

Les adresses Web restent sur 58443. Sur ce Mac lui-même (son propre trafic vers son adresse Tailscale passe par
l’interface Tailscale), une connexion directe à un port redirigé comme 58993 expire tant que pf est actif, et 993
fonctionne : configurez les clients de ce Mac à partir d’un profil téléchargé après `on`. `standard-ports.sh test` liste
ce que ce Mac peut joindre.

| Service                                                              | Hôte                     | Port             | Sécurité              |
| -------------------------------------------------------------------- | ------------------------ | ---------------- | --------------------- |
| IMAP                                                                 | `yourmac.tailnet.ts.net` | 58993            | SSL/TLS               |
| SMTP                                                                 | idem                     | 58465 (ou 58587) | SSL/TLS (ou STARTTLS) |
| POP3                                                                 | idem                     | 58995            | SSL/TLS               |
| ManageSieve                                                          | idem                     | 58190            | STARTTLS              |
| HTTPS : messagerie Web, administration, JMAP, CalDAV/CardDAV, profil | idem                     | 58443            | TLS                   |
| MX entrant (pour injecter du courriel venu d’Internet)               | 127.0.0.1                | 58025            | STARTTLS facultatif   |
| SMTP / interface de Mailpit                                          | 127.0.0.1                | 58525 / 58825    |                       |

Les connexions se font avec l’adresse complète et le mot de passe habituel. PLAIN/LOGIN en clair n’est offert
qu’à l’intérieur de TLS.

### Comptes {#accounts}

Le premier démarrage génère les mots de passe dans `.work/clients/logins.json` (`.work/clients-local/` sans
`--tailnet`), et chaque démarrage les affiche.

| Compte               | Notes                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `alice@suite.test`   | alias `postmaster@suite.test`; 2 événements, 2 contacts et 2 messages au premier démarrage                               |
| `bob@suite.test`     |                                                                                                                          |
| `support@suite.test` | partagé, sans mot de passe : alice et bob, par le groupe `helpdesk@` : lecture, écriture, suppression, envoi en tant que |
| `admin@suite.test`   | exploitant, pour `https://yourmac.tailnet.ts.net:58443/admin/`                                                           |

Le courriel destiné à tout autre domaine va à Mailpit (<http://127.0.0.1:58825/>). Simulez du courriel venu de
l’extérieur : `swaks --server 127.0.0.1:58025 --from carol@example.test --to alice@suite.test`. Choisissez un domaine
d’expéditeur sans politique DMARC de rejet : `example.org` et `example.com` publient `p=reject`, de sorte que le MX
refuse le courriel qui prétend en provenir (550 5.7.1).

### Journaux {#logs}

Tout se trouve dans `.work/clients/haraka.log` (et dans le terminal), une ligne par commande ou par requête, chacune
avec un horodatage et l’identifiant de connexion dans le deuxième crochet :

```
2026-…Z [INFO] [8839642F-…] [imap] SELECT tag=c OK ms=0.4
2026-…Z [INFO] [37B270BE-…] [http] PROPFIND /dav/calendars/a…/default/ 207 ms=0.9 user="alice@suite.test" ip=100.x.y.z
2026-…Z [NOTICE] [72350514-…] [smtp] message mid=<…> size=549 rcpts=1/0/0 from=<bob@suite.test> queued
```

- Suivre un client : `grep <connection id> .work/clients/haraka.log`. Trouver ses connexions : `grep 'ip=100.x.y.z'`
  (chaque appareil a sa propre adresse Tailscale).
- Authentifications : `grep 'auth ' …` (`auth failed … reason=` en donne la raison).
- IMAP : `[imap] <COMMAND> tag=… OK|NO|BAD`. Un `NO` ou un `BAD` est la première chose à regarder.
- SMTP et livraison : `[smtp]` (session), `[queue]`, `[deliver]` (dans quel dossier le message est stocké, Sieve),
  `[outbound]` (vers Mailpit). Les transactions portent des identifiants `<conn>.<n>`.
- CalDAV/CardDAV/JMAP : `[http] <METHOD> <path> <status>`; un 4xx ou 5xx sur PUT ou REPORT est le suspect habituel.
- Lignes brutes du protocole : réglez `level=protocol` dans `examples/clients/config/log.ini` et redémarrez.

## Configuration des clients {#client-setup}

### iPhone (Apple Mail, Calendrier, Contacts) {#iphone-mail-calendar-contacts}

1. Dans Safari, ouvrez `https://yourmac.tailnet.ts.net:58443/mobileconfig?email=alice@suite.test` et autorisez le
   téléchargement.
2. Réglages → Profil téléchargé → Installer. Le profil est signé avec le certificat HTTPS de Tailscale (« Signé par »
   suivi de son nom; « Vérifié » avant iOS 18). Saisissez le mot de passe d’alice quand il est demandé (courriel,
   CalDAV, CardDAV).
3. Repérez : un compte de courriel « Haraka v4 (clients) », un compte de calendrier avec « Calendar », un compte de
   contacts avec « Contacts », ainsi que les deux exemples d’événements et de contacts d’alice.
4. En cas d’échec : `grep 'mobileconfig' …` pour le téléchargement; `auth failed` pour un mauvais mot de passe; pour
   « Impossible de vérifier l’identité du serveur », vérifiez que le certificat est celui de Tailscale
   (`.work/clients/tls/`).

**Apple Mail sur iPhone affiche un indicateur d’activité sans fin et le journal n’indique que `TLS handshake timeout: the client sent nothing`** pour
l’adresse du téléphone : le compte utilise un port IMAPS non standard. Activez les ports standards (ci-dessus),
redémarrez `dev:clients`, supprimez le compte (Réglages → Apps → Mail → Comptes) et réinstallez le profil. Une session
de vérification qui se connecte, envoie ID et se ferme est normale : iOS vérifie ainsi le compte.

### Mac (Apple Mail, Calendrier, Contacts) {#mac-apple-mail-calendar-contacts}

Même profil : ouvrez l’adresse dans Safari, puis Réglages Système → Confidentialité et sécurité → Profils (ou
« Profil téléchargé » en haut des Réglages Système) → Installer. Utilisez le profil de bob sur un appareil si vous
voulez voir les deux personnes côte à côte.

### Thunderbird (ordinateur) {#thunderbird-desktop}

1. Configuration du compte : nom, `alice@suite.test`, mot de passe → Configurer manuellement. IMAP `yourmac.tailnet.ts.net`
   58993 SSL/TLS, mot de passe normal; SMTP `yourmac.tailnet.ts.net` 58465 SSL/TLS; nom d’utilisateur
   `alice@suite.test`. Tester de nouveau, Terminé. (L’autoconfiguration est introuvable à partir de l’adresse :
   `suite.test` ne se résout pas. Le fichier se trouve à
   `https://yourmac.tailnet.ts.net:58443/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=alice@suite.test`.)
2. Calendrier : Nouveau calendrier → Sur le réseau → nom d’utilisateur `alice@suite.test`, emplacement
   `https://yourmac.tailnet.ts.net:58443/dav/` → Rechercher des calendriers.
3. Carnet d’adresses : Nouveau carnet d’adresses CardDAV → nom d’utilisateur, adresse
   `https://yourmac.tailnet.ts.net:58443/dav/`.

### Android : DAVx⁵ (calendriers, contacts) {#android-davx⁵-calendars-contacts}

1. Touchez le bouton + (ajouter un compte), puis « Connexion avec une URL et un nom d’utilisateur » : URL de base
   `https://yourmac.tailnet.ts.net:58443/dav/`, utilisateur `alice@suite.test`, mot de passe.
2. Méthode des groupes de contacts : « Les groupes sont des vCards distinctes » (le style d’Apple).
3. Cochez « Calendar » et « Contacts » (le carnet « Directory », en lecture seule, est facultatif), puis synchronisez.
   Ils apparaissent dans les applications de calendrier et de contacts du téléphone.

### Android : Thunderbird pour Android / K-9 Mail {#android-thunderbird-for-android--k-9-mail}

Ajouter un compte → configuration manuelle : IMAP `yourmac.tailnet.ts.net` 58993 SSL/TLS, mot de passe normal, nom
d’utilisateur `alice@suite.test`; SMTP 58465 SSL/TLS, même identifiant de connexion. Push : Paramètres → dossiers → Push
pour la boîte de réception (utilise IDLE).

## Liste de vérification {#checklist}

Vérifié le 1er décembre 2026 : Apple Mail, Calendrier et Contacts de macOS et d’iOS, et la messagerie Web. Thunderbird (ordinateur
et Android), K-9 et DAVx⁵ n’ont pas encore été essayés avec cette configuration; les rapports sont bienvenus.

Faites chaque élément de courriel dans chaque client de courriel que vous configurez; faites les éléments de calendrier
et de contacts dans Calendrier et Contacts d’Apple, DAVx⁵ et la messagerie Web. La colonne « Résultat attendu »
décrit ce à quoi ressemble une réussite; la colonne « Journaux » indique où un échec apparaît.

### Courriel {#mail}

| N°  | À faire                                                                                                          | Résultat attendu                                                                                                                             | Journaux                                                      |
| --- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| M1  | Envoyer alice → bob                                                                                              | Arrive dans la boîte de réception de bob sur tous ses clients; dans le dossier Envoyés d’alice                                               | `[smtp] message … queued`, `[deliver] bob@suite.test: stored` |
| M2  | Recevoir de l’extérieur (`swaks` ci-dessus)                                                                      | Dans la boîte de réception d’alice, avec un en-tête Authentication-Results                                                                   | `[smtp]` sur 127.0.0.1:58025                                  |
| M3  | Répondre au courriel « Welcome » de bob, et à Carol (externe)                                                    | bob reçoit la réponse dans la même conversation; la réponse à Carol apparaît dans Mailpit                                                    | `[outbound] … delivered` vers 127.0.0.1:58525                 |
| M4  | Pièces jointes : envoyer une photo ou un PDF; ouvrir notes.txt à partir de « Welcome »                           | La pièce jointe arrive intacte et s’ouvre                                                                                                    | `[smtp] message … size=`                                      |
| M5  | Drapeaux : marquer comme lu ou non lu, ajouter un drapeau; vérifier sur un autre client                          | L’état suit en quelques secondes                                                                                                             | `[imap] STORE tag=… OK`                                       |
| M6  | Déplacer vers un nouveau dossier; créer, renommer, supprimer un dossier                                          | Même résultat sur chaque client                                                                                                              | `[imap] MOVE`/`CREATE`/`RENAME`                               |
| M7  | Supprimer, puis vider la corbeille                                                                               | Message disparu partout                                                                                                                      | `[imap] EXPUNGE` / `UID EXPUNGE`                              |
| M8  | Rechercher (objet, expéditeur, mot du corps du message)                                                          | Résultats du côté serveur (iOS « Recherche sur le serveur »)                                                                                 | `[imap] SEARCH tag=… OK ms=` (repérer les lents)              |
| M9  | Push IDLE : laisser un client ouvert, lui envoyer un courriel                                                    | Apparaît en 2 secondes environ sans actualisation (Apple Mail d’iOS : le push n’est pas offert aux serveurs tiers; il récupère les messages) | `[imap] IDLE tag=… OK` quand le client quitte l’attente       |
| M10 | Messagerie Web → Paramètres → Réponse d’absence : activée; envoyer un courriel à alice depuis bob                | bob reçoit une seule réponse automatique, le deuxième courriel n’en reçoit aucune                                                            | `[deliver]`, `vacation`                                       |
| M11 | Messagerie Web → Paramètres → Filtres : « l’objet contient invoice → dossier Invoices »; envoyer un tel courriel | Arrive dans Invoices                                                                                                                         | `[deliver] stored in Invoices`                                |
| M12 | ManageSieve (module complémentaire Sieve de Thunderbird ou `sieve-connect`) sur 58190                            | Liste le script que la messagerie Web a écrit                                                                                                | `[managesieve]`                                               |

### Calendrier {#calendar}

| N°  | À faire                                                                                     | Résultat attendu                                                                          | Journaux                                                            |
| --- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| C1  | Créer un événement sur le téléphone                                                         | Apparaît sur le Mac et dans le calendrier de la messagerie Web                            | `[http] PUT /dav/calendars/… 201`                                   |
| C2  | Récurrence : événement hebdomadaire; l’événement « Team standup » fourni (lun., mer., ven.) | Occurrences partout, aux mêmes heures (fuseaux horaires)                                  | `REPORT … 207`                                                      |
| C3  | Modifier une occurrence (déplacer une réunion « standup »)                                  | Seul ce jour bouge, sur chaque client                                                     | `PUT … 204` avec le même fichier                                    |
| C4  | Inviter bob à un événement en tant qu’alice                                                 | Invitation dans le calendrier de bob (et dans la boîte de réception de la messagerie Web) | `[http] PUT … 201`, lignes de planification                         |
| C5  | bob accepte (iOS, Mac ou messagerie Web)                                                    | L’événement d’alice indique que bob a accepté                                             | `PUT /dav/calendars/<bob>/…`, puis la copie d’alice est mise à jour |
| C6  | Inviter une adresse externe                                                                 | Un courriel iMIP avec un fichier .ics dans Mailpit                                        | `[outbound]`                                                        |
| C7  | Rappels : l’événement « Dentist » fourni a un rappel de 30 min; en ajouter un               | La notification se déclenche sur l’appareil                                               | (côté appareil; vérifier que le VALARM est dans le PUT)             |
| C8  | Supprimer un événement                                                                      | Disparu partout                                                                           | `DELETE … 204`                                                      |

### Contacts {#contacts}

| N°  | À faire                                                                                         | Résultat attendu                                              | Journaux                                                                      |
| --- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| K1  | Créer un contact                                                                                | Apparaît sur les autres clients et dans la messagerie Web     | `PUT /dav/addressbooks/… 201`                                                 |
| K2  | Modifier (téléphone, adresse)                                                                   | La modification se synchronise                                | `PUT … 204`                                                                   |
| K3  | Ajouter une photo                                                                               | La photo se synchronise dans les deux sens                    | taille du `PUT` dans `ms=`; un 413 signifie que la photo est trop volumineuse |
| K4  | Groupes : créer un groupe (Contacts sur Mac / DAVx⁵ « vCards distinctes »), ajouter des membres | Le groupe et ses membres se synchronisent                     | `PUT` de la fiche du groupe                                                   |
| K5  | Carnet « Directory »                                                                            | Le carnet « Directory », en lecture seule, liste alice et bob | `PROPFIND …/directory/`                                                       |

### Partage {#sharing}

| N°  | À faire                                                                                                                                                                    | Résultat attendu                                                                                                                              | Journaux                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| S1  | Messagerie Web en tant qu’alice : dossier → Partager → bob, lecture                                                                                                        | bob : barre latérale de la messagerie Web, sous Alice; IMAP `Other Users/alice@suite.test/<folder>` (s’abonner dans le client)                | `[http] POST /jmap…`, `[imap] LIST` de bob                                           |
| S2  | bob essaie de supprimer ou de déplacer un message à cet endroit                                                                                                            | Refusé (erreur de droit d’accès, ou pas de bouton de suppression)                                                                             | `[imap] … NO [NOPERM]`                                                               |
| S3  | alice partage son calendrier avec bob, en lecture seule                                                                                                                    | bob le voit (messagerie Web; Calendrier d’Apple par la délégation ou la liste partagée; DAVx⁵ après actualisation) et ne peut pas le modifier | `PROPFIND /dav/calendars/<alice>/` par bob                                           |
| S4  | Délégation : messagerie Web → Paramètres → Délégation, donner à bob « Peut envoyer de ma part »                                                                            | Le sélecteur « De » de bob propose alice; le destinataire voit « bob de la part d’alice »                                                     | contrôle d’expéditeur `[smtp]` (550 5.7.1 en cas de refus)                           |
| S5  | support@ : dans la barre latérale de la messagerie Web, Support → Gérer → afficher la boîte de réception; dans les clients IMAP, `Shared Folders/support@suite.test/INBOX` | Le courriel « printer » de Carol; envoyer depuis support@ (sélecteur De ou identité du client IMAP)                                           | `[deliver] support@suite.test: stored`; envoi en tant que : De support@, sans Sender |

Signalez un échec avec le numéro de l’élément, le client et l’identifiant de connexion tiré du journal.
