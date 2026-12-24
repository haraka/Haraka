---
sourceHash: "2d7cfca09717"
sections:
  "haraka-v4-guides": "53cd5a24cd70"
  "start": "d50a7328f3d1"
  "running-a-server": "776512a4dde9"
  "plugins": "b49ff67b5461"
status: machine
translatedBy: agent
---

# Guides de Haraka v4 {#haraka-v4-guides}

Des guides par tâche pour exploiter Haraka v4 et lui écrire des modules d’extension.

## Démarrer {#start}

- [Un serveur de courriel en 15 minutes](start/mail-server.md) : installation, DNS, Let’s Encrypt, messagerie Web et clients.
- [Relayer le courrier de votre application](start/relay.md) : soumission avec AUTH, signature DKIM, livraison et messages de
  non-livraison.
- [Envoi en masse](start/bulk.md) : l’API d’injection, groupes d’adresses de sortie et réchauffement, régulation, exclusion
  et événements.
- [Si vous venez de Haraka v3](start/from-v3.md) : ce qui change, et comment exécuter tels quels les modules d’extension v3.
- [Migrer des boîtes aux lettres](migrating.md) : depuis Dovecot, des configurations Postfix ou tout serveur IMAP.

## Exploiter un serveur {#running-a-server}

Les [guides](guides.md) couvrent chaque sujet :

- [DNS](../../guide/README.md#setting-up-dns) (en anglais), [DNS inverse et port 25](../../guide/README.md#reverse-dns-and-port-25)
  (en anglais)
- [Clients de courriel](../../guide/README.md#mail-clients) (en anglais),
  [calendriers et contacts](../../guide/README.md#calendars-and-contacts) (en anglais), [fichiers](../../guide/files.md)
  (en anglais), [assistants d’IA](../../guide/ai-assistants.md) (en anglais),
  [essais avec de vrais clients](../../guide/real-clients.md) (en anglais)
- [Interface d’administration et API](../../guide/README.md#admin) (en anglais), [métriques](../../METRICS.md) (en anglais)
- [Langues](../../guide/languages.md) (en anglais) : l’anglais et le français canadien, valeurs par défaut d’un serveur, d’un
  domaine, d’une liste et d’une page de réservation
- [Sauvegardes](../../guide/README.md#backups) (en anglais), [durabilité](../../guide/README.md#durability-fsync) (en anglais),
  [grappe](../../guide/README.md#cluster) (en anglais)
- [Mettre à niveau v4](upgrading.md),
  [passer de v3 à v4](../../../packages/kernel/haraka/v3-to-v4.md) (en anglais)

## Modules d’extension {#plugins}

- [Écrire un module d’extension](../../guide/plugins/writing.md) (en anglais) : natif et de style v3, avec tests.
- [Localiser un module d’extension](../../guide/plugins/localizing.md) (en anglais) : un catalogue en anglais et en français
  canadien pour le texte qu’écrit un module d’extension.
- [Le kit de test](../../../packages/kernel/testing/README.md) (en anglais)
- [Parité des modules d’extension v3](../../reference/v3-plugin-parity.md) (en anglais)
