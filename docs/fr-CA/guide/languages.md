---
sourceHash: "9aa5dfa1ff88"
sections:
  "languages": "9531853dc407"
  "choose-your-language": "8b88e6a62d16"
  "what-follows-the-language": "296680434e0e"
  "what-stays-english": "77bb2a8170cc"
  "pages-for-people-who-are-not-signed-in": "0cdf443fdf5b"
  "settings-for-administrators": "c6077b854d87"
  "mail-haraka-writes": "4efc085428ff"
  "the-french-and-how-to-help": "d6f117995367"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd4
---

# Langues {#languages}

Haraka v4 est offert en anglais (`en`) et en français canadien (`fr-CA`). Chaque personne choisit sa langue. Une personne
administratrice définit des valeurs par défaut pour le serveur, un domaine, une liste de diffusion et une page de réservation.

Cette page explique ce que la langue change, comment Haraka en choisit une et où la définir. Pour savoir comment ajouter
une chaîne ou une langue, consultez [Localisation](../../dev/localization.md) (en anglais). La
[page des paramètres régionaux](../../reference/generated/locales.md) (en anglais), générée, donne l’ordre de négociation et
chaque espace de noms de messages.

## Choisir votre langue {#choose-your-language}

Ouvrez **Paramètres → Apparence → Langue** dans la messagerie Web, ou **Mon compte → Langue** dans l’interface
d’administration. Choisissez :

- **Automatique**
- **English**
- **Français (Canada)**

