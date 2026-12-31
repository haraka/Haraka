---
sourceHash: "789ffe8c4acd"
sections:
  "plugin-results": "61a15cf3099c"
  "mail-authentication": "4a8bacdf2cc7"
  "content-filters-authentication-and-tls": "63cdab3cc49b"
  "queue-status-and-other-built-ins": "fb5e680d363e"
status: machine
translatedBy: agent
---

# Résultats des modules {#plugin-results}

Les modules se transmettent leurs constats par le registre des résultats : `results.add` dans l’un, `results.get('spf')`
dans l’autre, et les règles de pointage de `karma.ini`. Ces clés forment un contrat : les remplaçants intégrés des
modules v3 écrivent ce que le module v3 écrivait.

## Authentification du courrier {#mail-authentication}

Les vérifications `spf`, `dkim`, `arc` et `dmarc` enregistrent leurs constats sous leur propre nom dans les résultats de la transaction : `ctx.results.of('spf')`, ou `connection.transaction.results.get('spf')` dans un module v3.

### SPF {#spf}

Les deux premières clés sont natives. Les autres sont les clés de haraka-plugin-spf, écrites pour les modules v3 : déconseillées, conservées pour la compatibilité, non figées.

| Clé      | Valeur                                                                                                                       | Depuis         | Statut                                                    | Lue par                                                                                                       |
| -------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `mfrom`  | `pass`, `fail`, `softfail`, `neutral`, `none`, `temperror` ou `permerror`                                                    | natif          | courant                                                   | les règles `[policy]` comme `mfrom=fail` dans `spf.ini`                                                       |
| `domain` | le domaine vérifié : celui de MAIL FROM, ou le nom HELO pour l’expéditeur nul                                              | natif          | courant                                                   | known-senders                                                                                                 |
| `scope`  | `mfrom`, ou `helo` pour l’expéditeur nul                                                                                     | compat. v3     | déconseillé : conservé pour les modules v3, non figé    | haraka-plugin-watch                                                                                           |
| `result` | `Pass`, `Fail`, `SoftFail`, `Neutral`, `None`, `TempError` ou `PermError` | compat. v3     | déconseillé : conservé pour les modules v3, non figé    | karma (`result_awards` 150 à 154), known-senders, haraka-plugin-rspamd, zone-eu-rspamd, haraka-plugin-watch |
| `pass`   | `[domain]` quand le résultat est `Pass`, sinon `[]`                                                                          | compat. v3     | déconseillé : conservé pour les modules v3, non figé    | haraka-plugin-headers (`from_phish`)                                                                          |

Toutes les clés se trouvent dans les résultats de la transaction, où haraka-plugin-spf 2.x écrivait les résultats `mfrom` et `pass`. La version 1.x écrivait `pass` dans les résultats de la connexion, où headers ne le lisait jamais.

Pour l’expéditeur nul, la vérification porte sur le nom HELO et l’entrée contient `scope: 'helo'`. haraka-plugin-spf gardait cette entrée dans les résultats de la connexion; v4 la garde dans ceux de la transaction, que known-senders, rspamd et zone-eu-rspamd lisent en premier. v4 ne vérifie pas le SPF du nom HELO pour les autres expéditeurs.

Karma s’abonne aux résultats à mesure qu’ils sont écrits. Les valeurs d’un même `results.add` lui arrivent en un seul message : une entrée native lui parvient donc sous la forme `{ plugin: 'spf', result: { mfrom, domain, scope, result, pass } }`.

### DKIM, DMARC et ARC {#dkim-dmarc-and-arc}

`dkim`, `dmarc` et `arc` n’écrivent que leurs clés natives. Les modules v3 lisent les clés DKIM `pass` et `fail`, les domaines signataires qui ont réussi et échoué.

## Filtres de contenu, authentification et TLS {#content-filters-authentication-and-tls}

Chaque tableau liste les clés qu’un producteur écrit dans son entrée de résultats. Les clés marquées « compat. v3 » sont présentes pour les
modules v3 : dépréciées, conservées pour la compatibilité, non figées. Les clés natives ne changent pas.

### rspamd {#rspamd}

Entrée `rspamd`, portée transaction, écrite dès que l’analyse répond. Un Rspamd injoignable donne `action=error`, un
`symbols` vide et aucun `required_score`.

