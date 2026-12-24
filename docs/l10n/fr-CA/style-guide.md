# Haraka fr-CA style guide

Status: **v1, 2026-12-24. Agent draft, not yet reviewed by a Quebec reader.** Adapted from the Inlet-AP guide (v1, 2026-10-08).
It applies to every French string Haraka writes: webmail, admin UI, public pages, mail Haraka sends for people, push text and docs.
The glossary (`docs/l10n/fr-CA/glossary.csv`) and the banned list (`docs/l10n/fr-CA/banned-patterns.json`) are part of this guide.
If they disagree with this file, the glossary wins for words and this file wins for form. Glossary rows whose note starts
with `draft:` are unverified: use them, and expect the reviewer to change them.

The target is **Quebec French (fr-CA), not France French.** Machine translation defaults to France French.
Check every term against the glossary.

## 1. Address the reader as `vous`

Use `vous` everywhere. Never `tu`, never `on` for the reader.

| Do                            | Do not                   |
| ----------------------------- | ------------------------ |
| Choisissez un dossier.        | Choisis un dossier.      |
| Vous avez 3 messages non lus. | T’as 3 messages non lus. |

## 2. Typography (OQLF, Banque de dépannage linguistique 22039)

Quebec rules differ from France. Most of the difference is in the spaces. `⍽` below is U+00A0 (no-break space).

| Sign             | Rule                                                 | Example                           |
| ---------------- | ---------------------------------------------------- | --------------------------------- |
| `:`              | U+00A0 before, normal space after                    | `Objet⍽: réunion`                 |
| `;` `!` `?`      | **No space before** (OQLF; France puts a thin space) | `Supprimer cette règle?`          |
| `« »`            | Guillemets, U+00A0 inside each one                   | `«⍽Boîte de réception⍽»`          |
| Quote in a quote | `“ ”`                                                | `«⍽Il a écrit “urgent”⍽»`         |
| `%`              | U+00A0 before                                        | `12,5⍽%`                          |
| `$`              | U+00A0 before, symbol after the number               | `25,50⍽$`                         |
| Apostrophe       | Typographic `’` (U+2019) in every catalog            | `l’événement`, `d’abord`          |
| Ellipsis         | One character `…` (U+2026)                           | `Chargement…`, `Déplacer vers…`   |
| Range            | `à`, not a dash                                      | `de 9 h à 17 h`, `du 3 au 7 mars` |
| Number sign      | `n°`                                                 | `Message n°⍽12`                   |

Use `’`, never `'`: the folding step of the banned-pattern check treats both the same, and a straight `'` is an
escape character in ICU MessageFormat. Haraka messages do not use ICU syntax (see section 4), but one apostrophe
form keeps diffs and searches simple.

Use U+00A0, not U+202F, in strings you write. `Intl` emits U+00A0 for number grouping, percent and sizes in fr-CA
(checked on Node 24.22, ICU 78.3). It emits an ordinary space in `9 h 00`; leave that output as it is.

## 3. Numbers, dates, times and sizes

**Format with `Intl` and the catalog locale.** Never build a number, date, time, size or list by hand, and never put a
formatted value inside a translation: pass it as a placeholder or let the caller format it.

| What               | fr-CA                                  | English source             | Note                                                                                          |
| ------------------ | -------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------- |
| Number             | `1⍽234⍽567,89`                         | `1,234,567.89`             | Grouping U+00A0, decimal comma                                                                |
| Percent            | `12,5⍽%`                               | `12.5%`                    |                                                                                               |
| Date, long         | `14 mars 2026`                         | `March 14, 2026`           | No capital on months                                                                          |
| Date, with day     | `samedi 14 mars 2026`                  | `Saturday, March 14, 2026` | No capital on days                                                                            |
| Date, numeric      | `2026-03-14`                           | `2026-03-14`               | `dateStyle: 'short'` gives ISO                                                                |
| First of the month | `1er mars 2026`                        | `March 1, 2026`            |                                                                                               |
| Time               | `9 h 00`, `14 h 30`                    | `9:00 AM`, `2:30 PM`       | 24-hour clock. Use `hour: 'numeric', minute: '2-digit'`. `timeStyle: 'short'` pads: `09 h 05` |
| Relative time      | `il y a 3 jours`, `hier`               | `3 days ago`, `yesterday`  | `Intl.RelativeTimeFormat`                                                                     |
| List               | `a, b et c`                            | `a, b, and c`              | `Intl.ListFormat`; no comma before `et`                                                       |
| Size               | `1536⍽o`, `1,5⍽Ko`, `2,0⍽Mo`, `3,0⍽Go` | `1.5 KB`                   | `formatBytes` of `haraka/i18n`; see below                                                     |

