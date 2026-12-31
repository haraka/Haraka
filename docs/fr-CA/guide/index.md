---
sourceHash: "0234ea5a4da6"
sections:
  "haraka-v4-guides": "53cd5a24cd70"
  "start": "d50a7328f3d1"
  "running-a-server": "776512a4dde9"
  "plugins": "a3621cf68891"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd1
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

- [DNS](README.md#setting-up-dns), [DNS inverse et port 25](README.md#reverse-dns-and-port-25)
- [Clients de courriel](README.md#mail-clients),
  [calendriers et contacts](README.md#calendars-and-contacts), [fichiers](files.md), [assistants d’IA](ai-assistants.md),
  [essais avec de vrais clients](real-clients.md)
- [Interface d’administration et API](README.md#admin), [métriques](../METRICS.md)
- [Langues](languages.md) : l’anglais et le français canadien, valeurs par défaut d’un serveur, d’un
  domaine, d’une liste et d’une page de réservation
- [Sauvegardes](README.md#backups), [durabilité](README.md#durability-fsync),
  [grappe](README.md#cluster)
- [Mettre à niveau v4](upgrading.md),
  [passer de v3 à v4](../../../packages/kernel/haraka/v3-to-v4.md) (en anglais)

## Modules d’extension {#plugins}

- [Écrire un module d’extension](plugins/writing.md) : natif et de style v3, avec tests.
- [Porter un module d’extension v3](plugins/porting-from-v3.md) : passer un module d’extension v3 à l’API native, et les pièges du chemin.
- [Étendre l’API](plugins/extending-the-api.md) : des routes HTTP depuis un module d’extension ou un service, avec tests.
- [Localiser un module d’extension](plugins/localizing.md) : un catalogue en anglais et en français
  canadien pour le texte qu’écrit un module d’extension.
- [Le kit de test](../../../packages/kernel/testing/README.md) (en anglais)
- [Parité des modules d’extension v3](../reference/v3-plugin-parity.md)
