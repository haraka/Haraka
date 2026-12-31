---
sourceHash: "9f40702fd0cb"
sections:
  "plugin-results": "61a15cf3099c"
  "mail-authentication": "9f08748cc0d4"
  "content-filters-authentication-and-tls": "a98e4c05ba22"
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
| `result` | `Pass`, `Fail`, `SoftFail`, `Neutral`, `None`, `TempError` ou `PermError` ; tout autre résultat natif devient `Unknown (<résultat>)` | compat. v3     | déconseillé : conservé pour les modules v3, non figé    | karma (`result_awards` 150 à 154), known-senders, haraka-plugin-rspamd, zone-eu-rspamd, haraka-plugin-watch |
| `pass`   | `[domain]` quand le résultat est `Pass`, sinon `[]`                                                                          | compat. v3     | déconseillé : conservé pour les modules v3, non figé    | haraka-plugin-headers (`from_phish`)                                                                          |

Toutes les clés se trouvent dans les résultats de la transaction, où haraka-plugin-spf 2.x écrivait les résultats `mfrom` et `pass`. La version 1.x écrivait `pass` dans les résultats de la connexion, où headers ne le lisait jamais.

Pour l’expéditeur nul, la vérification porte sur le nom HELO et l’entrée contient `scope: 'helo'`. haraka-plugin-spf gardait cette entrée dans les résultats de la connexion ; v4 la garde dans ceux de la transaction, que known-senders, rspamd et zone-eu-rspamd lisent en premier. v4 ne vérifie pas le SPF du nom HELO pour les autres expéditeurs.

Karma s’abonne aux résultats à mesure qu’ils sont écrits. Les valeurs d’un même `results.add` lui arrivent en un seul message : une entrée native lui parvient donc sous la forme `{ plugin: 'spf', result: { mfrom, domain, scope, result, pass } }`.

### DKIM, DMARC et ARC {#dkim-dmarc-and-arc}

`dkim`, `dmarc` et `arc` n’écrivent que leurs clés natives. Les modules v3 lisent les clés DKIM `pass` et `fail`, les domaines signataires qui ont réussi et échoué.

## Filtres de contenu, authentification et TLS {#content-filters-authentication-and-tls}

## File d’attente, état et autres modules intégrés {#queue-status-and-other-built-ins}
