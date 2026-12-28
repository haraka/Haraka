# Localization

Haraka's web apps, public pages and the mail it writes for people come in English (`en`) and Canadian French (`fr-CA`).
The design is in [the plan](../plans/i18n.md). This page is for contributors: how to add a string, a plural, an element
inside a sentence, a namespace or a language; how the checks work; how to review a translation.

Text that stays English: protocol replies, logs, metrics, CLI output, DSN text, MCP tool text and JMAP error
`description` values. The list is `tools/i18n/english-only.json`, and a test fails when a listed file imports the catalog.

## The pieces

| Piece | Where |
| --- | --- |
| `haraka/i18n`: locales, `negotiate()`, `t()`, plurals, `Intl` helpers, pseudo-locale | `packages/kernel/haraka/src/i18n/` |
| The guard for literals that skip `t()` | `tools/i18n/check.ts`, `extract.ts`, `allowed.json`, `english-only.json` |
| The catalog completeness checks | `tools/i18n/catalog.ts`, `test/i18n/catalog.test.ts` |
| fr-CA style guide, glossary, banned wording, review status | `docs/l10n/fr-CA/` |
| The documentation twins: scope and the check that keeps them in step | `docs/l10n/scope.json`, `tools/docs-l10n/` |

`haraka/i18n` is a leaf module: it imports no `node:` module and touches no `document` or `window`, so browser bundles,
Node servers and core pages share it.

## Choosing the language

`negotiate()` is one pure function for the browser and the server. First match wins:

1. `explicit`: `?lang=` on the URL
2. `account`: the signed-in person's own setting
3. `device`: the language this device remembers
4. `override`: the owner's language for a booking page or list
5. `accept`: `Accept-Language`, or `navigator.languages`
6. `domainDefault`
7. `serverDefault`
8. `en`

A source in a language without a catalog has no opinion, so `Accept-Language: de, fr` gives `fr-CA`. Any `fr` or `fr-*` tag
means `fr-CA`. Server code that writes for a person with no browser at hand (mail, push text) calls
`languageForPerson({ account, domainDefault, serverDefault })`.

## Add a string

A namespace module holds the English catalog. Name it `<name>.i18n.ts`: the catalog test finds namespaces by that suffix.

```ts
// mail.i18n.ts
import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const mail = defineNamespace('webmail-mail', {
  'list.empty': 'No conversations',
  'list.count': { one: '{count} conversation', other: '{count} conversations' },
  'folder.delete': 'Delete the folder “{name}”?',
  'terms.accept': 'I have read the {terms}.',
} as const)

registerCatalog('webmail-mail', 'fr-CA', () => import('./mail.fr-CA.ts'))
```

The French file satisfies the same shape. A missing or extra key, or a plain message where English has a plural one, is
a type error.

```ts
// mail.fr-CA.ts
import type { Translation } from 'haraka/i18n'
import type { mail } from './mail.i18n.ts'

const fr: Translation<typeof mail.en> = {
  'list.empty': 'Aucune conversation',
  'list.count': { one: '{count} conversation', other: '{count} conversations' },
  'folder.delete': 'Supprimer le dossier «\u00a0{name}\u00a0»?',
  'terms.accept': 'J’ai lu les {terms}.',
}
export default fr
```

Use it:

```ts
mail.t('list.empty')
mail.t('list.count', { count: 3 })
mail.in('fr-CA').t('folder.delete', { name })  // a given locale, for server code
```

- **Keys** are typed: `mail.t('nope')` does not compile. Placeholders are typed too: `t` requires one value per `{name}`.
- **Placeholders** are `{name}`; other braces are text. A number value is formatted as a quantity in the locale (`1 234`
  or `1,234`). Pass a string to print digits as they are (a year).
- **Plurals** are `{ one, other }`. The `count` value selects the form with `Intl.PluralRules`. French `one` covers 0 and
  1. A `many` form is optional (fr-CA uses it from 1 000 000); without it `other` applies.
- **Dates, numbers, sizes, lists and relative times** never go inside a message. Format them with the helpers of
  `haraka/i18n` (`formatDate`, `formatBytes`, `formatList`, `formatRelative`, `formatDuration`, …) and pass the result in.
  `parseNumber` and `parseBytes` read what a person typed, with a decimal comma.