Sizes: `formatBytes` counts octets in steps of 1024 and writes `o`, `Ko`, `Mo`, `Go`, `To` (the Quebec convention, capital `K`)
with a decimal comma and U+00A0 before the unit. `Intl` unit formatting prints a lowercase `ko`, so Haraka does not use it. A typed `KB`, `MB` or
`GB` fails the banned-pattern check. Input fields accept both spellings (`Ko`, `KB`, `Kio`) and a decimal comma.

The week starts on the user's setting, else the locale's (`Intl.Locale.getWeekInfo`: fr-CA starts on Sunday).
Say `fin de semaine`, never `week-end`.

## 4. Messages, plurals and placeholders

- A message is plain text with `{name}` placeholders and, for counts, a plural object `{ one, other }`.
  There is no ICU syntax, so `’` needs no escaping.
- **French `one` covers 0 and 1** (and 1,5): `0 message`, `1 message`, `2 messages`. Write both forms in full.
  Never write `message(s)`. Keep the empty state (`Aucun message`) in its own key.
- `Intl.PluralRules('fr-CA')` also returns `many` for 1 000 000 and above (`1 million de messages` needs `de`).
  A plural message may carry a `many` form for that case; without one the `other` form is used. Add `many` only where a count can reach a million.
- Keep the same placeholder names as English, once each, in any order. Reorder freely: `{count} sur {total}`.
- Placeholders hold values you cannot inspect (a folder name, a person). So:
  - never put one right after `de`, `le`, `la`, `que`, `ce` or `si`: elision (`d’Alice`) and contraction (`du`, `au`) break.
    Reword with a label (`Dossier : {name}`) or guillemets (`le dossier «⍽{name}⍽»`).
  - never place a participle or adjective after one: gender and number are unknown. `Dossier «⍽{name}⍽» supprimé` is fine
    because `dossier` is in the sentence; `{name} supprimé` is not.
- **Inline links, bold and buttons.** A message with an inline element is cut into pieces, never HTML. The sentence
  holds a named slot and the caller fills it with an element. The element text is its own key:

  | Key                 | fr-CA                                   |
  | ------------------- | --------------------------------------- |
  | `signin.terms`      | `En continuant, vous acceptez {terms}.` |
  | `signin.terms.link` | `les conditions d’utilisation`          |

  Put the article and preposition in the slot text (`les conditions…`, not `à {terms}` with `conditions`), so that `à + le` becomes `au`
  inside the piece that knows its noun. Slot names are identical in `en` and `fr-CA`. Do not split a sentence at a
  word that agrees with the next piece.

- Never put markup characters (`<`, `>`, `&`, `*`) in a message.

## 5. Capitals: sentence case

Titles, buttons, menu items, tabs, column headers and mail subjects use sentence case: a capital on the first word
and on proper nouns only (OQLF BDL 21497).

| Do                       | Do not                   |
| ------------------------ | ------------------------ |
| Boîte de réception       | Boîte De Réception       |
| Page de réservation      | Page De Réservation      |
| Paramètres du calendrier | Paramètres Du Calendrier |

No capital on months, days, languages or nationalities: `mars`, `lundi`, `français`.

## 6. How UI text is phrased

| Element                             | Form                                                    | Example                                                  |
| ----------------------------------- | ------------------------------------------------------- | -------------------------------------------------------- |
| Button, menu action, link that acts | **Infinitive**                                          | `Envoyer`, `Marquer comme lu`, `Téléverser des fichiers` |
| Instruction, empty state, help      | Imperative with `vous`                                  | `Choisissez un fichier.` `Glissez des fichiers ici.`     |
| Status                              | Past participle or short phrase, agreeing with its noun | `Envoyé`, `En file d’attente`, `Reporté jusqu’à 14 h 30` |
| Confirmation dialog                 | Question, then buttons that name the action             | `Supprimer la règle?` [Annuler] [Supprimer]              |
| Field label                         | Noun, no colon in the label itself                      | `Adresse courriel`, `Objet`                              |
| Push title                          | Short noun phrase or sentence, no final period          | `Nouveau message de {sender}`                            |
| Placeholder                         | A noun phrase or an example, not an instruction         | `Rechercher dans les courriels`                          |

Never use a bare `OK` button; name the action. Never `Cliquez ici`; the link text names its target.

**Error messages.** Say what happened, then what to do. Be calm and specific.

- No `Erreur!` alone, no exclamation mark, no `Oups`, no blame (`Vous avez saisi…`), no code as the only text.
- Name the object: `Impossible d’enregistrer la règle. Réessayez dans un instant.`
- When the server sends an unmapped English error, show it in parentheses after the French sentence (plan: server text).
- Do not translate server protocol text (SMTP replies, DSN, logs).

