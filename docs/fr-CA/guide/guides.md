---
sourceHash: "24b508286fb2"
sections:
  "guides": "24b508286fb2"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd1
---

# Guides {#guides}

Exploiter un serveur Haraka v4, un sujet par page.

- [Installation](README.md#install) : installations npm, quickstart et Docker.
- [DNS](README.md#setting-up-dns) : publier les enregistrements, DNS inverse et port 25.
- [Ports et TLS](README.md#ports) : les points d’écoute, leur sécurité et TLS postquantique.
- [Clients de courriel](README.md#mail-clients) : paramètres des clients, calendriers et contacts,
  messagerie Web.
- [Essais avec de vrais clients](real-clients.md) : quels clients sont vérifiés, et une liste de
  contrôle pour les autres.
- [Mots-clés d’étiquettes](../reference/label-keywords.md) : comment une étiquette de la messagerie Web se lit en IMAP, en Sieve et en JMAP; limites et suppression.
- [Fichiers](files.md) : dossiers et fichiers de chaque compte par WebDAV, JMAP et la messagerie Web;
  montage, partage, corbeille et quota.
- [Assistants d’IA (MCP)](ai-assistants.md) : connecter Claude et d’autres assistants au courriel et
  au serveur.
- [Langues](languages.md) : l’anglais et le français canadien; le paramètre d’une personne, d’un
  serveur, d’un domaine, d’une liste et d’une page de réservation.
- [Rapports DMARC](dmarc-reports.md) : lecture des rapports agrégés envoyés aux adresses `rua` d’un domaine; paramètres, données conservées, CLI et API.
- [Domaines, utilisateurs et administration](README.md#domains-and-users) : comptes, alias, mots de
  passe d’application, interface d’administration et API.
- [Filtres et analyseurs](README.md#filters) : filtres Sieve, réponses automatiques d’absence,
  messages de non-livraison, milters et analyseurs.
- [Appels vidéo sur les pages de réservation et les réunions](README.md#video-calls-in-bookings-and-meetings) : Jitsi as a Service ou un Jitsi auto-hébergé, avec `haraka-plugin-jitsi`.
- [Grappe](README.md#cluster) : plusieurs nœuds sur une même base de données PostgreSQL et un même
  compartiment S3.
- [Surveillance](../../../packages/observability/otel/README.md) (en anglais) : traces OpenTelemetry des sessions et des
  livraisons.
- [Sauvegardes et durabilité](README.md#backups) : `haraka backup`, `haraka restore` et les
  paramètres fsync.
- [Conservation des données et conservation à des fins juridiques](../../../packages/kernel/suite/README.md#retention-holds-and-exports-srcretention)
  (en anglais) : supprimer les anciens messages selon une politique, conservations à des fins juridiques et exportations.
- [Mises à niveau](upgrading.md) : passer à une version plus récente de v4.
- [Servir un site Web](README.md#serve-a-website-from-haraka) : un site statique sur le point d’écoute
  HTTPS.
- [Étendre l’API](plugins/extending-the-api.md) : les routes qu’un module d’extension ou un service ajoute au point d’écoute HTTP.
- [Porter un module d’extension v3](plugins/porting-from-v3.md) : passer un module d’extension v3 à l’API native, et les pièges du chemin.