| Clé | Valeur | Depuis | État | Lue par |
| --- | --- | --- | --- | --- |
| `action` | l’action de Rspamd, espaces remplacées par des tirets bas (`no_action`, `add_header`, `reject`, `skipped`, `error`) | natif | courante | karma (`action`), famille wildduck et zilter (`action`) |
| `score` | le pointage du message | natif | courante | karma (232 à 236), famille wildduck, zilter |
| `required` | le pointage auquel Rspamd rejette | natif | courante | |
| `symbols` | la table de Rspamd, du nom de symbole vers `{ name, score, metric_score, description, options }`, telle que la réponse la donne; `{}` quand rien n’a été analysé | compat. v3 (remplace la liste native de noms) | dépréciée : conservée pour les modules v3, non figée | karma (`symbols`, comparée aux valeurs : aucun prix ne se déclenche, comme en v3), `haraka-plugin-dmarc-perl` (`symbols.R_DKIM_ALLOW`), la famille wildduck (`key in symbols`, `blacklist`, `softlist`), zilter |
| `required_score` | le même nombre que `required` | compat. v3 | dépréciée : conservée pour les modules v3, non figée | |

`required_score` n’est pas un constat : les règles et les politiques ne comparent que les clés natives. Une règle compare un constat de type table par ses clés : `symbols=R_DKIM_ALLOW = quarantine` sous `[policy]` dans `rspamd.ini` vise un message qui a obtenu ce symbole.

haraka-plugin-rspamd 1.6.2 n’écrit pas `is_spam`; la vérification native non plus, et les prix 237 et 238 de karma (`is_spam`) ne se déclenchent avec aucun des deux. v3 écrivait `action` avec des espaces (`add header`); la clé native garde ses tirets bas (`add_header`), si bien que la famille wildduck consigne `_spam_action` autrement.

### auth et relay {#auth-and-relay}

Entrées `auth` et `relay`, portée connexion, écrites quand AUTH réussit (la connexion obtient alors le relais) et, pour
`auth`, quand elle échoue. Cela vaut pour les modules d’authentification intégrés et pour les modules d’authentification v3 qui héritent de `auth/auth_base`.

| Entrée | Clé | Valeur | Depuis | État | Lue par |
| --- | --- | --- | --- | --- | --- |
| `auth` | `pass` | le nom du module d’authentification : le `name` du module v3, sinon `auth/sasl` | compat. v3 | dépréciée : conservée pour les modules v3, non figée | karma (160, 162) |
| `auth` | `fail` | `<plugin name>/<method>` pour un mauvais mot de passe, un utilisateur inconnu ou un compte désactivé | compat. v3 | dépréciée : conservée pour les modules v3, non figée | karma (160, 161) |
| `auth` | `method` | le mécanisme, en majuscules (`PLAIN`, `LOGIN`, `CRAM-MD5`) | compat. v3 | dépréciée : conservée pour les modules v3, non figée | |
| `auth` | `user` | le nom de connexion | compat. v3 | dépréciée : conservée pour les modules v3, non figée | `constrain_sender` de `auth/auth_base`, `haraka-plugin-resque` |
| `relay` | `pass` | le nom du module d’authentification | compat. v3 | dépréciée : conservée pour les modules v3, non figée | tests de `haraka-plugin-relay` |

Un échange annulé, des informations d’identification mal formées et un serveur d’arrière-plan qui ne peut répondre (454) n’écrivent rien, comme dans v3.

### tls {#tls}

Entrée `tls`, portée connexion, écrite quand la connexion devient chiffrée : après STARTTLS, ou dès la connexion sur un écouteur
TLS implicite. v3 ne l’écrivait que pour STARTTLS. Toutes les clés sont en compat. v3 (la copie de `connection.tls`).

| Clé | Valeur | Depuis | État | Lue par |
| --- | --- | --- | --- | --- |
| `enabled` | `true` | compat. v3 | dépréciée : conservée pour les modules v3, non figée | famille wildduck |
| `advertised` | `true` après STARTTLS, `false` sur un écouteur TLS implicite | compat. v3 | dépréciée : conservée pour les modules v3, non figée | |
| `verified` | le certificat client vérifié par rapport aux autorités configurées | compat. v3 | dépréciée : conservée pour les modules v3, non figée | |
| `cipher` | `{ name, version, standardName }`; `name` contient le nom standard | compat. v3 | dépréciée : conservée pour les modules v3, non figée | famille wildduck |
| `verifyError` | pourquoi la vérification a échoué; absente quand elle a réussi | compat. v3 | dépréciée : conservée pour les modules v3, non figée | |

v3 stockait aussi `peerCertificate`, l’objet certificat entier. Il n’est pas écrit.

## File d’attente, état et autres modules intégrés {#queue-status-and-other-built-ins}