## 7. Gender-neutral writing (rédaction épicène)

1. First choice: an epicene word or a reword. `la personne organisatrice`, `les membres`, `destinataire`, `vous`.
2. Second choice: the full doublet. `administrateur ou administratrice`.
3. Only in a table header or chip with no room: a short doublet with parentheses, `abonné(e)`.
4. **Never the point médian** (`utilisateur·rice`) and never a dot, hyphen or slash inside a word. The OQLF does not accept them
   (BDL 25345). The banned-pattern check catches `·`, `.rice` and `-trice`.

Role names use the function: `Administration`, `Lecture seule`.

## 8. Words

The glossary is binding; its `forbidden` column lists what a translator must not write. The main decisions:

| Decision              | Rule                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------- |
| `email`               | `courriel` (OQLF). `courrier électronique` is allowed in formal text. One item is a `message`.             |
| `spam`                | `pourriel`. Folder `Pourriels`.                                                                            |
| `upload` / `download` | `téléverser` / `télécharger`. Never `télécharger` for upload.                                              |
| `mailbox`             | One IMAP or JMAP mailbox is a **`dossier`**. The whole store of an account is the **`boîte aux lettres`**. |
| `thread`              | `conversation`.                                                                                            |
| `label` / `keyword`   | `étiquette` in the UI; `mot-clé` only in protocol text.                                                    |
| `queue`               | `file d’attente` (outbound: `file d’envoi`).                                                               |
| `bounce`              | `message de non-livraison`; never `rebond`.                                                                |
| `calendar`            | `calendrier`; never `agenda`.                                                                              |
| `retention`           | `conservation`; never `rétention`.                                                                         |
| `subject`             | `objet`; never `sujet`.                                                                                    |
| `weekend`             | `fin de semaine`.                                                                                          |
| `chat`                | `clavardage`.                                                                                              |

System folders are shown by role in the user's language when the stored name is the English default:
`Boîte de réception`, `Brouillons`, `Envoyés`, `Corbeille`, `Pourriels`, `Archives`. A folder the user renamed is never changed.

Examples by area:

| Area     | Terms                                                                                                                                                                                                                   |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mail     | `Rédiger`, `Répondre`, `Répondre à tous`, `Transférer`, `Annuler l’envoi`, `Programmer l’envoi`, `Reporter`, `Pièce jointe`, `Accusé de lecture`, `Réponse d’absence`, `Adresse masquée`                                |
| Calendar | `Événement`, `Invitation`, `Participant`, `Récurrence`, `Rappel`, `Toute la journée`, `Fuseau horaire`, `Page de réservation`, `Disponibilité`, `Peut-être`                                                             |
| Contacts | `Carnet d’adresses`, `Contact`, `Groupe`                                                                                                                                                                                |
| Files    | `Fichier`, `Téléverser`, `Lien de partage`, `Lecture seule`, `Propriétaire`, `Partagé avec vous`                                                                                                                        |
| Admin    | `Domaine`, `Enregistrement DNS`, `Clé DKIM`, `File d’attente`, `Relais`, `Quota`, `Liste de blocage`, `Liste d’autorisation`, `Liste d’exclusion`, `Conservation`, `Journal de vérification`, `Sauvegarde`, `Locataire` |
| Security | `Se connecter`, `Se déconnecter partout`, `Mot de passe`, `Mot de passe d’application`, `Clé d’accès`, `Connexion en deux étapes`, `Jeton d’API`, `Chiffrer`, `Signature numérique`, `Certificat`, `Hameçonnage`        |

Quebec forms, not France forms: `courriel`, `pourriel`, `téléverser`, `clavardage`, `fin de semaine`, `infolettre`,
`hameçonnage`, `pièce jointe`, `journal de vérification`, `notification poussée`, `se désabonner`.

## 9. What is never translated

- **Brand and protocol names.** Haraka, Haraka Mail, IMAP, JMAP, SMTP, POP3, CalDAV, CardDAV, DKIM, SPF, DMARC, ARC, S/MIME, TLS,
  MTA-STS, DNS, MX, Sieve, WebAuthn, MCP. The French noun phrase around them stays: `la politique DMARC`, `un enregistrement SPF`.
- **Keyboard keys.** The names printed on French keyboards are translated: `Esc` is `Échap`, `Enter` is `Entrée`, `Shift` is `Maj`,
  `Delete` is `Suppr`. `Ctrl`, `Alt`, `Tab` and `⌘` stay. The shortcut letters themselves do not change between languages.
