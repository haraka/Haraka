---
sourceHash: "a3748030bc9b"
sections:
  "plugin-results": "61a15cf3099c"
  "mail-authentication": "391c6b4a77a8"
  "content-filters-authentication-and-tls": "6bb51a1d7cd0"
  "queue-status-and-other-built-ins": "fb5e680d363e"
status: machine
translatedBy: agent
---

# Résultats des modules {#plugin-results}

Les modules se transmettent leurs constats par le registre des résultats : `results.add` dans l’un, `results.get('spf')`
dans l’autre, et les règles de pointage de `karma.ini`. Ces clés forment un contrat : les remplaçants intégrés des
modules v3 écrivent ce que le module v3 écrivait.

## Authentification du courrier {#mail-authentication}

## Filtres de contenu, authentification et TLS {#content-filters-authentication-and-tls}

Chaque tableau liste les clés qu’un producteur écrit dans son entrée de résultats. Les clés marquées « compat. v3 » sont présentes pour les
modules v3 : dépréciées, conservées pour la compatibilité, non figées. Les clés natives ne changent pas.

### rspamd {#rspamd}

Entrée `rspamd`, portée transaction, écrite dès que l’analyse répond. Un Rspamd injoignable donne `action=error` et aucune des
clés de compatibilité.

| Clé | Valeur | Depuis | État | Lue par |
| --- | --- | --- | --- | --- |
| `action` | l’action de Rspamd, espaces remplacées par des tirets bas (`no_action`, `add_header`, `reject`, `skipped`, `error`) | natif | courante | karma (`action`), famille wildduck et zilter (`action`) |
| `score` | le pointage du message | natif | courante | karma (232 à 236), famille wildduck, zilter |
| `required` | le pointage auquel Rspamd rejette | natif | courante | |
| `symbols` | liste de noms de symboles, du pointage le plus haut au plus bas | natif | courante | karma (`symbols`, comparée aux noms) |
| `is_spam` | `true` pour toute action sauf `no_action` et `greylist`; la réponse même de Rspamd quand il en donne une | compat. v3 | dépréciée : conservée pour les modules v3, non figée | karma (`is_spam`) |
| `required_score` | le même nombre que `required` | compat. v3 | dépréciée : conservée pour les modules v3, non figée | |

`is_spam` et `required_score` ne sont pas des constats : les règles et les politiques ne comparent que les clés natives.

Deux formes v3 ne sont pas reproduites. v3 écrivait `action` avec des espaces (`add header`) et `symbols` comme une table de nom vers
pointage. La famille wildduck, `haraka-plugin-dmarc-perl` et zilter lisent `symbols` comme cette table : ils ne voient aucun symbole
venant de la vérification native. Les prix de karma sur `symbols` comparent des noms, ce que la table de v3 ne lui donnait jamais.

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
