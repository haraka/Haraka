# Languages

Haraka v4 comes in English (`en`) and Canadian French (`fr-CA`). Each person chooses a language. An administrator sets
defaults for the server, a domain, a mailing list and a booking page.

This page says what the language changes, how Haraka picks one and where to set it. How to add a string or a language
is in [Localization](../dev/localization.md). The generated [locales page](../reference/generated/locales.md) lists the
negotiation order and every message namespace.

## Choose your language

Open **Settings → Appearance → Language** in the webmail, or **My account → Language** in the admin UI. Choose:

- **Automatic**
- **English**
- **Français (Canada)**

The page changes at once, with no reload. The choice is saved in your account, so it follows you to every device, and it
sets the language of the mail Haraka writes for you ([below](#mail-haraka-writes)). A sign-in without a mailbox account
(an operator who has no mailbox) keeps the choice on that device only; the admin UI says so.

**Automatic** reads your browser's languages in order. English and any French (`fr`, `fr-FR`, `fr-CA`) count, and every
French is Canadian French. Other languages count for nothing. If the browser names neither English nor French, Haraka
uses your domain's default, then the server's default, then English. A browser that asks for English keeps English even
when the default is French.

Before the first sign-in on a browser, the sign-in page cannot know your domain's or the server's default. It follows the
browser and falls back to English. After sign-in the browser remembers the default.

Add `?lang=fr` or `?lang=en` to a page address to see that page in that language once. Haraka does not remember it.

## What follows the language

| Where                                  | In your language                                                                                                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webmail                                | Mail, Calendar, Contacts, Files, Settings, filters, masked addresses, S/MIME, dialogs and messages                                                                               |
| Admin UI                               | Every screen, including the DNS and onboarding advice                                                                                                                            |
| Public pages                           | Booking pages, mailing list pages and archives, OAuth sign-in and consent, the one-click unsubscribe page, the names in an Apple profile                                         |
| Dates, times, numbers and sizes        | Written the way the language writes them: `Ko`, `Mo` and `Go` in French, a decimal comma. The week starts on your setting, else the language's                                   |
| Folders                                | The default folders (Inbox, Drafts, Sent, Trash, Junk, Archive) show in your language when the server still has their default names. A folder you renamed or made keeps its name |
| Names the webmail suggests             | A new folder, a new filter rule: written in your language when you make them, then fixed                                                                                         |
| Text the webmail writes into a message | The line above a reply (`On <date>, <sender> wrote:`) and the forward banner, in the language on screen when you write                                                           |
| Notifications                          | Calendar alerts and the "New mail" notices of the browser                                                                                                                        |
| Keyboard shortcuts                     | The descriptions and the names of the Enter, Esc, Shift and Delete keys. The letter keys are the same in every language                                                          |

## What stays English

- Protocol replies and text of SMTP, IMAP, POP3, ManageSieve and JMAP, including the `description` of a JMAP error (the
  webmail and admin UI show their own sentence for the error `type`).
- Logs, metrics, CLI output and MCP tool text.
- Bounce (DSN) text, TLS-RPT, feedback-loop replies, and the DNSBL and backup alerts sent to operators.
- Return receipts (MDN): Haraka does not know the sender's language.
- Search operators: `from:`, `to:`, `subject:`, `in:`, `has:`, `before:` and the others. The search box says so.
- `Re:` and `Fwd:` in subjects, and the header names in a forwarded message.
- The generated reference, package READMEs and developer pages.

## Pages for people who are not signed in

A visitor has no account. Each page takes the first source in its row that names English or French.

| Page                                                          | Order                                                                                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Booking page, its error and video call pages                  | `?lang=`, the owner's _Page language_, the browser, the language of the page's mail domain, the server default, English        |
| Mailing list pages (subscribe, confirm, unsubscribe, archive) | `?lang=`, the list's language, the browser, the language of the list's domain, the server default, English                     |
| One-click unsubscribe page of bulk mail                       | `?lang=`, the browser, the server default, English                                                                             |
| OAuth sign-in and consent                                     | `?lang=`; after sign-in, the person's own order (setting, domain, server); before it, the browser, the server default, English |
| Apple profile (`/mobileconfig`)                               | `?lang=`, the browser, the server default, English                                                                             |

On a booking page, a language the visitor picked in the webmail on the same browser comes before the owner's choice. The
language the visitor books in is kept with the booking: its event text, `event.ics`, invitation and error text stay in it.

## Settings for administrators

**Server default.** `i18n.ini`, key `[main] language`: `en` (the default) or `fr-CA`. It is the last choice before
English. A change applies at once, except on the one-click unsubscribe page, which reads it at start.

```ini
[main]
language = fr-CA
```

**Domain default.** The language of mail and pages for people at a domain who chose none; it beats the server default.

- Admin UI: **Domains** → the domain → **Language** → _Default language_: _Server default_, _English_ or _Français (Canada)_.
- Shell: `haraka auth -c <dir> domain set <domain> --language en|fr-CA|default`; `domain add <name> --language <tag>`
  sets it at creation. `fr` means `fr-CA`. `domain list` shows it.
- Operators set it on any domain, tenant admins on their own. Only local domains have one. An LDAP directory keeps none, so
  its domains follow the server default.

**Mailing list.** Admin UI → **Groups & lists** → the list → **Mailing list settings** → _Language of notices_: _Domain
default_, _English_ or _Français (Canada)_. It sets the notices to subscribers and the list's web pages and archive.

**Booking page.** Webmail → **Settings → Booking pages** → the page → _Page language_: _Visitor’s language_ (the default),
_English_ or _Français (Canada)_. It sets the page, its confirmation and the invitation.

## Mail Haraka writes

"Their order" is: the person's own setting, their domain's default, the server default, English. Haraka uses it for a
person without a browser at hand, such as someone who only uses IMAP.

| Mail                                                                                           | Language                                                                         |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| The notice that your password changed                                                          | Your order                                                                       |
| Invitations and updates from your calendar (the subject and the text Haraka adds)              | The organizer's order. A booking's event uses the language the visitor booked in |
| Booking notice to the owner (_Email me about bookings_)                                        | The owner's order                                                                |
| Booking event text, `event.ics`, invitation and errors for the visitor                         | The visitor's language, fixed when they book                                     |
| Mailing list notices to subscribers (confirmations, help, held posts, the text added to posts) | The list's language, else its domain's, else the server's                        |
| Default subject of a Sieve automatic reply and of a new-mail notification                      | The mailbox owner's order. The reply text you write stays as you wrote it        |
| Calendar alert push                                                                            | The owner's order, read when the alert fires                                     |
| "New mail" notice of the browser                                                               | The language the webmail has on that device                                      |
| Return receipts                                                                                | English                                                                          |

A language change does not rewrite mail already sent.

## The French and how to help

One agent session writes the French and a second session reviews it. The open-source community reviews it after that.
Each namespace has a status, `agent` or `community`: `community` means people of the community reviewed it. The
[locales page](../reference/generated/locales.md#namespaces) shows them.

To fix a word or check a screen, follow [Review a translation](../dev/localization.md#review-a-translation). Use the
[style guide](../l10n/fr-CA/style-guide.md) and the [glossary](../l10n/fr-CA/glossary.csv). Never copy translations from
GPL, AGPL or LGPL mail software: Roundcube, Dovecot, Pigeonhole, Cyrus, Radicale, Stalwart, WildDuck.