- **Search operators**: `from:`, `to:`, `in:`, `has:attachment`. The help text around them is translated.
- **Prefixes and header names**: `Re:`, `Fwd:`, and the names in a forward block (`From`, `To`, `Date`, `Subject`).
  Reply detection also accepts `TR :`, `RE :`, `Réf :`.
- **Names of things a user creates**: folders, labels, rules, calendars, address books, contacts, masked address labels, lists,
  booking pages, file names. A default name the app proposes (`Rule 3`, `Untitled folder`) is written once in the creator's language.
- **Codes and data**: status keys, JMAP types, URLs, routes, placeholder names, ICS and header values, addresses.
- **Third-party names.** Apple's own screens keep their French names (`Réglages`, iOS); ours is `Paramètres`.

## 10. Length

French is often longer than English. The pseudo-locale (`en-XA`) layout test stands in for it: it must expand text at
least as much as the budget below, else it does not protect the layout (check the expansion factor when you set it up; this guide assumes 1.3 or more).
Buttons, tabs, chips, column headers and push titles: at most **1.3 times** the English length. If a string is too long, reword it.
Do not invent abbreviations a reader must guess. `p. j.` and `Cci` are the only short forms in common use.

## 11. Examples

| English                                 | Wrong (France or machine)                           | fr-CA                                                          |
| --------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------- |
| Compose                                 | Composer                                            | Rédiger                                                        |
| Send                                    | Envoyer le mail                                     | Envoyer                                                        |
| Email address                           | Adresse e-mail                                      | Adresse courriel                                               |
| Upload files                            | Uploader des fichiers                               | Téléverser des fichiers                                        |
| Mark as spam                            | Marquer comme spam                                  | Signaler comme pourriel                                        |
| You have 3 unread messages              | Vous avez 3 message(s) non lu(s)                    | Vous avez 3 messages non lus.                                  |
| Attachments (3)                         | Pièces attachées (3)                                | 3 pièces jointes                                               |
| Snooze until tomorrow                   | Snoozer jusqu’à demain                              | Reporter à demain                                              |
| Delete this rule?                       | Supprimer cette règle ?                             | Supprimer cette règle?                                         |
| Meeting at 2:30 PM                      | Meeting à 2:30 PM                                   | Réunion à 14 h 30                                              |
| Couldn’t save the filter. Try again.    | Oups! Erreur lors de la sauvegarde.                 | Impossible d’enregistrer le filtre. Réessayez dans un instant. |
| Sign out everywhere                     | Se délogger partout                                 | Se déconnecter partout                                         |
| Set up two-step sign-in                 | Activer la double authentification                  | Configurer la connexion en deux étapes                         |
| Messages stay in Trash for {days} days. | Les messages restent {days} jours dans la poubelle. | Les messages restent dans la corbeille pendant {days} jours.   |
| Open Settings → Masked addresses        | Ouvrez Réglages → Adresses jetables                 | Ouvrez Paramètres → Adresses masquées                          |
| Quota almost full                       | Contingent presque atteint                          | Quota presque atteint                                          |

## 12. How a reviewer checks a translation

A reviewer is a different session from the translator. For each key:

1. **Meaning.** Read the English and the French. Check numbers, negations, and who does what.
2. **Glossary.** Every glossary term appears in its `fr-CA` form; no `forbidden` form appears.
   A `draft:` row that the string depends on goes in the review notes.
3. **Banned patterns.** The catalog test runs `banned-patterns.json`; resolve each hit or justify it in the review note.
4. **Typography.** Section 2: U+00A0 before `:`, inside `«  »`, before `%` and `$`; no space before `; ! ?`; `’`; one `…`; no straight `'`.
5. **Placeholders and plurals.** Same names as English; `one` and `other` both present; no elision or agreement hazards (section 4).
6. **Length.** Buttons, tabs and chips within 1.3 times; look at the pseudo-locale screenshot, then the real fr-CA one.
7. **Context.** Open the screen in fr-CA. A word that fits alone may clash with its neighbours (`Envoyer` on a send button,
   `Envoyé` on a chip). Check the same term is used on every screen.

## Sources

- The Inlet-AP repository: its fr-CA style guide, glossary and banned-pattern list (own work).
- OQLF Banque de dépannage linguistique: 22039 (espacement), 21497 (majuscules), 25345 (doublets abrégés); OQLF Grand dictionnaire
  terminologique, cited by term in the glossary `source` column (no fiche numbers are given where none was verified).
- RFC 5321, 5322, 5545, 6376, 7208, 7489, 8620, 8621 for protocol names and field labels.
- `Intl` output: Node 24.22.1 (ICU 78.3), 2026-12-24, for every format example in section 3.
