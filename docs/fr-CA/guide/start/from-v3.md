---
sourceHash: "d4d557d84863"
sections:
  "coming-from-haraka-v3": "89f9b4e4588a"
  "run-it-beside-v3-before-you-move-traffic": "c1227b1e30b6"
  "switch": "6034760a5291"
  "what-stays-the-same": "fa90c5584133"
  "what-changes": "8a16db95301a"
  "going-back-to-v3": "8fa255347bb9"
  "mailboxes-too": "9f79045a6471"
  "new-plugins": "02190dd50fb3"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd1
---

# Si vous venez de Haraka v3 {#coming-from-haraka-v3}

Haraka v4 exécute tel quel un répertoire d’installation v3 : les mêmes `config/`, `plugins/` et `node_modules/`, et la file
d’attente de v3. v4 demande Node 24.22 ou plus récent, sur lequel v3 fonctionne aussi. v3 3.5.5 exige déjà Node 24 (ses
`engines` npm), donc ses installations l’ont, sauf si `node -v` affiche une version antérieure à 24.22. Avec v3 3.4 ou plus
ancien, mettez d’abord Node à niveau ([installez-le](mail-server.md#what-you-need)).

## Faites-le fonctionner à côté de v3 avant de déplacer le trafic {#run-it-beside-v3-before-you-move-traffic}

Un `npm i -g haraka@4` global (`haraka@next` jusqu’à la 4.0.0) remplace la commande `haraka` de v3. `npx` exécute v4 sans
l’installer, donc v3 continue de fonctionner :

```sh
npx -y haraka@next config check -c /etc/haraka
```

`config check` repère chaque module d’extension de `config/plugins` et valide les fichiers de configuration des services et
des modules d’extension configurés, sans rien démarrer. Un paramètre v3 que v4 n’utilise pas donne une ligne `note:` qui en
indique la raison ou son remplacement v4; toute autre clé que v4 ne définit pas donne une ligne `error:` (au démarrage, seul
un avertissement est émis). Le fichier ini propre à un module d’extension v3 n’a pas de schéma et figure comme non vérifié.

## Basculer {#switch}

```sh
sudo npm i -g haraka@next
sudo chown -R haraka: /etc/haraka
sudo -u haraka haraka config check -c /etc/haraka
```

À partir de la 4.0.0, le paquet est `haraka@4`. Faites de l’utilisateur vers lequel v3 a basculé (ici `haraka`) le
propriétaire du répertoire d’installation, du répertoire de la file d’attente et des fichiers de clés, car v3 les lisait en
tant que root avant de changer d’utilisateur. `config check` exécuté sous cet utilisateur ouvre les fichiers de clés et
vérifie qu’il peut écrire dans les répertoires d’installation et de file d’attente. `haraka -o -c /etc/haraka` indique où se
trouve chaque ligne de `config/plugins` : dans le `plugins/` de l’installation, dans `node_modules` ou parmi les modules
intégrés.

Exécutez-le ensuite depuis une unité systemd sous cet utilisateur, avec `ExecStart=/usr/bin/env haraka -c /etc/haraka`
([Exécuter en tant que service](mail-server.md#run-it-as-a-service)).

## Ce qui reste identique {#what-stays-the-same}

- Les modules d’extension v3, les vôtres et les paquets npm `haraka-plugin-*`, s’exécutent tels quels. Leurs suites de tests
  aussi, avec `@haraka/test-fixtures` (ou `haraka-test-fixtures`), le remplaçant compatible de v4
  ([README des tests](../../../../packages/kernel/testing/README.md) (en anglais)).
- Les fichiers de configuration et leurs clés. v4 lit chaque clé v3 qu’il remplace (`smtp.ini listen`, `connection.ini`,
  `outbound.ini`, `tls.ini`, …).
- Le répertoire de la file d’attente, dont les messages sont livrés sur place, et les options de ligne de commande `-l`, `-o`,
  `-t`, `--qlist`, `--qstat`, `--qunstick`. Les options de file d’attente passent par l’API d’administration : définissez
  `http.ini [main] enabled=true`, que l’installation v3 laisse désactivé, et redémarrez Haraka. Exécutez-les sous
  l’utilisateur du service, qui peut lire le jeton d’administration : `sudo -u haraka haraka --qstat -c /etc/haraka`.

## Ce qui change {#what-changes}

- Un module d’extension qui lève une erreur, rejette ou dépasse son délai répond `451` (`421` à la connexion), donc le
  client réessaie. v3 poursuivait le traitement ou plantait. `on_error=continue` sur sa ligne de `config/plugins` rétablit le comportement
  de v3.
- SMTP plus strict : une ligne de commande qui se termine par un LF seul reçoit `500`, les paramètres MAIL/RCPT inconnus
  reçoivent `555`, les réponses portent des codes d’état améliorés.
- Chaque fichier de configuration est vérifié au démarrage par rapport à un schéma, et toute clé peut provenir de
  l’environnement (`HARAKA_SMTP__MAIN__NODES`).
- Avec `http.ini [main] enabled=true` : métriques Prometheus à `/api/v1/metrics` et API d’administration. Traces
  OpenTelemetry avec `otel` dans `config/services` (installez `@haraka/otel`).
- v4 n’abandonne pas ses privilèges : `smtp.ini [main] user` ou `group` empêche le démarrage. Retirez-les et démarrez Haraka
  sous cet utilisateur, comme le fait l’unité systemd (`User=`, et `AmbientCapabilities=CAP_NET_BIND_SERVICE` pour le port
  25). Un démarrage en root consigne un avertissement au journal.
- `spf`, `dkim`, `arc`, `dmarc`, `dkim_sign` et `rspamd` sont intégrés. Un `haraka-plugin-<name>` installé l’emporte encore
  sur le module intégré du même nom.
- DKIM : v3 3.5.5 installait haraka-plugin-dkim avec lui-même, et le basculement retire cette copie. `dkim` dans
  `config/plugins` charge alors le module intégré, qui vérifie et, avec `dkim.ini [sign] enabled=true`, signe le courrier
  relayé comme le faisait haraka-plugin-dkim 1.x : mêmes clés `[sign]` et mêmes fichiers de clés
  (`config/dkim/<domain>/private` et `selector`, sinon `config/dkim.private.key`). `config check` ouvre ces fichiers. Pour
  garder plutôt le module npm, `npm i haraka-plugin-dkim` dans le répertoire d’installation.
- Le basculement retire aussi haraka-plugin-syslog de v3. Avec `syslog` dans `config/plugins`, `npm i haraka-plugin-syslog`
  dans le répertoire d’installation.

Chaque différence, avec la correspondance de configuration :
[Mise à niveau depuis Haraka v3](../../../../packages/kernel/haraka/v3-to-v4.md) (en anglais). Chaque module d’extension
vérifié par rapport à v3, avec son résultat : [parité des modules d’extension v3](../../../reference/v3-plugin-parity.md)
(en anglais).

## Revenir à v3 {#going-back-to-v3}

v3 ne livre que ses propres fichiers de file d’attente. Chaque message que v4 met en file d’attente, et chaque message de v3
qu’il diffère, est au format de v4, que v3 ignore : il journalise `Unrecognized file in queue folder` et laisse le fichier en
place (`find <queue dir> -name 'q4_*'` les énumère). Avec `smtp.ini [main] nodes` à 1 ou plus, v4 garde ses fichiers dans un
sous-répertoire `p<N>/` par processus de travail (`queue/p0/`), que v3 signale comme un seul fichier non reconnu (`p0`). Videz
d’abord la file d’attente de v4 :

1. Écrivez `config/services` avec l’unique ligne `outbound` et redémarrez v4. Il cesse d’écouter SMTP et continue de
   livrer; les expéditeurs réessaient tant que le port 25 est fermé.
2. Attendez que `haraka --qstat` affiche `"items":0`. `haraka --qunstick` réessaie tout de suite le courrier différé.
3. Arrêtez v4, supprimez `config/services`, réinstallez v3 (`sudo npm i -g haraka@<your v3 version>` : le basculement a
   remplacé la commande `haraka`) et démarrez-le. Exécuter les deux en même temps peut livrer deux fois les nouveaux
   fichiers de file d’attente de v3. Si haraka-suite est installé, faites aussi `sudo npm rm -g haraka-suite` : il a besoin
   du `haraka` de v4.

Rétablir `smtp.ini [main] user` et `group` est facultatif : v3 s’exécute aussi sous cet utilisateur avec l’unité de v4.

## Les boîtes aux lettres aussi {#mailboxes-too}

`haraka` est le MTA, comme l’était v3. `haraka-suite` ajoute les boîtes aux lettres, IMAP, JMAP, la messagerie Web et
l’interface d’administration, dans une nouvelle installation que son `quickstart` écrit. Il refuse un répertoire qui contient
déjà une configuration, comme celui de v3 : créez-en donc un autre. L’utilisateur `haraka` existe depuis v3, alors créez le
répertoire avec `install` plutôt qu’avec le `useradd` de [Un serveur de courriel en 15 minutes](mail-server.md#install) :

```sh
sudo npm i -g haraka-suite
sudo install -d -o haraka -g haraka /srv/haraka
sudo -u haraka haraka-suite quickstart example.com --dir /srv/haraka --ip 203.0.113.10
```

Suivez ensuite cette page à partir de là. La nouvelle installation prend les mêmes ports, donc elle remplace celle de v3 :
faites pointer le `ExecStart` de l’unité vers `haraka-suite -c /srv/haraka`, et reportez les modules d’extension v3 que vous
gardez (leurs lignes de `config/plugins`, leurs fichiers de configuration, leurs fichiers de `plugins/` et
`npm i haraka-plugin-<name>` dans `/srv/haraka`). Pour migrer des boîtes aux lettres depuis Dovecot ou un autre serveur
IMAP : [Migrer des boîtes aux lettres](../migrating.md).

## Nouveaux modules d’extension {#new-plugins}

L’API native de v4 est typée, a des schémas de configuration et un serveur de test intégré au processus :
[Écrire un module d’extension](../plugins/writing.md).
