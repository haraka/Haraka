---
sourceHash: "70c60fc7f877"
sections:
  "migrating-mailboxes-into-haraka-v4": "03568920c6d0"
  "prerequisites": "9fe933550a53"
  "create-the-accounts": "eae04e9f2019"
  "enable-impersonation": "90c1674bce4d"
  "copy-one-mailbox": "464acd83c579"
  "copy-all-mailboxes": "38c89a89c312"
  "cutover": "4597a8987cff"
  "contacts-and-calendars": "a4173a0ba6de"
  "sieve-filters": "bf18c1da2794"
  "what-does-not-transfer": "78d568dbb70b"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd1
---

# Migrer des boîtes aux lettres vers Haraka v4 {#migrating-mailboxes-into-haraka-v4}

Copiez le courrier de chaque personne depuis l’ancien serveur IMAP avec [imapsync](https://imapsync.lamiral.info/), sans
connaître les nouveaux mots de passe : l’exploitant se connecte à Haraka _en tant que_ chaque personne (authzid SASL PLAIN,
RFC 4616). Les commandes imapsync, sieve-connect, vdirsyncer et curl ci-dessous ont été exécutées entre deux installations
Haraka v4 (imapsync 2.326 de l’image Docker `gilleslamiral/imapsync`).

## Prérequis {#prerequisites}

- Haraka v4 installé et joignable sur IMAPS (993) et ManageSieve (4190), avec les domaines ajoutés
  ([Domaines et utilisateurs](README.md#domains-and-users)). Gardez le MX sur l’ancien serveur pour
  l’instant.
- imapsync sur une machine qui joint les deux serveurs : un paquet (`brew install imapsync`, `apt install imapsync`) ou
  `docker run --rm gilleslamiral/imapsync imapsync …`.
- Pour chaque personne, un accès à l’ancien serveur : son mot de passe, un mot de passe d’application, ou une connexion
  d’administration que l’ancien serveur accepte avec un authzid (utilisateurs maîtres de Dovecot :
  `--authuser1 master --password1 … --authmech1 PLAIN`).
- Une connexion d’exploitant sur Haraka. Si TOTP est activé pour elle, utilisez un mot de passe d’application avec les portées `imap` et
  `sieve`.

## Créer les comptes {#create-the-accounts}

Haraka ne stocke que des valeurs de hachage scrypt. Il ne peut pas importer les valeurs de hachage de mots de passe d’un
autre serveur (bcrypt `$2y$`, crypt `$5$`/`$6$`, argon2, Dovecot `{SHA512-CRYPT}`, `{BLF-CRYPT}`, `{ARGON2ID}`,
`{SSHA512}`), donc chaque compte reçoit un nouveau mot de passe. Créez les comptes sans mot de passe, migrez, puis définissez
ou remettez les mots de passe au moment de la bascule. Les personnes dont les mots de passe se trouvent dans LDAP les
gardent avec `auth.ini [directory] backend = ldap`.

Les commandes s’exécutent sous l’utilisateur du serveur (`haraka` dans
[Un serveur de courriel en 15 minutes](start/mail-server.md#install)).

```sh
sudo -u haraka haraka-suite auth -c /srv/haraka domain add example.com      # once per domain
while read -r login; do
  sudo -u haraka haraka-suite auth -c /srv/haraka user add "$login"
done < logins.txt
```

Un domaine ajouté ici reçoit `postmaster@` et `abuse@`, des alias du premier exploitant;
`sudo -u haraka haraka-suite roles ensure -c /srv/haraka` les ajoute aux domaines qui n’en ont pas.

`user add … --password-stdin` définit un mot de passe à partir de l’entrée standard; `user passwd <login> --password-stdin`
en définit un plus tard. L’API d’administration accepte la même chose : `POST /api/v1/directory/principals` avec
`{"name": "...", "emails": [...], "password": "..."}`.

## Activer l’emprunt d’identité {#enable-impersonation}

Dans `config/auth.ini`, puis redémarrez Haraka :

```ini
[main]
impersonation = true
```

Un exploitant peut alors se connecter en tant que n’importe quelle personne par IMAP, POP3 et ManageSieve; l’administration
d’un locataire, en tant que les personnes de son propre locataire. SMTP et le Web ne l’autorisent jamais. Chacune de ces
connexions consigne une ligne au journal
(`auth ok … user="admin@example.com" impersonating="alice@example.com" protocol=imap ip=…`) et est comptée dans
`haraka_auth_impersonations_total`.

## Copier une boîte aux lettres {#copy-one-mailbox}

Simulation d’abord; elle énumère les dossiers et ce qu’elle copierait :

```sh
imapsync \
  --host1 old.example.com --ssl1 --user1 alice@example.com --password1 'old-password' \
  --host2 mail.example.com --ssl2 --user2 alice@example.com \
  --authuser2 admin@example.com --passfile2 admin.pass --authmech2 PLAIN \
  --automap --syncinternaldates --dry
```

- `--ssl1`/`--ssl2` : IMAPS sur le port 993 (ajoutez `--port1`/`--port2` pour d’autres ports).
- `--user2` est la boîte aux lettres; `--authuser2` et `--passfile2` (ou `--password2`) sont la connexion de l’exploitant.
  `--authmech2 PLAIN` est obligatoire : seul PLAIN transporte l’authzid.
- `--automap` fait correspondre les dossiers à usage spécial (`Sent Items`, `Deleted Items`, `[Gmail]/Sent Mail` …) aux
  `Sent`, `Trash`, `Junk`, `Drafts`, `Archive` de Haraka. Faites correspondre à la main tout autre dossier :
  `--f1f2 'Sent Messages=Sent'`. Ignorez des dossiers avec `--exclude '^Calendar$'`. Depuis Gmail, ajoutez `--gmail1`.
- `--syncinternaldates` conserve les dates de réception; les drapeaux (`\Seen`, `\Flagged`, mots-clés) sont copiés par
  défaut.

Relancez sans `--dry`. Le sommaire se termine par `Detected 0 errors`, et `Final difference host2 - host1` montre 0 message.

## Copier toutes les boîtes aux lettres {#copy-all-mailboxes}

`users.csv` contient `old login;old password;new login` par ligne :

```sh
while IFS=';' read -r user1 pass1 user2; do
  imapsync \
    --host1 old.example.com --ssl1 --user1 "$user1" --password1 "$pass1" \
    --host2 mail.example.com --ssl2 --user2 "$user2" \
    --authuser2 admin@example.com --passfile2 admin.pass --authmech2 PLAIN \
    --automap --syncinternaldates \
    < /dev/null > "sync-$user2.log" 2>&1 || echo "$user1" >> failed.txt
done < users.csv
```

`< /dev/null` empêche imapsync de lire le reste du CSV. Relancez la boucle pour les personnes de `failed.txt`. Chaque
exécution ne copie que ce qui manque, donc la boucle peut tourner chaque jour jusqu’à la bascule. Un mauvais mot de passe
d’exploitant fait échouer toutes les connexions, et après quelques-unes le service de bannissement bloque l’hôte imapsync
(la page Bannissements de l’interface d’administration le lève).

## Bascule {#cutover}

1. Un jour à l’avance, abaissez le TTL des enregistrements MX (et des noms d’hôte des clients) à 300 secondes.
2. Faites pointer le MX (ainsi que `autoconfig`, les enregistrements SRV et les noms d’hôte des clients) vers Haraka.
   Publiez les enregistrements DNS que Haraka affiche pour chaque domaine
   ([Configurer le DNS](README.md#setting-up-dns)).
3. Quand l’ancien serveur ne reçoit plus de courrier, exécutez la boucle une dernière fois : l’écart final.
4. Réglez `impersonation = false` (ou retirez-le) dans `auth.ini` et redémarrez. Les connexions imapsync en tant
   qu’exploitant échouent désormais.
5. Remettez aux personnes leurs nouveaux mots de passe; leurs clients ont besoin du nouveau serveur et du nouveau mot de
   passe.

## Contacts et calendriers {#contacts-and-calendars}

Avec un mot de passe d’application (portée `http`) de la personne de chaque côté. Un exploitant peut en créer un pour la
personne : `sudo -u haraka haraka-suite auth -c /srv/haraka app-password alice@example.com --label migration --scope http`;
supprimez-le ensuite.

- **Fichiers** : exportez `.vcf` et `.ics` depuis l’ancien serveur ou client, et importez-les dans un client connecté au
  nouveau compte (Contacts et Calendrier d’Apple, Thunderbird). CardDAV et CalDAV acceptent une entrée par téléversement :

  ```sh
  curl -u alice@example.com:<app password> -T card.vcf -H 'Content-Type: text/vcard' \
    https://mail.example.com/dav/addressbooks/<account>/default/<uid>.vcf
  ```

  `<account>` se trouve dans le `current-user-principal` de `PROPFIND https://mail.example.com/dav/`
  (`/dav/principals/<account>/`); les calendriers sont à `/dav/calendars/<account>/default/<uid>.ics`.

- **[vdirsyncer](https://vdirsyncer.pimutils.org/)** copie les collections d’un serveur à l’autre. Mettez l’ancien côté en
  lecture seule pour que rien ne revienne :

  ```ini
  [general]
  status_path = "~/.vdirsyncer/status/"

  [pair contacts]
  a = "old_contacts"
  b = "new_contacts"
  collections = [["contacts", "<old address book>", "default"]]
  conflict_resolution = "a wins"
  partial_sync = "ignore"

  [storage old_contacts]
  type = "carddav"
  read_only = true
  url = "https://old.example.com/dav/"
  username = "alice@example.com"
  password = "<old app password>"

  [storage new_contacts]
  type = "carddav"
  url = "https://mail.example.com/dav/"
  username = "alice@example.com"
  password = "<new app password>"
  ```

  Calendriers : pareil avec `caldav` et le calendrier `default` de Haraka. Exécutez `vdirsyncer discover`, puis
  `vdirsyncer sync`.

## Filtres Sieve {#sieve-filters}

[sieve-connect](https://github.com/philpennock/sieve-connect) par ManageSieve, en tant que la personne sur l’ancien serveur
et en tant qu’exploitant sur Haraka :

```sh
sieve-connect --server old.example.com --user alice@example.com --list
sieve-connect --server old.example.com --user alice@example.com \
  --download --remotesieve filters --localsieve alice.sieve
sieve-connect --server mail.example.com --user admin@example.com --authzid alice@example.com --authmech PLAIN \
  --upload --localsieve alice.sieve --remotesieve filters
sieve-connect --server mail.example.com --user admin@example.com --authzid alice@example.com --authmech PLAIN \
  --activate --remotesieve filters
```

`--passwordfd 0 < admin.pass` lit le mot de passe depuis un fichier. Les scripts qui utilisent des extensions que Haraka ne prend
pas en charge échouent au téléversement avec la raison : corrigez-les et téléversez-les de nouveau.

## Ce qui ne se transfère pas {#what-does-not-transfer}

- Mots de passe, mots de passe d’application, TOTP et clés d’accès : chaque personne se connecte avec un nouveau mot de passe
  et les configure de nouveau.
- Paramètres côté serveur hors Sieve : réponses d’absence conservées dans les paramètres propres de l’ancien serveur, règles de
  transfert, entraînement antipourriel et listes d’autorisation et de blocage.
- Dossiers partagés et leurs droits d’accès (ACL) : copiez les boîtes aux lettres partagées comme des comptes à part et
  partagez-les de nouveau.
- UID des messages : les clients téléchargent de nouveau le courrier après la bascule.
- Délégations, listes de diffusion et alias : recréez-les (`haraka-suite auth … alias add`, groupes de l’interface
  d’administration).
