---
sourceHash: "4a04c6590469"
sections:
  "bulk-sending": "4ca7d82908d6"
  "the-inject-api": "93bf4823ed37"
  "pools-and-warm-up": "bc33ad168b7b"
  "shaping": "e14d36f8dec2"
  "suppression-and-feedback-loops": "fe83ff006ab6"
  "events": "f024d7d6191c"
  "the-admin-pages": "6a78954e6f42"
  "sizing": "97c57a2d49e5"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd1
---

# Envoi en masse {#bulk-sending}

Envoyez des campagnes et du courriel transactionnel à grand volume : une API HTTP avec des modèles, des groupes d’adresses de
sortie avec réchauffement, une régulation du trafic par fournisseur de courriel, des listes d’exclusion, des boucles de
rétroaction et des événements de livraison.

Partez d’une installation de relais ([Relayer le courrier de votre application](relay.md)) : un sous-domaine d’envoi, son DNS
et un certificat. L’envoi en masse y ajoute des services, tous désactivés tant qu’ils ne sont pas configurés.

## L’API d’injection {#the-inject-api}

Ajoutez à `config/services`, après `outbound` :

```
suppression
bulk-events
bulk-inject
```

Créez un jeton. La configuration ne contient que son SHA-256 :

```sh
SECRET=$(openssl rand -base64 32)
printf %s "$SECRET" | sha256sum
```

`config/bulk-inject.ini` :

```ini
[token:newsletter]
secret_sha256 = <the hash>
pools = bulk
```

Le jeton envoie au nom des domaines de l’installation. `tenant` le lie aux domaines d’un locataire et `domains` en ajoute
d’autres; les jetons sont relus à chaque requête, donc en ajouter ou en révoquer un ne demande aucun redémarrage. Redémarrez
une fois pour les nouveaux services.

```sh
curl -H "Authorization: Bearer $SECRET" -H 'Content-Type: application/json' \
  https://mail.notify.example.com/api/v1/inject --data @campaign.json
```

`campaign.json` :

```json
{
  "envelope_from": "bounces@notify.example.com",
  "content": {
    "from": { "email": "news@notify.example.com", "name": "Example News" },
    "subject": "Hello {{first}}",
    "text": "Dear {{first}}, your code is {{code}}.",
    "html": "<p>Dear {{first}}</p>"
  },
  "recipients": [
    { "email": "ann@gmail.com", "substitutions": { "first": "Ann", "code": "A1" } },
    { "email": "bob@yahoo.com", "substitutions": { "first": "Bob", "code": "B2" } }
  ],
  "campaign": "dec-promo",
  "idempotency_key": "dec-promo-1",
  "unsubscribe": { "builtin": true }
}
```

La réponse énumère chaque destinataire comme `queued` (avec son identifiant de file d’attente), `suppressed`, `invalid` ou
`failed`. Chaque copie est produite à partir du modèle, signée DKIM avec la clé du domaine From et mise en file d’attente.
Renvoyer le même `idempotency_key` dans les 24 heures retourne la première réponse et ne met rien en file d’attente.
`unsubscribe` ajoute un `List-Unsubscribe` signé en un clic (RFC 8058).

Les modèles utilisent le sous-ensemble Handlebars qu’emploient Amazon SES et KumoMTA, de sorte que leurs modèles
fonctionnent tels quels. Champs, limites, codes d’état et syntaxe des modèles :
[README de bulk-inject](../../../../packages/kernel/haraka/README.md) (en anglais).

## Groupes et réchauffement {#pools-and-warm-up}

La régulation du trafic est désactivée par défaut. Activez-la dans `config/outbound.ini` :

```ini
[shaping]
enabled = true
```

et décrivez les adresses d’envoi dans `config/shaping.yaml` :

```yaml
version: 1
sources:
  ip1: { address: 203.0.113.10, ehlo: mail.notify.example.com }
  ip2:
    address: 203.0.113.11
    ehlo: mta2.notify.example.com
    warmup: { start: 2027-01-04, schedule: [{ day: 1, per_hour: 50, per_day: 500 }, { day: 8, per_day: 5000 }] }
pools:
  default: [ip1]
  bulk: [{ source: ip1, weight: 1 }, { source: ip2, weight: 3 }]
pool_selection:
  campaigns: { dec-promo: bulk }
```

- Une source est une adresse locale et le nom EHLO que son PTR désigne. Énumérez chaque adresse dans
  `onboard.ini [main] ipv4` (ou `ipv6`), pour que l’enregistrement SPF et la vérification DNS l’incluent, et faites définir
  son PTR.
- Un groupe répartit le courrier entre ses sources selon leur poids. Le `pool` d’une injection (l’un des `pools` de son
  jeton), sinon `pool_selection` par campagne, locataire ou domaine, le choisit.
- `warmup` plafonne une nouvelle adresse par heure et par jour UTC, en augmentant à chaque étape du calendrier. Après le
  jour de la dernière étape, la source n’a plus de plafond.

Le fichier se recharge en direct. **IP de sortie**, dans l’interface d’administration, montre pour chaque source son jour de
réchauffement, ses plafonds et ce qui reste aujourd’hui.

## Régulation {#shaping}

