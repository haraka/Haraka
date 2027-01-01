# Label keywords

A webmail label is a keyword on the message. This page is for IMAP clients, Sieve scripts and JMAP clients that meet it.

| Where | How a label reads |
| --- | --- |
| IMAP | The flag `$label.factures`. `STORE +FLAGS ($label.factures)` sets it and `-FLAGS` clears it. |
| JMAP | The keyword `$label.factures`, always lower case: `Email/set` patch `keywords/$label.factures`, filter `hasKeyword`. |
| Sieve | `addflag "$label.factures";` or `fileinto :flags "$label.factures" "Folder";` with `require "imap4flags";`. |
| Webmail | A coloured chip with the label's name, and a search: `label:factures`. |

## Name {#name}

The keyword is `$label.` and a slug. The webmail makes the slug once, when the label is created, from the name:
letters and digits without accents, lower case, joined by hyphens, at most 40 characters (`Été 2026` gives
`ete-2026`). A name with no letter or digit gets `l` and six hexadecimal digits. A slug already in use gets `-2`, `-3`
and so on. Renaming a label changes only its display name. The keyword, the messages and the Sieve scripts stay as
they are.

A keyword made by another program shows in the webmail once a label has its slug: make a label whose name gives the
same slug (the name `Factures` gives `factures`).

## Where the name, colour and icon are kept {#definitions}

In the account's webmail settings (JMAP `WebmailSettings`, property `labels`, one entry per slug), so every device shows
the same labels. The store backup (`haraka backup`) includes them with the rest of the account. Mail programs see only
the keyword. A `$label.` keyword with no definition stays on the message and the webmail does not show it.

A label belongs to one person's own mailbox. A shared account shows no labels, and a person with access to it does not
see the owner's.

## What a label does to the message {#placement}

Nothing else. A label does not move a message: it stays in its folder, and a copy or move keeps the flag. The list of a
label in the webmail searches every folder except Trash and Junk.

A conversation's label goes on every message in it, and a message that arrives later in the conversation starts without
it.

## IMAP {#imap}

`FLAGS` in the reply to `SELECT` lists the keywords in use in that folder, so a new label shows there before the first
`FETCH`. `PERMANENTFLAGS` has `\*` where the person may change flags. IMAP keywords are case-insensitive and the store
keeps the case first written. JMAP always writes lower case, so `$Label.Work` set by an IMAP client reads as
`$label.work` in JMAP. The webmail's slugs are lower case.

## Sieve {#sieve}

`addflag "$label.factures";` adds the flag to the message. It carries to a later `fileinto` that has no `:flags`, and to
the implicit `keep`. `fileinto :flags "$label.factures" "Folder";` sets the flags of that copy to exactly the list. A
flag that is not a valid IMAP keyword is dropped.

The filter rule builder (Settings → Filters) has the action *Apply label*. A rule that also moves the message writes one
`fileinto :create :flags "…"` with the label, *Mark as read* and *Flag* together, so its copy has those flags and no
flag an earlier rule added. A rule without a move writes `addflag`. Rules keep the slug, so a renamed label needs no
change to them.

## Limits {#limits}

- 100 labels in an account. `WebmailSettings/set` refuses more with `invalidProperties`.
- 64 keywords on a message that are not the system flags (`$seen`, `$flagged`, `$answered`, `$draft`). `Email/set`,
  `Email/import` and `Email/copy` refuse more with the `tooManyKeywords` error (RFC 8621 §5.3). A message that already has
  more, from an IMAP client or a Sieve script, can still change, and gains no keyword. IMAP and Sieve have no cap.
- A label name has 1 to 64 characters. Two labels of an account cannot have names that differ only by case or accents.

## Deleting a label {#delete}

The webmail takes the keyword off every message, in every folder, and then removes the definition. The dialog says how
many messages change and names the filter rules and Sieve scripts that use the keyword. A message the person may not
change, in a shared folder, keeps the keyword. A delete that stops half way leaves the label, so deleting again finishes
it.