- **An element inside a sentence**: write a placeholder and leave its value out. `parts()` returns text and slots; the
  caller fills the slots. Messages never hold HTML.

```tsx
const parts = mail.parts('terms.accept')            // ['I have read the ', { slot: 'terms' }, '.']
<label>{fillSlots(parts, { terms: <a href="/terms">{mail.t('terms.title')}</a> })}</label>
```

- **Namespaces** are lowercase words joined by `-` or `.`. A plugin's namespaces start with `plugin.<plugin-name>`
  (`plugin.spf-report`). Plugins call the same `defineNamespace` and `registerCatalog`.
- **Loading**: English is bundled with its namespace. Call `await loadCatalogs('fr-CA', ['webmail-mail'])` before
  rendering French; it resolves with the namespaces that failed to load, which render in English. Do not retry a failed
  `import()`: browsers cache the failure.
- **Missing translations** throw under `node --test` and when `HARAKA_I18N_STRICT=1`, and show the English text
  otherwise. `setStrict()` overrides both.
- **Keys built at run time** (`status.${id}`) need `defineNamespace(name, catalog, { dynamicPrefixes: ['status.'] })`
  so the unused-key check skips them.

## The webmail runtime

The webmail shows no text of a namespace before its catalog is loaded, and changes language without a reload.

| Piece | Where |
| --- | --- |
| The language holder: `chooseLocale()`, `AppLocale`, `pageLanguage()` | `src/webmail/locale.ts` |
| The provider, `useLocale()`, `useT(ns)`, `Trans`, `useAccountLanguage()` | `ui/webmail/i18n.tsx` |
| The barrel that imports every webmail namespace | `ui/webmail/catalogs.ts` |
| The language row of Settings | `ui/webmail/language-row.tsx` (namespace `webmail-core`) |
| The text of the service worker | `src/webmail/sw-language.ts`, `ui/webmail/worker-text.ts` |
| The formatter cache, `localeTag()`, `localeWeek()` | `src/webmail/format.ts` |

**Where the language comes from.** `chooseLocale()` runs `negotiate()` over `?lang=` (also `en-XA`), the signed-in setting
(`WebmailSettings.language`), the language this device remembers (`localStorage` `haraka.language`), the language the server
chose for the page, `navigator.languages` (a language without a catalog counts for nothing), and last the default the JMAP
session names (`defaultLanguage` in the webmail capability: the person's domain, else `i18n.ini`). The device keeps the last
default (`haraka.defaultLanguage`), so the next start paints it before the session arrives. `main.tsx` starts `appLocale.start()` beside the config and session
requests and renders nothing before it resolves, so a device that remembers French paints French. After sign-in
`useAccountLanguage(images)` applies the setting once `WebmailSettings` has loaded, and again when a push says another
device changed it; the device then remembers it (`DEVICE_KEY`). A device meeting a French setting for the first time
shows English until the settings arrive. `?lang=` is never remembered.

**Switching.** `appLocale.setAccount(setting)` loads the catalogs of every registered namespace, then switches: it calls
`setLocale()`, sets `<html lang>` and `dir`, and tells subscribers. Of two quick changes the later one wins. A catalog
that fails to load renders in English.

**Use it in a component.**

```tsx
import { Trans, useT } from './i18n.tsx'
import { mail } from './mail.i18n.ts'

function Terms() {
  const t = useT(mail) // re-renders when the language changes
  return (
    <label>
      <Trans ns={mail} k="terms.accept" slots={{ terms: <a href="/terms">{t('terms.title')}</a> }} />
    </label>
  )
}
```

Models and plain modules call `mail.t(...)`: it follows `setLocale()`, which the holder sets before it tells subscribers.

**Boot text.** `index.html` ships English `Loading…` and a placeholder `<title>`; the config replaces the title. When the language is
ready, `main.tsx` writes `boot.loading` of `webmail-boot` into the placeholder. A failed start waits for the language and shows
`boot.failed`, in English when the catalog cannot load. No second table of the two languages is needed: the namespace ships in the
entry chunk.

**The barrel.** Import every webmail `*.i18n.ts` (`ui/webmail` and `src/webmail`) in `ui/webmail/catalogs.ts`;
`test/webmail/catalogs.test.ts` fails for one that is missing. A namespace outside the barrel renders English until
`useT` has loaded its catalog.

**Formatting.** `format.ts` takes the app language by default: `listDate`, `fullDate` and `relativeAge` read `localeTag()`,
`formatSize(bytes, locale?)` writes `Ko` in fr-CA. English follows the browser's own English (`en-GB` dates for an en-GB
browser). `dateFormatter(options, locale?)` is the locale-keyed cache for `Intl.DateTimeFormat`: call it where the text is
made, never at module load. `ui/webmail/theme.ts` takes the week from the app language when the user chose none.