La livraison est limitée par adresse de sortie et par **Site MX** : tous les domaines dont le courrier va au même
fournisseur partagent une seule limite, de sorte qu’une campagne vers une centaine de domaines Workspace compte comme un
seul site. Les règles fournies connaissent Gmail, Microsoft, Yahoo/AOL, iCloud, Fastmail, Proofpoint et Mimecast, et
ralentissent l’envoi quand ces fournisseurs répondent par une limitation : trois refus `reputation` en une heure retirent une source de la
rotation pendant une heure. Ajoutez vos propres limites à `shaping.yaml` :

```yaml
sites:
  google:
    max_message_rate: 100/s
    automation:
      - { match: '^421 4\.7\.28 ', threshold: 3, window: 10m, action: throttle, max_connections: 2, duration: 30m }
```

Chaque destinataire en échec reçoit une catégorie de non-livraison (`rate_limit`, `reputation`, `invalid_recipient`, …).
`haraka-suite shaping classify '<reply>'` montre la catégorie d’une ligne de réponse, et `config/bounce_rules.yaml` ajoute
vos propres règles. **Régulation**, dans l’interface d’administration, énumère les limitations et les suspensions en cours,
et en ajoute ou en termine une. Toutes les clés, les limites entre processus et le moteur de grappe :
[Régulation du trafic](../../../../packages/kernel/haraka/README.md#traffic-shaping) (en anglais).

## Exclusion et boucles de rétroaction {#suppression-and-feedback-loops}

Avec le service `suppression`, une adresse est exclue par un message de non-livraison définitif (catégorie
`invalid_recipient`), un désabonnement en un clic, une plainte d’une boucle de rétroaction, ou un exploitant. L’API
d’injection la signale `suppressed`; la soumission SMTP reçoit `550 5.7.1 <addr> is on the suppression list (<reason>)`.

Pour les boucles de rétroaction, ajoutez `fbl` à `config/plugins`, enregistrez l’adresse auprès du programme de chaque
fournisseur, et nommez-la dans `config/suppression.ini` :

```ini
[fbl]
addresses = fbl@notify.example.com
; optional: the providers' report domains, for mail sent without the built-in unsubscribe URL
reporters = fbl.provider.example
```

Un rapport ARF envoyé à cette adresse exclut le destinataire qui se plaint quand le message signalé porte l’URL de
désabonnement en un clic de ce serveur (injectez avec `"unsubscribe": { "builtin": true }`), ou quand il arrive signé DKIM
d’un domaine de `reporters`. Les autres rapports sont consignés au journal, puis abandonnés. **Exclusions**, dans l’interface
d’administration, énumère, ajoute, retire, importe et exporte des entrées; la même chose passe par `/api/v1/suppression` :

```sh
curl -H "Authorization: Bearer $(sudo -u haraka cat /srv/haraka/data/admin.token)" https://mail.notify.example.com/api/v1/suppression
```

Paramètres et API : [README de suppression](../../../../packages/kernel/haraka/README.md) (en anglais).

## Événements {#events}

`bulk-events` envoie un événement JSON par destinataire et par résultat : `queued`, `delivered`, `deferred`, `bounced`,
`expired`, `dsn` et `fbl`, avec la campagne, le groupe, la source, le MX et la réponse. Dans `config/bulk-events.ini`, un
webhook :

```ini
[webhook]
url = https://app.example.com/hooks/mail
secret = a-long-random-string
```

Les événements arrivent par lots en NDJSON, signés dans `X-Haraka-Signature` (HMAC-SHA256 de `<t>.<body>`). La livraison se
fait au moins une fois : éliminez les doublons selon `id`. Un webhook en panne accumule un arriéré sur disque et ne
ralentit jamais la livraison. S3 et un fichier local sont les autres destinations. Champs et destinations :
[README de bulk-events](../../../../packages/kernel/haraka/README.md) (en anglais).

## Les pages d’administration {#the-admin-pages}

Connectez-vous à `/admin/` en tant qu’exploitant :

- **Envoi en masse** : le courrier en file d’attente par site MX, domaine, locataire, campagne ou groupe, avec la raison de
  l’attente. Suspendre, reprendre, réessayer, déplacer vers un autre groupe ou retourner à l’expéditeur un groupe entier.
- **IP de sortie** : sources, réchauffement et quarantaine.
- **Régulation** : dérogations en direct.
- **Exclusions** : les listes.

## Dimensionnement {#sizing}

- `smtp.ini [main] nodes` lance plusieurs processus de travail. Avec la file SQLite, 2 à 4 processus livrent aussi vite
  qu’un par processeur, avec moins de temps processeur par message (« Sizing `nodes` » dans le
  [README de haraka](../../../../packages/kernel/haraka/README.md#what-it-does) (en anglais)).
- `queue.ini [main] store = sqlite` garde une grande file d’attente dans un seul fichier. Les files FS et SQLite sont pour un
  seul hôte; plusieurs hôtes utilisent `store = postgres` avec `[postgres] shared = true`, les corps de messages sur S3
  ([README de haraka](../../../../packages/kernel/haraka/README.md#configuration) (en anglais)).

Mesures comparées à KumoMTA : [tests de performance de l’envoi en masse](../../../BENCHMARKS-BULK.md) (en anglais).