La page change aussitôt, sans rechargement. Le choix est enregistré dans votre compte : il vous suit sur tous vos
appareils et il détermine la langue des courriels que Haraka rédige pour vous ([ci-dessous](#mail-haraka-writes)). Une
connexion sans compte de boîte aux lettres (une personne exploitante sans boîte aux lettres) garde le choix sur cet
appareil seulement; l’interface d’administration l’indique.

**Automatique** lit dans l’ordre les langues de votre navigateur. L’anglais et tout français (`fr`, `fr-FR`, `fr-CA`)
comptent, et tout français est du français canadien. Les autres langues ne comptent pas. Si le navigateur ne nomme ni
l’anglais ni le français, Haraka utilise la langue par défaut de votre domaine, puis celle du serveur, puis l’anglais. Un
navigateur qui demande l’anglais garde l’anglais, même si la langue par défaut est le français.

Avant la première connexion sur un navigateur, la page de connexion ne peut pas connaître la langue par défaut de votre
domaine ni celle du serveur. Elle suit le navigateur et se rabat sur l’anglais. Après la connexion, le navigateur retient
la langue par défaut.

Ajoutez `?lang=fr` ou `?lang=en` à l’adresse d’une page pour la voir une fois dans cette langue. Haraka ne s’en souvient
pas.

## Ce qui suit la langue {#what-follows-the-language}

| Où                                                | Dans votre langue                                                                                                                                                                                                                       |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Messagerie Web                                    | Courriel, Calendrier, Contacts, Fichiers, Paramètres, filtres, adresses masquées, S/MIME, boîtes de dialogue et messages                                                                                                                |
| Interface d’administration                        | Chaque écran, y compris les conseils sur le DNS et la mise en route                                                                                                                                                                     |
| Pages publiques                                   | Pages de réservation, pages et archives des listes de diffusion, connexion et autorisation OAuth, page de désabonnement en un clic, noms dans un profil Apple                                                                           |
| Dates, heures, nombres et tailles                 | Écrits comme la langue les écrit : `Ko`, `Mo` et `Go` en français, une virgule décimale. La semaine commence le jour que vous avez choisi, sinon celui de la langue                                                                     |
| Dossiers                                          | Les dossiers par défaut (Boîte de réception, Brouillons, Envoyés, Corbeille, Pourriels, Archives) s’affichent dans votre langue quand le serveur a encore leurs noms par défaut. Un dossier que vous avez renommé ou créé garde son nom |
| Noms que la messagerie Web propose                | Un nouveau dossier, une nouvelle règle de filtre : écrits dans votre langue à leur création, puis figés                                                                                                                                 |
| Texte que la messagerie Web écrit dans un message | La ligne qui précède une réponse (`On <date>, <sender> wrote:` en anglais) et le bandeau d’un transfert, dans la langue affichée à l’écran quand vous rédigez                                                                           |
| Notifications                                     | Les rappels du calendrier et les avis « Nouveau courriel » du navigateur                                                                                                                                                                |
| Raccourcis clavier                                | Les descriptions et les noms des touches Entrée, Échap, Maj et Suppr. Les touches de lettres sont les mêmes dans toutes les langues                                                                                                     |

## Ce qui reste en anglais {#what-stays-english}

- Les réponses et le texte des protocoles SMTP, IMAP, POP3, ManageSieve et JMAP, y compris la `description` d’une erreur
  JMAP (la messagerie Web et l’interface d’administration affichent leur propre phrase pour le `type` de l’erreur).
- Les journaux, les métriques, la sortie de la ligne de commande et le texte des outils MCP.
- Le texte des messages de non-livraison (DSN), TLS-RPT, les réponses des boucles de rétroaction, ainsi que les alertes
  DNSBL et de sauvegarde envoyées aux personnes exploitantes.
- Les accusés de lecture (MDN) : Haraka ne connaît pas la langue de la personne expéditrice.
- Les opérateurs de recherche : `from:`, `to:`, `subject:`, `in:`, `has:`, `before:` et les autres. La zone de recherche
  le précise.
- `Re:` et `Fwd:` dans les objets, et les noms d’en-têtes dans un message transféré.
- La référence générée, les README des paquets et les pages destinées aux personnes développeuses.

## Pages pour les personnes non connectées {#pages-for-people-who-are-not-signed-in}

Une personne visiteuse n’a pas de compte. Chaque page retient la première source de sa ligne qui nomme l’anglais ou le
français.

| Page                                                                               | Ordre                                                                                                                                                                         |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Page de réservation, ses pages d’erreur et d’appel vidéo                           | `?lang=`, la _Langue de la page_ choisie par la personne propriétaire, le navigateur, la langue du domaine de courriel de la page, la langue par défaut du serveur, l’anglais |
| Pages d’une liste de diffusion (abonnement, confirmation, désabonnement, archives) | `?lang=`, la langue de la liste, le navigateur, la langue du domaine de la liste, la langue par défaut du serveur, l’anglais                                                  |
| Page de désabonnement en un clic des envois en masse                               | `?lang=`, le navigateur, la langue par défaut du serveur, l’anglais                                                                                                           |
| Connexion et autorisation OAuth                                                    | `?lang=`; après la connexion, l’ordre propre à la personne (paramètre, domaine, serveur); avant, le navigateur, la langue par défaut du serveur, l’anglais                    |
| Profil Apple (`/mobileconfig`)                                                     | `?lang=`, le navigateur, la langue par défaut du serveur, l’anglais                                                                                                           |

Sur une page de réservation, une langue que la personne visiteuse a choisie dans la messagerie Web, sur le même
navigateur, passe avant le choix de la personne propriétaire. La langue dans laquelle la personne réserve est conservée
avec la réservation : le texte de l’événement, `event.ics`, l’invitation et les textes d’erreur restent dans cette langue.

## Paramètres d’administration {#settings-for-administrators}

**Langue par défaut du serveur.** `i18n.ini`, clé `[main] language` : `en` (la valeur par défaut) ou `fr-CA`. C’est le
dernier choix avant l’anglais. Un changement s’applique aussitôt, sauf sur la page de désabonnement en un clic, qui le lit
au démarrage.

```ini
[main]
language = fr-CA
```

**Langue par défaut du domaine.** La langue des courriels et des pages pour les personnes d’un domaine qui n’en ont choisi
aucune; elle l’emporte sur la langue par défaut du serveur.

- Interface d’administration : **Domaines** → le domaine → **Langue** → *Langue par défaut* : _Valeur par défaut du
  serveur_, _English_ ou _Français (Canada)_.
- Ligne de commande : `haraka auth -c <dir> domain set <domain> --language en|fr-CA|default`; `domain add <name> --language <tag>`
  le définit à la création. `fr` signifie `fr-CA`. `domain list` l’affiche.
- Les personnes exploitantes peuvent le définir sur n’importe quel domaine, et l’administration d’un locataire sur ses
  propres domaines. Seuls les domaines locaux en ont une. Un annuaire LDAP n’en garde aucune; ses domaines suivent donc la
  langue par défaut du serveur.

**Liste de diffusion.** Interface d’administration → **Groupes et listes** → la liste → **Paramètres de la liste de
diffusion** → *Langue des avis* : _Langue par défaut du domaine_, _English_ ou _Français (Canada)_. Elle s’applique aux avis
envoyés aux personnes abonnées ainsi qu’aux pages Web et aux archives de la liste.

**Page de réservation.** Messagerie Web → **Paramètres → Pages de réservation** → la page → *Langue de la page* :
_Langue de la personne visiteuse_ (la valeur par défaut), _English_ ou _Français (Canada)_. Elle s’applique à la page, à sa
confirmation et à l’invitation.

## Courriels que Haraka rédige {#mail-haraka-writes}

L’« ordre » d’une personne est le suivant : son propre paramètre, la langue par défaut de son domaine, la langue par défaut
du serveur, l’anglais. Haraka l’utilise pour une personne sans navigateur sous la main, par exemple quelqu’un qui utilise
seulement IMAP.

| Courriel                                                                                                                | Langue                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| L’avis de changement de votre mot de passe                                                                              | Votre ordre                                                                                                                         |
| Invitations et mises à jour de votre calendrier (l’objet et le texte que Haraka ajoute)                                 | L’ordre de la personne organisatrice. L’événement d’une réservation utilise la langue dans laquelle la personne visiteuse a réservé |
| Avis de réservation envoyé à la personne propriétaire (_Me prévenir par courriel des réservations_)                     | L’ordre de la personne propriétaire                                                                                                 |
| Texte de l’événement, `event.ics`, invitation et erreurs pour la personne visiteuse                                     | La langue de la personne visiteuse, fixée au moment de la réservation                                                               |
| Avis d’une liste de diffusion aux personnes abonnées (confirmations, aide, messages retenus, texte ajouté aux messages) | La langue de la liste, sinon celle de son domaine, sinon celle du serveur                                                           |
| Objet par défaut d’une réponse automatique Sieve et d’une notification de nouveau message                               | L’ordre de la personne propriétaire de la boîte aux lettres. Le texte de réponse que vous écrivez reste tel que vous l’avez écrit   |
| Notification poussée d’un rappel du calendrier                                                                          | L’ordre de la personne propriétaire, lu au déclenchement du rappel                                                                  |
| Avis « Nouveau courriel » du navigateur                                                                                 | La langue que la messagerie Web utilise sur cet appareil                                                                            |
| Accusés de lecture                                                                                                      | Anglais                                                                                                                             |

Un changement de langue ne réécrit pas les courriels déjà envoyés.

## Le français et comment aider {#the-french-and-how-to-help}

Une session d’agent rédige le français et une deuxième session le révise. La communauté du logiciel libre le révise
ensuite. Chaque espace de noms a un statut, `agent` ou `community` : `community` signifie que des personnes de la communauté
l’ont révisé. La [page des paramètres régionaux](../../reference/generated/locales.md#namespaces) (en anglais) les affiche.

Pour corriger un mot ou vérifier un écran, suivez [Réviser une traduction](../../dev/localization.md#review-a-translation)
(en anglais). Utilisez le [guide de style](../../l10n/fr-CA/style-guide.md) (en anglais) et le
[glossaire](../../l10n/fr-CA/glossary.csv). Ne copiez jamais de traductions de logiciels de courriel sous licence GPL,
AGPL ou LGPL : Roundcube, Dovecot, Pigeonhole, Cyrus, Radicale, Stalwart, WildDuck.