**The service worker** cannot `import()` and cannot read `localStorage`.

| What | How |
| --- | --- |
| Language | The page writes the resolved language to IndexedDB `webmail-prefs` / `prefs` key `language` (`rememberLanguage`) at every change and start, and posts it to the worker. |
| Text | A namespace is written as any other. `workerText(ns)` reads the key at each notice and returns `ns.in(locale)`. `sw.js` is one file (no `splitting`), so esbuild inlines the fr-CA `import()` and both languages ship in it. |
| Offline | `sw.js` knows the fr-CA chunks of its build (`CHUNKS`) and stores them at install and on a language message when the language is French. Any file under `assets/` is served cache first. |

**A public page** (booking) reads the language the server chose from `window.__LANG__` or `data-lang` on `<html>` (the CSP
allows no inline script, and the shipped `<html lang="en">` does not tell). It sits below `?lang=` and the device's choice
and above the browser's languages. Without either, the browser decides.

**Build.** English is bundled with its namespace; each fr-CA catalog is a chunk, `assets/<name>.fr-CA-<hash>.js`. The
admin UI build splits the same way; its entry file is `assets/app-<hash>.js`.

## The admin UI runtime

The admin UI loads its catalogs the same way and shows no text before they are loaded.

| Piece | Where |
| --- | --- |
| The language holder (`AppLocale`, shared with the webmail) | `src/webmail/locale.ts` |
| `appLocale`, `useLocale()`, `useT(ns)`, `Trans` | `ui/admin-ui/i18n.tsx` |
| The barrel that imports every admin namespace | `ui/admin-ui/catalogs.ts` |
| Language of the signed-in person: `session.setLanguage()`, `session.languageChoice`, `session.state.language` | `src/admin-ui/session.ts` |
| Shared namespaces: `admin-core` (shell, sign-in, widgets), `admin-errors` (`describeError`), `admin-nav`, `admin-format` (times, sizes, validation) | `ui/admin-ui/core.i18n.ts`, `src/admin-ui/*.i18n.ts` |

