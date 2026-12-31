# Localizing a plugin

A plugin that writes text for a person can write it in English and Canadian French. The API is exported by `haraka`. This page
shows the steps for a plugin. The full API, the typing rules and the checks are in [Localization](../../dev/localization.md).

## When to localize

Localize text that a person reads: the body and subject of a mail the plugin writes, a page it serves, a notice it
returns. Do not localize:

- SMTP and IMAP reply text (`reject(550, '5.7.1', 'text')`), log lines, [`ctx.results`](../../reference/generated/objects.md#pluginresults) entries and thrown errors.
- Config keys, config comments and file names.
- Text for the webmail or admin UI. Those apps show only their own catalogs, and a plugin cannot add text to them.

The webmail's service worker has its own small table (`webmail-sw`) with both languages inside `sw.js`. A plugin cannot add
keys to it. A push notice is written by the server before it is sent.

## Write the catalog

Name the namespace `plugin.<plugin-name>`, in lowercase words joined by `-`. Put the English in `<name>.i18n.ts` and the
French in `<name>.fr-CA.ts` beside it. The catalog test finds namespaces by the `.i18n.ts` suffix.

```ts
// spf_report.i18n.ts
import { defineNamespace, registerCatalog } from "haraka";

export const text = defineNamespace("plugin.spf-report", {
  subject: "SPF report for {domain}",
  "summary.failures": {
    one: "{count} message failed SPF",
    other: "{count} messages failed SPF",
  },
  "footer.help": "Questions? See the {guide}.",
} as const);

registerCatalog(
  "plugin.spf-report",
  "fr-CA",
  () => import("./spf_report.fr-CA.ts"),
);
```

```ts
// spf_report.fr-CA.ts
import type { Translation } from "haraka";
import type { text } from "./spf_report.i18n.ts";

const fr: Translation<typeof text.en> = {
  subject: "Rapport SPF pour {domain}",
  "summary.failures": {
    one: "{count} message a échoué à la vérification SPF",
    other: "{count} messages ont échoué à la vérification SPF",
  },
  "footer.help": "Des questions? Consultez le {guide}.",
};
export default fr;
```

- A key missing from the French file, an extra key, or a plain message where English has a plural one is a type error.
- `{name}` is a placeholder. `t` requires one value for each. Other braces are text.
- A plural is `{ one, other }`. The `count` value picks the form. In French, `one` covers 0 and 1.
- Write French as the [style guide](../../l10n/fr-CA/style-guide.md) says: a no-break space before `:` and inside `« »`,
  no space before `;`, `?` and `!`, and `’` for the apostrophe. Take terms from the [glossary](../../l10n/fr-CA/glossary.csv).
- Never copy translations from GPL, AGPL or LGPL mail software.

## Use it

Pick the language, load its catalog, then write the text with `in(locale)`.

```ts
import { loadCatalogs, negotiate } from "haraka";
import { text } from "./spf_report.i18n.ts";

const locale = negotiate({
  explicit: url.searchParams.get("lang"),
  accept: request.headers.get("accept-language"),
  serverDefault,
});
await loadCatalogs(locale, [text.name]);
const say = text.in(locale);
say.t("subject", { domain: "example.com" }); // Rapport SPF pour example.com
say.t("summary.failures", { count: 2 }); // 2 messages ont échoué à la vérification SPF
```

- `loadCatalogs` resolves with the names that failed to load. They render in English. A plugin with no French catalog
  writes English in French mode.
- To put an element in a sentence, leave its placeholder empty and use `say.parts('footer.help')`. For HTML, pass the
  parts to `markup(parts, { guide: '<a href="…">guide</a>' })` with each value made safe by `escapeHtml`. Messages never
  hold HTML.
- Format dates, numbers, sizes and lists with the helpers of `haraka` (`formatDate`, `formatBytes`, `formatList`, …)
  and pass the result in as a value.

## Pick the language of the text

- **A page or route**: `negotiate({ explicit, accept, serverDefault })` as above. Read `serverDefault` from
  `i18n.ini [main] language` (`i18nConfigShape`, exported by `haraka-suite/config`). Send `Content-Language` and
  `Vary: Accept-Language`.
- **A mail for a person**: `languageForPerson({ account, domainDefault, serverDefault })` gives the language of their
  setting, their domain's default, the server default, English. The suite computes this for its own mail with the
  `languageOf` service (`languageOfRef` in `haraka-suite`'s `src/i18n-server.ts`). A package entry point does not export
  that service yet, so a plugin outside this repo cannot ask for a person's setting. `domainLanguage(directory, domain)`
  from `haraka-suite/auth` reads a domain's default.

The order for each source is in [Choosing a language](../languages.md) and the [locales page](../../reference/generated/locales.md).

## What the checks enforce

Under `node --test`, and when `HARAKA_I18N_STRICT=1`, a missing key, a missing placeholder value or a French catalog that
is not loaded throws. Elsewhere the English text shows. Run your own tests with French loaded:

```ts
await loadCatalogs("fr-CA", [text.name]);
assert.equal(
  text.in("fr-CA").t("subject", { domain: "a.test" }),
  "Rapport SPF pour a.test",
);
```

A plugin in this repo's `plugins/<name>/` also meets:

- `test/i18n/catalog.test.ts` finds its `*.i18n.ts` files. It checks that every key exists in `fr-CA` and nothing extra,
  the same placeholder names, whole plurals, French typography, banned wording and glossary terms, and that every key
  appears as a string literal in product code. A key built at run time needs
  `defineNamespace(name, catalog, { dynamicPrefixes: ['status.'] })`.
- Each namespace can be listed in `docs/l10n/fr-CA/review.json` with its review status, `agent` or `community`.
- `tools/i18n/check.ts` finds user-visible literals that skip `t()` only in the files listed in its `COVERED_GLOBS` and
  `COVERED_FILES`. Add your plugin's files there.
- The namespace appears in the generated [locales page](../../reference/generated/locales.md).
