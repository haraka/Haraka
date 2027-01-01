---
sourceHash: "f124b5488f28"
sections:
  "a-mail-server-in-15-minutes": "4a4e2f3a86a6"
  "what-you-need": "f7316c2c7c4b"
  "install": "173c7339b0fd"
  "run-it-as-a-service": "78e0a036a805"
  "dns": "d757838618bd"
  "tls-with-lets-encrypt": "1b62b17af7eb"
  "first-sign-in": "39d06efcc524"
  "phones-and-desktops": "26af61ed1d11"
  "next": "5cd539ae1f95"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd1
---

# Un serveur de courriel en 15 minutes {#a-mail-server-in-15-minutes}

Installez Haraka v4 sur un serveur Linux et obtenez un service de courriel qui fonctionne pour votre domaine : DNS, un certificat Let’s Encrypt,
la messagerie Web, et des téléphones et des ordinateurs configurés à partir d’une adresse courriel.

## Ce dont vous avez besoin {#what-you-need}

- Un serveur Linux avec Node 24.22 ou plus récent et une adresse publique. Ports entrants 25, 80, 443, 465, 587 et 993
  ouverts; 143, 110/995 et 4190 pour les clients plus anciens et Sieve. Le port 25 sortant doit aussi être ouvert : beaucoup
  de services infonuagiques le bloquent pour les nouveaux comptes
  ([DNS inverse et port 25](../README.md#reverse-dns-and-port-25)).
- Un domaine dont vous pouvez modifier le DNS. Les exemples utilisent `example.com`, l’hôte `mail.example.com` et l’adresse
  `203.0.113.10`.

Les paquets de Node des distributions sont trop anciens (12 à 18). Sur RHEL, AlmaLinux ou Rocky Linux 9, installez le module :

```sh
sudo dnf module install nodejs:24
```

Ailleurs, installez la plus récente version de Node 24 depuis nodejs.org dans `/usr/local` et vérifiez sa somme SHA-256 (sur
arm64, écrivez `linux-arm64` à la place de `linux-x64`). Si un Node plus ancien y est déjà installé, exécutez d’abord
`sudo rm -rf /usr/local/lib/node_modules/npm`, sinon npm ne fonctionne plus (`Class extends value undefined`) :

```sh
cd /tmp
V=$(curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt | awk '/linux-x64.tar.xz/{print $2}')
curl -fsSLO https://nodejs.org/dist/latest-v24.x/$V
curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt | grep " $V\$" | sha256sum -c -
sudo tar -xJf $V -C /usr/local --strip-components=1 --no-same-owner --exclude='*.md' --exclude=LICENSE
node -v
```

## Installation {#install}

```sh
sudo npm i -g haraka-suite
sudo useradd --system --create-home --home-dir /srv/haraka haraka
sudo -u haraka haraka-suite quickstart example.com --dir /srv/haraka --ip 203.0.113.10
```

Si l’utilisateur `haraka` existe déjà (une installation v3), `useradd` échoue : créez plutôt le répertoire avec
`sudo install -d -o haraka -g haraka /srv/haraka`. Chaque commande qui lit `/srv/haraka` s’exécute sous l’utilisateur
`haraka`. Sur les systèmes de la famille RHEL, le `secure_path` de sudo omet `/usr/local/bin`, où npm installe
`haraka-suite` quelle que soit la provenance de Node : écrivez chaque `sudo -u haraka haraka-suite …` de cette page sous la
forme `sudo -u haraka env "PATH=$PATH" haraka-suite …` et, avec Node de nodejs.org, `sudo npm …` sous la forme
`sudo env "PATH=$PATH" npm …`. L’unité systemd ci-dessous n’a pas besoin de changement.

Quickstart écrit l’installation dans `/srv/haraka` et affiche :

- le premier exploitant, `admin@example.com`, et son mot de passe, affiché une seule fois (`--password-file <path>` l’écrit
  plutôt dans un fichier);
- les URL de l’interface d’administration, de la messagerie Web, de CalDAV/CardDAV et du profil Apple;
- les enregistrements DNS à publier, et une vérification de chacun sur les serveurs de noms propres à la zone : `missing`
  tant que vous ne l’avez pas publié, `wrong` quand le domaine a déjà un enregistrement différent. Interroger directement
  les serveurs de noms ne laisse aucune réponse « aucun enregistrement » dans le cache DNS du serveur.

Indiquez `--ip` une fois par adresse publique, IPv6 comprise : elles vont dans les enregistrements A/AAAA et SPF. Avec une
adresse IPv6, chaque point d’écoute se lie à `::`, ce qui, sous Linux, couvre aussi IPv4; sans elle, à `0.0.0.0`.
`--listen <address>` en définit une autre. `--host` change le nom d’hôte (par défaut `mail.<domain>`).
`haraka-suite quickstart --help` énumère le reste.

## Exécuter en tant que service {#run-it-as-a-service}

`/etc/systemd/system/haraka.service` :

```ini
[Unit]
Description=Haraka mail server
After=network-online.target
Wants=network-online.target

[Service]
User=haraka
ExecStart=/usr/bin/env haraka-suite -c /srv/haraka
SyslogIdentifier=haraka
AmbientCapabilities=CAP_NET_BIND_SERVICE
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now haraka
journalctl -u haraka -f
```

`CAP_NET_BIND_SERVICE` permet à l’utilisateur `haraka` de se lier aux ports inférieurs à 1024. Le journal se termine par une
ligne `listening:` qui nomme chaque port. `sudo -u haraka haraka-suite config check -c /srv/haraka` valide les fichiers de
configuration sans démarrer le serveur; une valeur ou une clé que le schéma n’accepte pas est une erreur, avec son fichier
et sa ligne.

## DNS {#dns}

Publiez les enregistrements que quickstart a affichés : MX, A/AAAA pour l’hôte de messagerie, SPF, DKIM, DMARC, MTA-STS,
TLS-RPT et les enregistrements de découverte des clients (SRV, `autoconfig`, `autodiscover`). L’interface d’administration
le fait pour vous sur Route 53 et Cloudflare, et fournit un fichier de zone pour tout autre hébergeur DNS : connectez-vous
à `https://mail.example.com/admin/` en tant que `admin@example.com`, puis ouvrez **Domaines** → `example.com`. Le
certificat est encore autosigné, alors acceptez cette fois l’avertissement du navigateur.

Demandez ensuite à votre hébergeur de faire pointer l’enregistrement PTR de `203.0.113.10` vers `mail.example.com`. Les
serveurs de réception classent comme pourriel ou refusent le courriel provenant d’une adresse qui n’en a pas.

L’onglet **DNS** de la page du domaine vérifie chaque enregistrement en direct et indique quoi changer; un enregistrement publié mais encore
masqué par un cache DNS reste vert, avec une note neutre de propagation, pendant au plus la durée du TTL négatif de la zone. Le serveur vérifie de
nouveau toutes les heures et affiche une bannière tant qu’un problème subsiste. Détails :
[Configurer le DNS](../README.md#setting-up-dns).

## TLS avec Let’s Encrypt {#tls-with-lets-encrypt}

Dès que l’enregistrement A et les noms `mta-sts`, `autoconfig` et `autodiscover` pointent vers le serveur, activez ACME dans
`/srv/haraka/config/onboard.ini` :

```ini
[acme]
enabled=true
```

```sh
sudo systemctl restart haraka
```

Quickstart a déjà écrit `email=postmaster@example.com` et `listen` sur le port 80, où le défi HTTP-01 reçoit sa réponse. Au
démarrage, le serveur commande un certificat pour l’hôte de messagerie et pour les noms de client de chaque domaine qu’il
héberge, le sert sur chaque port TLS et le renouvelle 30 jours avant son expiration. **Certificats**, dans l’interface
d’administration, le montre. Pour utiliser plutôt votre propre certificat, laissez ACME désactivé et remplacez
`config/tls_key.pem` et `config/tls_cert.pem`.

Un nom n’est commandé qu’une fois résolu par les serveurs de noms de la zone et, si `[dns] check_resolvers` liste des
résolveurs indépendants, par l’un d’eux. D’ici là, la fenêtre de publication affiche **En attente du DNS** et la
vérification DNS commande le certificat d’elle-même dès que le nom apparaît. Let’s Encrypt n’accepte que cinq validations
échouées par nom et par heure : une commande échouée est reprise après 15 minutes, puis 30, 60, et ainsi de suite jusqu’à
6 heures, et jamais plus de `max_failures_per_hour` (3) fois par heure. La fenêtre dit en mots simples pourquoi la commande
a échoué et quand aura lieu le prochain essai; le texte de l’autorité se trouve sous **Détails**. Le calendrier est
conservé dans `acme/failures.json` et survit aux redémarrages.

## Première connexion {#first-sign-in}

1. Ouvrez `https://mail.example.com/admin/`, connectez-vous en tant que `admin@example.com` et changez le mot de passe sous
   **Mon compte**.
2. Ajoutez les personnes : **Comptes** → ajouter, avec un mot de passe et un quota. Depuis la ligne de commande :
   `echo 'their-password' | sudo -u haraka haraka-suite auth -c /srv/haraka user add alice@example.com --password-stdin`.
3. Ouvrez `https://mail.example.com/webmail/` et connectez-vous avec l’une d’elles. Envoyez un message à une adresse chez un
   grand fournisseur de courriel et regardez-y ses en-têtes : `dkim=pass`, `spf=pass` et `dmarc=pass` signifient que le DNS
   est correct.

## Téléphones et ordinateurs {#phones-and-desktops}

Les clients se configurent d’eux-mêmes à partir de l’adresse courriel et du mot de passe :

- **iPhone, iPad, Mac** : ouvrez `https://mail.example.com/mobileconfig?email=alice@example.com` dans Safari et installez le
  profil. Il ajoute le courriel, les calendriers et les contacts.
- **Thunderbird, Outlook** : ajoutez le compte avec l’adresse; ils trouvent les paramètres grâce à `autoconfig` et
  `autodiscover`.

Chaque personne devrait utiliser un mot de passe d’application par appareil (interface d’administration → **Mon compte** →
mots de passe d’application). Paramètres manuels, calendriers, contacts et Android :
[Clients de courriel](../README.md#mail-clients) et
[Calendriers et contacts](../README.md#calendars-and-contacts).

## Suite {#next}

- [Sauvegardes](../README.md#backups) : `haraka backup` et `haraka restore`.
- [Migrer depuis Dovecot et Postfix](../migrating.md) : boîtes aux lettres, contacts, calendriers et filtres.
- [Guides](../guides.md) : filtres Sieve, réponses automatiques d’absence et tous les autres sujets.