**Where the language comes from.** `?lang=` (also `en-XA`), the signed-in setting, the language this device remembers
(`localStorage` `haraka.language`, the webmail's key), `navigator.languages`, then the default `GET /api/v1/me` reports as
`effectiveLanguage` (the domain's, else the server's), then English. `main.tsx` starts `appLocale.start()` beside the
config request and renders nothing before it resolves. `AdminSession` waits for the catalogs of a signed-in person's
language before it reports `ready`, so the first signed-in paint is in that language.

**Saving the choice.** `session.setLanguage('' | 'en' | 'fr-CA')` calls `PUT /api/v1/me/language`. A `409` (a sign-in with
no mailbox account, or no JMAP service) keeps the choice on the device instead; the device then owns it (`haraka.languageOnDevice`)
until an account setting replaces it, so a reload or a later sign-in keeps it. `session.languageChoice` is what a picker
shows as chosen: the account's setting, or the device's where the sign-in has no account.

**Add a namespace.** Name it `<name>.i18n.ts` in `ui/admin-ui` or `src/admin-ui`, add its `<name>.fr-CA.ts`, and add one
import line to `ui/admin-ui/catalogs.ts`; `test/admin-ui/catalogs.test.ts` fails for a namespace that is missing there.
Components call `useT(ns)`; plain modules call `ns.t(...)`, which follows the language on screen. A helper in
`src/admin-ui` that returns text (`describeError`, `formatTime`, `formatBytes`) reads the same language, so its callers
need no locale argument.

**Loading text.** `<Loading message={t('…')} />` takes a whole sentence.

## The server

`src/i18n-server.ts` provides `languageOfRef` (from the auth service) and the shape of `i18n.ini`:

```ts
const languageOf = ctx.services.get(languageOfRef)
await languageOf.forAccount(accountId)   // setting, domain default, server default, en
await languageOf.forPrincipal(principalId)
const page = languageOf.forRequest(request, { override: list.language, domainDefault })
new Response(html, { headers: { 'content-type': 'text/html', ...page.headers } }) // Content-Language and Vary
```

- `forRequest` takes `?lang=`, the owner's `override`, `Accept-Language`, `domainDefault`, `i18n.ini [main] language`, `en`.
  It reads no cookie. A cache of such pages keys each entry by `page.locale` and puts it in the ETag, never the raw header.
- The account setting is `WebmailSettings.language`, read and written through JMAP by the JMAP service
  (`accountLanguagesRef`). The domain default is `domainLanguage()`. `defaultForPerson()` is the domain default, else the
  server's: the JMAP session carries it as `defaultLanguage`.
- `GET /api/v1/me` reports `language` and `effectiveLanguage`; `PUT /api/v1/me/language` saves into the account, or answers
  `409` for a sign-in without one ([auth API](../reference/auth-api.md)).

## Server-rendered pages

A page written on the server (sign-in and consent, the unsubscribe page, list pages) resolves its language per request
and loads the catalog before it renders: `await loadCatalogs(locale, [ns.name])`. Three helpers of `haraka/i18n` serve it:

- `displayLocaleOf(request, resolved)` returns `en-XA` for `?lang=en-XA`, else `resolved`. `negotiate()` never returns the pseudo-locale.
- `markup(ns.in(locale).parts('key'), { slot: '<b>…</b>' })` writes a message as HTML: the text is escaped, each slot takes
  markup you made safe with `escapeHtml`.
- Send `Content-Language` and `Vary: Accept-Language`, and set `<html lang>` to the display locale.

Core pages (`packages/kernel/haraka`) cannot import the suite: they call `negotiate()` directly and take the server
default from `i18n.ini` themselves.

## The pseudo-locale

`mail.in('en-XA')` renders English with accents, about 30% more length and brackets, placeholders untouched:
`[Ðéĺéţé ñóŵ lo]`. Text that shows up without brackets, or clipped, bypasses the catalog or the layout.

## Add a language

1. Add the tag to `Locale` and `LOCALES`, and teach `matchLocale` which tags map to it (`packages/kernel/haraka/src/i18n/locale.ts`).
2. Add its byte unit names to `BYTE_UNITS` in `format.ts`.
3. Write `docs/l10n/<tag>/` (style guide, glossary, banned patterns, review status) and extend `tools/i18n/catalog.ts`: its
   typography rules are French rules.
4. Register `<name>.<tag>.ts` catalogs for every namespace; the completeness test then fails until each is whole.

## Layout and the sweeps

French text is about a third longer than English. Four sweeps load every screen at 360, 390, 412 and 1400 px in fr-CA and fail on a
sideways scroll or on a `button`, `[role=tab]`, `a.rail-app`, chip, table header or calendar gutter label whose text overflows its
box: `e2e/webmail/suite/a-sweep.suite.ts` (webmail), `e2e/webmail/suite/a-public-sweep.suite.ts` (booking page, OAuth pages,
unsubscribe page), `e2e/admin-ui/a-sweep.spec.ts` and `e2e/lists/sweep.spec.ts`. The `a-` names sort first, so the sweeps meet the
seeded data before other specs add their own; in `e2e/admin-ui` the `sweeps` project does, which the other specs wait for. The webmail and admin sweeps also load each screen with
`?lang=en-XA` and fail on any visible text, `aria-label`, `title` or `placeholder` that the catalog did not wrap. A new screen goes into
`WEBMAIL_SCREENS` (`suite/sweep.ts`) or `adminScreens()`. Text that is data goes into `DATA` (selectors) or `TOKENS` (exact texts) with the
sweep's other data; dates and times are exempt, since `Intl` has no data for the pseudo-locale.

Fix a screen that does not fit in CSS. A rule that would move an English element sits under `:root:lang(fr)`. A
string that cannot fit goes back to the translator as a shorter synonym; never cut text.

The shared helpers are in `e2e/support/`: `fit.ts` (`measureFit`, `sweepWidths`, `WIDTHS`) and `screen-text.ts` (`screenText`,
`visibleTexts`, `hasWord`, `expectNoEnglish`, `bareTexts`, `expectPseudo`, `expectFitsWidth`).

## The checks

**`tools/i18n/check.ts`** runs in `npm test` (`test/tools/i18n.test.ts`). Biome (a GritQL plugin, `tools/i18n/rules/`) reports
the spans of JSX text, text attributes (`title`, `aria-label`, `placeholder`, `alt`, `label`, `aria-description` and a few
component props), string literals and template literals; `extract.ts` keeps those that read as text for a person. Strings given to
`notify`, `setError`, `confirm`, `prompt` and `alert` count even as one lower-case word. The covered files are listed in
`check.ts`.

A hit passes in one of two ways in `tools/i18n/allowed.json`:

- `{ "file", "text", "why" }`: the trimmed source line, for text that is not for a person (brand, protocol token).
- `{ "file", "pending": "<package id>" }`: every hit of the file is allowed until that package of the plan converts it. The
  converting package deletes the entry. An entry that no longer allows anything fails the check.

The guard also reports what makes text depend on the host's locale, in the same covered files:

- `new Intl.DateTimeFormat(`, `NumberFormat(` or `Collator(` at module scope (`module-intl`): build the formatter where the text is
  made, with `dateFormatter()` or `collator()`.
- `toLocaleString`, `toLocaleDateString`, `toLocaleTimeString` and `localeCompare` without a locale argument, or with `undefined` or `[]`
  in its place (`locale-call`).
- the literals `'en-US'` and `'en-GB'` (`locale-literal`).

A hit that is not text for a person (an ISO timestamp, an id) goes into `allowed.json` with a `why`.

A pending entry may name only a package whose branch is not merged: `UNMERGED` in `test/tools/i18n.test.ts` lists them. Empty the
list when the last package lands; from then on no pending entry may remain.

`english-only.json` lists files (or globs) that stay English, with a reason. Run the guard alone with
`node tools/i18n/check.ts`.

**`test/i18n/catalog.test.ts`** loads every `*.i18n.ts` namespace and checks, for each: every `en` key exists in `fr-CA`
and nothing else; the same placeholder names; whole plural forms; fr-CA typography (U+00A0 before `:` and inside `« »`
and before `%`, `’` not `'`, `…` not `...`, no space before `;`, `!` or `?`); no banned wording
(`banned-patterns.json`) and no glossary term written the forbidden way; no unused key (the key must appear as a string
literal in product code).

## Review a translation

French is written by one agent session, reviewed by another, then by the community. A reviewer:

1. Reads the namespace's `en` and `fr-CA` files side by side, with the app open in both languages.
2. Checks every term against `docs/l10n/fr-CA/glossary.csv` and the rules in `docs/l10n/fr-CA/style-guide.md`. Glossary rows
   whose note starts with `draft:` are unverified: confirm or correct them.
3. Opens the screen with `en-XA` and with fr-CA at phone width, and looks for clipped text.
4. Fixes the catalog and the glossary together, and runs `npm run test:file -- test/i18n/catalog.test.ts`.
5. Records the result in `docs/l10n/fr-CA/review.json`: `{ "webmail-mail": "community" }`. A namespace not listed is
   `agent`. The file stays out of the bundles; a docs page reads it to report what the community has reviewed.

## Documentation twins

The French version of `docs/<path>.md` is `docs/fr-CA/<path>.md`, the twin. The pages that have twins, their tier, and the
pages that stay English are listed in `docs/l10n/scope.json`. A page of `docs/` that is in neither list fails the check.

| Key | Meaning |
| --- | --- |
| `tiers` | `{ "1": { "required": false } }`. A missing twin of a page in a tier that is not `required` is not an error. A twin whose English page is gone is always one. |
| `pages` | English pages that have a twin, relative to `docs/`, with their tier. |
| `english` | Globs of pages that stay English (generated, reference, contributor, benchmarks), each with a reason. |
| `codeComments` | `english`: code blocks are identical. `translated`: whole-line comments and trailing ` # ` or ` // ` comments may differ. |
| `englishOnlyNote` | The words after a link to an English page: `en anglais`. |
| `labels` | `drift`: `warn` or `error`, what an English page does with a quoted label that matches no catalog message. `external`: labels that are not Haraka's (an iOS path, a prose arrow), each with a reason. |

**Front matter of a twin.** The keys of the English page, plus:

```yaml
---
sourceHash: "1a2b3c4d5e6f"
sections:
  "install": "0a1b2c3d4e5f"
status: machine
translatedBy: <session>
reviewedBy: <another session>
---
```

`sourceHash` is the hash of the English text when the twin was last checked against it; `sections` holds one hash per `#`
and `##` section, keyed by heading anchor. Line wrapping and indentation do not change a hash. `status` is `machine`
(translated, not reviewed), `reviewed` (a second session) or `community`. `reviewed` and `community` need a `reviewedBy`
that differs from `translatedBy`. `npm run docs:l10n -- --stamp <page>` writes `sourceHash` and `sections`; write the other
keys by hand.

**The checks** (`npm run docs:l10n`, part of `npm test`) run for each twin:

- *Freshness*: the English hash differs from `sourceHash`. The failure names the changed sections. While a twin is stale the
  comparisons below are skipped, because English may have moved under them.
- *Structure*: the same headings and anchors, the same fenced code (language and text), the same tables (columns and
  rows), the same inline code, the same links.
- *Anchors*: a French heading ends with `{#anchor}` of its English heading unless the two slugs are equal, so links with
  `#fragments` work in both languages: `## Sauvegardes {#backups}`.
- *Links*: a relative link goes to the twin of the page when one exists. Otherwise it points at the English page, as
  `../../guide/files.md` from `docs/fr-CA/guide/`, and is followed by `(en anglais)`. A `#fragment` must be a heading of its
  target.
- *Wording*: the typography rules of the style guide, `banned-patterns.json` and the glossary, as the catalog test applies
  them. Code, link targets, URLs and addresses are left out.
- *UI labels*: see below.

**UI labels.** A quoted label is a step of a `Settings → X → Y` path, or a bold or italic span. It is Haraka's own when an
English catalog message equals it (ignoring a trailing `…` or `:`). A path is split at its arrows; the first and last steps
are the longest run of words next to the arrow that is a catalog message. The twin must contain the fr-CA message of each
such label: the whole path in order, or a bold or italic span. Labels the English page quotes that match nothing are not
checked; a path with some steps that match and others that do not is drift, reported by `labels.drift`. List third-party
labels in `labels.external`. `npm run docs:l10n -- --labels [<page>]` shows how each quoted label of a page reads.

**Translate a page.**

1. Copy `docs/<path>.md` to `docs/fr-CA/<path>.md`. Translate the text; keep code, inline code, link targets and
   structure. Follow `docs/l10n/fr-CA/style-guide.md` and the glossary.
2. Add `{#anchor}` to every heading whose French slug differs. Quote UI labels exactly as the fr-CA catalogs write them.
3. Write `status: machine` and `translatedBy`. Run `npm run docs:l10n -- --stamp <path>.md`, then `npm run docs:l10n`.

**Review a page.** A second session reads the twin against the English page, fixes the French, sets `status: reviewed`
and its own `reviewedBy`, and runs the check. A community reviewer sets `community`.

**Update a stale page.** Read the failure: it names the changed sections. Update those sections of the twin, then
`--stamp` it. `npm run docs:l10n -- --status` lists every in-scope page with its state (`missing`, `stale`, `ok`, `error`),
status and word counts.

## Clean-room rule

Never read or copy translation files (`.po`, `.json`, `.xlf`, catalogs) of GPL, AGPL or LGPL mail software: Roundcube,
Dovecot, Pigeonhole, Cyrus, Radicale, Stalwart, WildDuck. Terms come from the Inlet-AP glossary, the OQLF vocabulary, the
RFCs and Quebec usage. Glossary rows name their source.
