---
sourceHash: "1eb27b78fab9"
sections:
  "dmarc-reports": "8ede8acf7e40"
  "turn-it-on": "0d221a025f20"
  "what-happens-to-a-message": "c5c9d16edf8c"
  "what-is-kept": "68de59e8141e"
  "read-the-data": "363cfb02ec24"
  "alerts": "dd088442c6c1"
  "in-the-admin-app": "fb9cf30b31b3"
  "what-it-does-not-do": "3ffbed32cd49"
status: machine
translatedBy: agent
---

# Rapports DMARC {#dmarc-reports}

Les fournisseurs de messagerie envoient des rapports DMARC agrégés aux adresses `rua` de l’enregistrement DMARC d’un domaine
([RFC 7489 §7.2](https://www.rfc-editor.org/rfc/rfc7489#section-7.2)). Chaque rapport est un fichier XML compressé (gzip ou
zip) qui compte les messages que le fournisseur a vus provenant de votre domaine, par adresse IP d’envoi, avec leurs
résultats SPF et DKIM. Haraka peut lire ces rapports à votre place : il conserve les chiffres dans sa base de données
d’annuaire et range les messages hors de votre boîte de réception.

## Activer la lecture {#turn-it-on}

Les rapports ne sont lus que lorsque les deux commutateurs sont activés. Les deux sont désactivés par défaut.

1. `dmarc_reports.ini [main] enabled = true`. Toutes les clés figurent dans la
   [référence de configuration](../../reference/generated/config.md#dmarc_reportsini) (en anglais).
2. Le domaine : `haraka auth domain set example.com --dmarc-reports on`, ou `"dmarcReports": true` dans
   `PUT /api/v1/directory/domains/example.com` (l’[API de l’annuaire](../reference/auth-api.md)).

L’enregistrement DMARC du domaine doit nommer une adresse qui livre à un compte d’ici, par exemple
`_dmarc.example.com TXT "v=DMARC1; p=none; rua=mailto:postmaster@example.com"`. L’adresse peut être un alias. Les
enregistrements d’intégration utilisent `postmaster@`, sauf si `onboard.ini` en nomme une autre.

Haraka consulte l’enregistrement à l’arrivée d’un message et le conserve pendant sa durée de vie (TTL). Si une consultation
échoue, il continue d’utiliser la dernière réponse.

## Ce qui arrive à un message {#what-happens-to-a-message}

Un message adressé à une adresse `rua` d’un domaine pour lequel les rapports sont activés, et qui a une pièce jointe gzip,
zip ou XML ou un `Report-ID` dans son objet, est lu comme un rapport. Le courriel adressé à la même adresse qui n’a pas la
forme d’un rapport est livré normalement.

| Cas                                                                            | Données                                                   | Le message                                |
| ------------------------------------------------------------------------------ | --------------------------------------------------------- | ----------------------------------------- |
| Un rapport pour le domaine ou l’un de ses sous-domaines                        | Conservées                                                | Rangé                                     |
| Le même rapport de nouveau (même expéditeur, même identifiant et même domaine) | Non conservées en double                                  | Rangé                                     |
| Un rapport pour un autre domaine                                               | Écartées; consignées une fois par organisation déclarante | Rangé                                     |
| Un rapport illisible                                                           | Une ligne d’échec avec le motif                           | Rangé                                     |
| Plus gros que `max_report_bytes`, ou qui n’est pas un rapport                  | Aucune                                                    | Livré normalement                         |
| Toute erreur pendant la lecture                                                | Aucune                                                    | Livré normalement; l’erreur est consignée |

Rangé signifie : placé dans le dossier `DMARC reports` du compte destinataire (la clé `folder`; créé à la première
utilisation) et marqué comme lu. Aucune notification n’est émise, le script Sieve du compte ne s’exécute pas et aucune
réponse d’absence n’est envoyée. Si la classification antipourriel ne le livrerait pas à la boîte de réception, il est
livré selon cette classification et n’est pas marqué comme lu.

Un rapport est considéré comme authentifié quand l’en-tête `Authentication-Results` de ce serveur indique un succès DKIM ou
DMARC.

## Ce qui est conservé {#what-is-kept}

Pour chaque rapport : l’organisation déclarante, son identifiant de rapport et son adresse de contact, la période, la
politique qu’elle a observée (`adkim`, `aspf`, `p`, `sp`, `pct`) et la date d’arrivée. Pour chaque enregistrement :
l’adresse IP source (IPv4 ou IPv6, sous forme de texte), le nombre de messages, la disposition, l’alignement de DKIM et de
SPF, le motif de remplacement de la politique, les domaines De et d’enveloppe, ainsi que chaque résultat DKIM et SPF. Les
rapports ne sont pas conservés sous forme de fichiers; le courriel brut se trouve dans le dossier.

Les rapports et les échecs plus anciens que `keep_days` (400 par défaut), à compter de la fin de la période qu’un rapport
couvre, sont supprimés par la tâche quotidienne d’entretien du stockage (`store.ini [gc] interval`). `haraka store gc` la
lance immédiatement. Seuls les 1000 échecs les plus récents sont conservés.

Les rapports sont conservés dans la base de données d’annuaire SQL. Un annuaire uniquement LDAP n’en conserve aucun. La suppression d’un domaine supprime
ses rapports, ses échecs et ses alertes; désactiver son commutateur de rapports les conserve.

## Lire les données {#read-the-data}

- `haraka dmarc summary example.com --days 30` : les totaux, la proportion de messages alignés, les dix sources les plus
  actives et les déclarants.
- `haraka dmarc import file.eml ...` : lit des courriels de rapport enregistrés dans la base de données, pour un domaine
  dont les rapports sont activés. La commande fonctionne même si le commutateur global est désactivé.
- `GET /api/v1/directory/domains/example.com/dmarc/summary`, `sources`, `reports` et `reports/:id` :
  l’[API de l’annuaire](../reference/auth-api.md#dmarc-reports) répond à l’exploitant et à l’administrateur
  ou à l’administratrice du locataire du domaine.

Un message est aligné quand DKIM ou SPF a réussi pour un domaine qui correspond au domaine De
([RFC 7489 §3.1](https://www.rfc-editor.org/rfc/rfc7489#section-3.1)). Certains déclarants omettent les résultats; ces
messages comptent comme inconnus et sont exclus de la proportion de messages alignés.

## Alertes {#alerts}

Haraka recherche ces six conditions dans les rapports de chaque domaine dont les rapports sont activés. Les fenêtres se
terminent maintenant; les durées se comptent à partir de la fin de la période d’un rapport. Chaque seuil est une clé de
`dmarc_reports.ini [alerts]`; les valeurs ci-dessous sont les valeurs par défaut.

| Alerte              | Gravité | S’ouvre quand                                                                                                                                                   |
| ------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `failing-source`    | warn    | Une adresse IP a 20 messages ou plus, au cours des 7 derniers jours, pour lesquels ni DKIM ni SPF n’étaient alignés, et aucun de ses messages ne l’a jamais été |
| `failing-share`     | warn    | 25 % ou plus des messages des 7 derniers jours ont échoué à l’alignement, avec au moins 50 messages                                                             |
| `policy-change`     | info    | Une politique (`p`, `sp`, `adkim`, `aspf`, `pct`) des rapports des 7 derniers jours ne figurait pas dans ceux des 7 jours précédents                            |
| `enforcement`       | warn    | Les destinataires ont mis en quarantaine ou rejeté 10 messages ou plus au cours des 7 derniers jours                                                            |
| `unreadable-report` | warn    | Un rapport n’a pas pu être lu au cours des 7 derniers jours                                                                                                     |
| `reports-stopped`   | warn    | Des rapports sont arrivés pendant 5 jours ou plus des 14 jours précédant les 3 derniers jours, et aucun pendant les 3 derniers jours                            |

Une alerte occupe une ligne par domaine et par type, et par adresse IP source pour `failing-source`. Une politique est
comparée par domaine de politique, et une balise qu’un rapport omet prend sa valeur par défaut selon la section 6.3 de la
RFC 7489. Une alerte fermée s’ouvre de nouveau comme un nouvel épisode, sans sa prise en compte. Une alerte se ferme après
que sa condition a été fausse pendant 24 heures; `policy-change` se ferme 7 jours après son ouverture. Désactiver le
commutateur du domaine ferme ses alertes.

Haraka évalue un domaine après avoir conservé un rapport, au plus une fois toutes les 10 minutes, et pendant la tâche
quotidienne d’entretien. `GET /api/v1/directory/domains/example.com/dmarc/alerts` et `POST .../alerts/:id/ack` les lisent
et les prennent en compte ([API de l’annuaire](../reference/auth-api.md#dmarc-reports)).

`[alerts] notify` est une liste d’adresses. Tant qu’elle est définie, un courriel en texte brut par jour et par domaine
énumère les alertes ouvertes, avec un lien vers la page du domaine dans l’interface d’administration, lorsqu’une alerte
d’avertissement s’est ouverte depuis le dernier courriel. Il nomme l’adresse IP source d’une source en échec et aucune autre
adresse. Il est rédigé dans la langue du domaine. Une alerte prise en compte en est exclue. Par défaut, `notify` est vide et
aucun courriel n’est envoyé.

## Dans l’application d’administration {#in-the-admin-app}

Les exploitants et les administrateurs ou administratrices de locataire trouvent le paramètre sur la page du domaine, dans
la carte Rapports DMARC : le commutateur Traiter les rapports DMARC et un lien vers les rapports du domaine. La carte
l’indique quand le commutateur du serveur lui-même est désactivé.

![La page Rapports DMARC d’un domaine : le panneau des alertes, les totaux sur 30 jours, les messages par jour et les sources (capture d’écran en anglais)](../../images/dmarc-reports.png)

La page Rapports DMARC d’un domaine (`#/domains/example.com/dmarc`) s’ouvre sur le panneau Alertes : chaque alerte ouverte
en toutes lettres, avec un bouton pour la prendre en compte. Sous ce panneau, pour les 7, 30 ou 90 derniers jours :

- les tuiles : messages, les proportions de messages alignés, alignés DKIM et alignés SPF, et les dispositions;
- les messages de chaque jour sous forme de barres empilées, avec les mêmes chiffres dans un tableau;
- les sources, les plus actives d’abord; triez selon une colonne, ou n’affichez que les sources en échec;
- les rapports, du plus récent au plus ancien; ouvrez-en un pour lire ses lignes.

Tant que le commutateur est désactivé, la page explique comment l’activer. Quand le commutateur est activé et qu’aucun
rapport n’est arrivé, elle nomme l’adresse `rua` de l’enregistrement DMARC du domaine, lue dans la dernière vérification DNS
du domaine.

Le tableau de bord affiche un repère DMARC avec le nombre d’alertes ouvertes que personne n’a prises en compte, quand un
domaine lit des rapports. Il ouvre la page du premier domaine qui en a.

## Ce que la lecture ne fait pas {#what-it-does-not-do}

- Les rapports d’échec (`ruf`, RFC 6591) et TLS-RPT (RFC 8460) ne sont pas lus.
- Les adresses `rua` hébergées chez d’autres domaines ne sont pas suivies. Seul le courriel livré ici est lu.
- Les rapports ne sont pas transférés.

L’analyseur de rapports est un portage de `dmarcagg.py` de John Levine
([dmarcanal](https://github.com/jrlevine/dmarcanal), BSD-2-Clause; l’avis figure dans `THIRD-PARTY-NOTICES.md` de
`haraka-suite`). Il ajoute des limites de taille et refuse le XML qui déclare des entités.
