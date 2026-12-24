---
sourceHash: "f4c29d93c51d"
sections:
  "relay-mail-from-your-app": "35df06cf453c"
  "install": "f8991e0920fd"
  "an-account-for-the-app": "7ff756be4bc5"
  "dkim": "ad75d2ce50d6"
  "a-footer": "cdd5625e7805"
  "delivery": "707872981660"
  "bounces": "ddace63224bb"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd1
---

# Relayer le courrier de votre application {#relay-mail-from-your-app}

Placez Haraka v4 entre votre application et Internet : l’application soumet ses messages en SMTP avec un mot de passe, et
Haraka les signe avec DKIM, les livre, réessaie et traite les messages de non-livraison.

## Installation {#install}

Envoyez depuis un sous-domaine, comme `notify.example.com`. Son MX pointe vers Haraka, de sorte que les messages de
non-livraison lui reviennent, et le courrier propre au domaine reste là où il est.

```sh
sudo npm i -g haraka-suite
sudo useradd --system --create-home --home-dir /srv/haraka haraka
sudo -u haraka haraka-suite quickstart notify.example.com --dir /srv/haraka --ip 203.0.113.10
```

Exécutez-le ensuite en tant que service, publiez les enregistrements DNS et activez Let’s Encrypt comme dans
[Un serveur de courriel en 15 minutes](mail-server.md#run-it-as-a-service). Quickstart configure toute la suite; les
composants de boîte aux lettres (IMAP, messagerie Web) vous permettent de lire les messages de non-livraison.

## Un compte pour l’application {#an-account-for-the-app}

```sh
sudo -u haraka haraka-suite auth -c /srv/haraka user add shop --email noreply@notify.example.com \
  --email billing@notify.example.com
sudo -u haraka haraka-suite auth -c /srv/haraka app-password shop --label web --scope smtp
```

La deuxième commande affiche le mot de passe d’application (la première colonne), l’identifiant du mot de passe et sa
portée. Avec la portée `smtp`, il ne fonctionne que pour SMTP. Révoquez-le dans l’interface d’administration;
`sudo -u haraka haraka-suite auth -c /srv/haraka user sign-out-everywhere shop` les révoque tous.

Donnez ces paramètres à l’application :

|                                   |                                                                   |
| --------------------------------- | ----------------------------------------------------------------- |
| Hôte                              | `mail.notify.example.com`                                         |
| Port                              | 587 (STARTTLS) ou 465 (TLS)                                       |
| AUTH                              | PLAIN ou LOGIN, utilisateur `shop`, le mot de passe d’application |
| From et expéditeur de l’enveloppe | l’une des adresses du compte                                      |

La soumission exige AUTH. Tout autre From ou expéditeur de l’enveloppe reçoit
`550 5.7.1 <addr> is not an address you may send as`; un alias qui pointe vers le compte n’est pas accepté. Testez avec
[swaks](https://jetmore.org/john/code/swaks/) :

```sh
swaks --server mail.notify.example.com:587 --tls --auth PLAIN --auth-user shop --auth-password '<app password>' \
  --from noreply@notify.example.com --to you@gmail.com
```

## DKIM {#dkim}

Quickstart a créé une clé DKIM pour `notify.example.com`, et le module d’extension `dkim_sign` de `config/plugins` signe
chaque message relayé avec la clé de son domaine From (`d=notify.example.com`, aligné pour DMARC). Effectuez la rotation des
clés sous **Domaines** dans l’interface d’administration. Pour envoyer depuis un autre domaine, ajoutez-le là aussi : il
reçoit sa propre clé et ses propres enregistrements DNS. Même chose avec le jeton d’administration :

```sh
sudo -u haraka haraka-suite auth -c /srv/haraka domain add example.net
curl -X POST -H "Authorization: Bearer $(sudo -u haraka cat /srv/haraka/data/admin.token)" -H 'Content-Type: application/json' \
  --data '{}' https://mail.notify.example.com/api/v1/onboard/domains/example.net/dkim
```

La réponse contient l’enregistrement TXT à publier.

## Un pied de page {#a-footer}

Pour mettre un pied de page ou un avis de non-responsabilité sur ce que l’application envoie, ajoutez `footer` à
`config/plugins` et écrivez `config/footer.ini` :

```ini
[main]
text = -- \nSent by Example Shop
html = <p style="color:#666">Sent by Example Shop</p>
```

Il s’applique au courrier relayé et soumis seulement, une fois par message : après le texte, et avant `</body>` dans le
HTML. Les pièces jointes et les messages transférés restent tels quels, et la signature DKIM couvre le pied de page. Une
section `[domain:<domain>]` définit un autre pied de page pour un domaine d’expéditeur
([README de footer](../../../../packages/kernel/haraka/README.md#footer-srcfooter) (en anglais)).

## Livraison {#delivery}

Le service outbound recherche le MX de chaque domaine de destinataire et livre par STARTTLS lorsqu’il est offert, en
appliquant MTA-STS. Une réponse `4xx` est réessayée (après 1, 5, 10, 20 et 40 minutes, puis à quelques heures d’intervalle), une
réponse `5xx` produit aussitôt un message de non-livraison, et un message encore non livré après 5 jours en produit un;
l’expéditeur reçoit un avis de retard après 4 heures. `outbound.ini [retry]` définit le calendrier, `[relay]` envoie plutôt
tout par un serveur relais (smarthost)
([README d’outbound](../../../../packages/kernel/haraka/README.md#configuration) (en anglais)).

La page **File d’attente** de l’interface d’administration énumère ce qui attend, pourquoi, et le moment du prochain essai;
`sudo -u haraka haraka-suite --qlist -c /srv/haraka` l’énumère en ligne de commande.
`sudo -u haraka haraka-suite explain <id> -c /srv/haraka`, avec l’identifiant de file d’attente tiré de la réponse `250` ou
du journal, affiche chaque décision prise au sujet d’un message.

## Messages de non-livraison {#bounces}

Un message de non-livraison (rapport RFC 3464) va à l’expéditeur de l’enveloppe. Ici, c’est
`noreply@notify.example.com`, une boîte aux lettres du compte `shop` : lisez-le avec IMAP ou la messagerie Web.

Pour les messages de non-livraison sur lesquels votre application agit, ajoutez deux services à `config/services`, après
`outbound` :

```
suppression
bulk-events
```

et une destination dans `config/bulk-events.ini` :

```ini
[webhook]
url = https://app.example.com/hooks/mail
secret = a-long-random-string
```

- **Exclusions** : un message de non-livraison définitif (boîte aux lettres ou domaine inconnu) place l’adresse sur la liste
  d’exclusion. Le message suivant vers cette adresse reçoit `550 5.7.1 <addr> is on the suppression list (bounce)` au
  RCPT, de sorte que l’application voit le refus aussitôt.
- **Événements** : chaque destinataire mis en file d’attente, livré, différé, retourné ou expiré donne un événement JSON
  envoyé au webhook, avec la réponse et sa catégorie (`invalid_recipient`, `mailbox_full`, `spam`, …).

[Envoi en masse](bulk.md#events) couvre les deux : les champs des événements, les signatures, l’API d’administration de la
liste et les boucles de rétroaction.
