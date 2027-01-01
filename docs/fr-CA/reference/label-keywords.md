---
sourceHash: "57334d128706"
sections:
  "label-keywords": "5331b1b7435e"
  "name": "5e29bb19507f"
  "definitions": "fc7c5475b33a"
  "placement": "09aeb9272322"
  "imap": "762d92320b96"
  "sieve": "cfaf3dcb4394"
  "limits": "b699848dce8a"
  "delete": "da0ab0b3a042"
status: machine
translatedBy: agent-webmail-labels
---

# Mots-clés d’étiquettes {#label-keywords}

Une étiquette de la messagerie Web est un mot-clé posé sur le message. Cette page s’adresse aux clients IMAP, aux scripts Sieve et aux clients JMAP qui la rencontrent.

| Où | Comment l’étiquette se lit |
| --- | --- |
| IMAP | Le drapeau `$label.factures`. `STORE +FLAGS ($label.factures)` le pose et `-FLAGS` le retire. |
| JMAP | Le mot-clé `$label.factures`, toujours en minuscules : correctif `keywords/$label.factures` de `Email/set`, filtre `hasKeyword`. |
| Sieve | `addflag "$label.factures";` ou `fileinto :flags "$label.factures" "Folder";` avec `require "imap4flags";`. |
| Messagerie Web | Une pastille de couleur portant le nom de l’étiquette, et une recherche : `label:factures`. |

## Nom {#name}

Le mot-clé est `$label.` suivi d’un identifiant court. La messagerie Web fabrique cet identifiant une seule fois, à la création de l’étiquette, à partir du nom : lettres et chiffres sans accents, en minuscules, reliés par des traits d’union, 40 caractères au plus (`Été 2026` donne `ete-2026`). Un nom sans lettre ni chiffre reçoit `l` et six chiffres hexadécimaux. Un identifiant déjà pris reçoit `-2`, `-3`, et ainsi de suite. Renommer une étiquette ne change que son nom affiché. Le mot-clé, les messages et les scripts Sieve restent tels quels.

Un mot-clé créé par un autre logiciel apparaît dans la messagerie Web dès qu’une étiquette porte son identifiant : créez une étiquette dont le nom donne le même identifiant (le nom `Factures` donne `factures`).

## Où sont conservés le nom, la couleur et l’icône {#definitions}

Dans les paramètres de messagerie Web du compte (JMAP `WebmailSettings`, propriété `labels`, une entrée par identifiant), de sorte que chaque appareil montre les mêmes étiquettes. La sauvegarde du magasin (`haraka backup`) les inclut avec le reste du compte. Les logiciels de courriel ne voient que le mot-clé. Un mot-clé `$label.` sans définition reste sur le message et la messagerie Web ne le montre pas.

Une étiquette appartient à la boîte de courriel d’une personne. Un compte partagé ne montre aucune étiquette, et une personne qui y a accès ne voit pas celles du propriétaire.

## Ce que fait une étiquette au message {#placement}

Rien d’autre. Une étiquette ne déplace pas un message : il reste dans son dossier, et une copie ou un déplacement conserve le drapeau. La liste d’une étiquette dans la messagerie Web cherche dans tous les dossiers, sauf Corbeille et Pourriels.

L’étiquette d’une conversation va sur chacun de ses messages, et un message qui arrive plus tard dans la conversation n’en a pas au départ.

## IMAP {#imap}

`FLAGS`, dans la réponse à `SELECT`, liste les mots-clés utilisés dans ce dossier : une nouvelle étiquette y figure donc avant le premier `FETCH`. `PERMANENTFLAGS` contient `\*` là où la personne peut modifier les drapeaux. Les mots-clés IMAP ne distinguent pas les majuscules des minuscules, et le magasin garde la casse écrite en premier. JMAP écrit toujours en minuscules : `$Label.Work` posé par un client IMAP se lit donc `$label.work` en JMAP. Les identifiants de la messagerie Web sont en minuscules.

## Sieve {#sieve}

`addflag "$label.factures";` ajoute le drapeau au message. Il passe à un `fileinto` ultérieur qui n’a pas `:flags`, et au `keep` implicite. `fileinto :flags "$label.factures" "Folder";` fixe les drapeaux de cette copie exactement à la liste donnée. Un drapeau qui n’est pas un mot-clé IMAP valide est ignoré.

Le générateur de règles de filtre (Paramètres → Filtres) offre l’action _Appliquer une étiquette_. Une règle qui déplace aussi le message écrit un seul `fileinto :create :flags "…"` qui réunit l’étiquette, _Marquer comme lu_ et _Ajouter un drapeau_ : sa copie porte ces drapeaux et aucun de ceux qu’une règle précédente a ajoutés. Une règle sans déplacement écrit `addflag`. Les règles conservent l’identifiant : renommer une étiquette n’oblige à rien changer.

## Limites {#limits}

- 100 étiquettes par compte. `WebmailSettings/set` en refuse davantage avec `invalidProperties`.
- 64 mots-clés sur un message qui ne sont pas des drapeaux système (`$seen`, `$flagged`, `$answered`, `$draft`). `Email/set`, `Email/import` et `Email/copy` en refusent davantage avec l’erreur `tooManyKeywords` (RFC 8621, § 5.3). Un message qui en a déjà plus, à cause d’un client IMAP ou d’un script Sieve, peut encore changer, mais ne gagne aucun mot-clé. IMAP et Sieve n’ont pas de plafond.
- Un nom d’étiquette compte de 1 à 64 caractères. Deux étiquettes d’un compte ne peuvent pas avoir des noms qui ne diffèrent que par la casse ou les accents.

## Supprimer une étiquette {#delete}

La messagerie Web retire le mot-clé de tous les messages, dans tous les dossiers, puis supprime la définition. La boîte de dialogue indique combien de messages changent et nomme les règles de filtre et les scripts Sieve qui utilisent le mot-clé. Un message que la personne ne peut pas modifier, dans un dossier partagé, garde le mot-clé. Une suppression interrompue en cours de route laisse l’étiquette : la supprimer de nouveau la termine.
