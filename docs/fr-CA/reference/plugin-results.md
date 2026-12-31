---
sourceHash: "76bf40c0a0f8"
sections:
  "plugin-results": "61a15cf3099c"
  "mail-authentication": "391c6b4a77a8"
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

## Filtres de contenu, authentification et TLS {#content-filters-authentication-and-tls}

## File d’attente, état et autres modules intégrés {#queue-status-and-other-built-ins}
