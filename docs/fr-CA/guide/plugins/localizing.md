---
sourceHash: "b9a77ecf7019"
sections:
  "localizing-a-plugin": "105c52a26fba"
  "when-to-localize": "94abeba88acc"
  "write-the-catalog": "3bf88385fcbe"
  "use-it": "79b8ebd2c737"
  "pick-the-language-of-the-text": "cd3f924bbe4a"
  "what-the-checks-enforce": "cbb9a73e0d82"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd4
---

# Localiser un module d’extension {#localizing-a-plugin}

Un module d’extension qui rédige du texte pour une personne peut l’écrire en anglais et en français canadien. L’API est
exportée par `haraka`. Cette page présente les étapes pour un module d’extension. L’API complète, les règles de typage et les
vérifications se trouvent dans [Localisation](../../../dev/localization.md) (en anglais).

## Quand localiser {#when-to-localize}

Localisez ce qu’une personne lit : le corps du message et l’objet d’un courriel que le module d’extension rédige, une page qu’il
sert, un avis qu’il renvoie. Ne localisez pas :

- Le libellé des réponses SMTP et IMAP (`reject(550, '5.7.1', 'text')`), les lignes de journal, les entrées de [`ctx.results`](../../../reference/generated/objects.md#pluginresults) (en anglais)
  et les erreurs levées.
- Les clés de configuration, les commentaires de configuration et les noms de fichiers.
- Le texte de la messagerie Web ou de l’interface d’administration. Ces applications n’affichent que leurs propres
  catalogues, et un module d’extension ne peut pas leur ajouter de texte.

Le service worker de la messagerie Web a sa propre petite table (`webmail-sw`), avec les deux langues dans `sw.js`. Un module
d’extension ne peut pas y ajouter de clés. Le serveur rédige une notification poussée avant de l’envoyer.

## Écrire le catalogue {#write-the-catalog}

Nommez l’espace de noms `plugin.<plugin-name>`, avec des mots en minuscules reliés par `-`. Placez l’anglais dans
`<name>.i18n.ts` et le français dans `<name>.fr-CA.ts`, juste à côté. Le test du catalogue trouve les espaces de noms grâce au suffixe `.i18n.ts`.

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

- Une clé absente du fichier français, une clé en trop ou un message simple là où l’anglais a un message au pluriel
  provoque une erreur de type.
- `{name}` est un espace réservé. `t` exige une valeur pour chacun. Les autres accolades sont du texte.
- Un pluriel s’écrit `{ one, other }`. La valeur `count` choisit la forme. En français, `one` couvre 0 et 1.
- Rédigez le français comme le [guide de style](../../../l10n/fr-CA/style-guide.md) (en anglais) le demande : une espace
  insécable avant `:` et à l’intérieur de `« »`, aucune espace avant `;`, `?` et `!`, et `’` pour l’apostrophe. Prenez les termes dans le
  [glossaire](../../../l10n/fr-CA/glossary.csv).
- Ne copiez jamais de traductions de logiciels de courriel sous licence GPL, AGPL ou LGPL.

## L’utiliser {#use-it}

Choisissez la langue, chargez son catalogue, puis rédigez le texte avec `in(locale)`.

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

- `loadCatalogs` renvoie les noms qui n’ont pas pu être chargés. Ils s’affichent en anglais. Un module d’extension sans
  catalogue français écrit en anglais en mode français.
- Pour placer un élément dans une phrase, laissez son espace réservé vide et utilisez `say.parts('footer.help')`. Pour du
  HTML, passez les parties à `markup(parts, { guide: '<a href="…">guide</a>' })`, chaque valeur étant d’abord échappée avec
  `escapeHtml`. Les messages ne contiennent jamais de HTML.
- Formatez les dates, les nombres, les tailles et les listes avec les fonctions utilitaires de `haraka` (`formatDate`,
  `formatBytes`, `formatList`, …) et passez le résultat comme valeur.

## Choisir la langue du texte {#pick-the-language-of-the-text}

- **Une page ou une route** : `negotiate({ explicit, accept, serverDefault })` comme ci-dessus. Lisez `serverDefault` dans
  `i18n.ini [main] language` (`i18nConfigShape`, exporté par `haraka-suite/config`). Envoyez `Content-Language` et
  `Vary: Accept-Language`.
- **Un courriel pour une personne** : `languageForPerson({ account, domainDefault, serverDefault })` donne la langue de son
  paramètre, sinon la langue par défaut de son domaine, sinon celle du serveur, sinon l’anglais. La suite Haraka calcule
  cela pour ses propres courriels avec le service `languageOf` (`languageOfRef`, dans `src/i18n-server.ts` de
  `haraka-suite`). Aucun point d’entrée de paquet n’exporte encore ce service : un module d’extension extérieur à ce dépôt
  ne peut donc pas demander le paramètre d’une personne. `domainLanguage(directory, domain)` de `haraka-suite/auth` lit la
  langue par défaut d’un domaine.

L’ordre de chaque source est décrit dans [Choisir une langue](../languages.md) et dans la
[page des paramètres régionaux](../../../reference/generated/locales.md) (en anglais).

## Ce que les vérifications imposent {#what-the-checks-enforce}

Sous `node --test`, et quand `HARAKA_I18N_STRICT=1`, une clé manquante, une valeur d’espace réservé manquante ou un
catalogue français non chargé lève une erreur. Ailleurs, le texte anglais s’affiche. Exécutez vos propres tests avec le
français chargé :

```ts
await loadCatalogs("fr-CA", [text.name]);
assert.equal(
  text.in("fr-CA").t("subject", { domain: "a.test" }),
  "Rapport SPF pour a.test",
);
```

Un module d’extension du dossier `plugins/<name>/` de ce dépôt doit aussi respecter :

- `test/i18n/catalog.test.ts` trouve ses fichiers `*.i18n.ts`. Il vérifie que chaque clé existe en `fr-CA` et qu’il n’y en
  a pas d’autre, que les noms d’espaces réservés sont les mêmes, que les pluriels sont complets, que la typographie
  française, le vocabulaire proscrit et les termes du glossaire sont respectés, et que chaque clé apparaît comme chaîne
  littérale dans le code du produit. Une clé construite à
  l’exécution exige `defineNamespace(name, catalog, { dynamicPrefixes: ['status.'] })`.
- Chaque espace de noms peut figurer dans `docs/l10n/fr-CA/review.json` avec son statut de révision, `agent` ou
  `community`.
- `tools/i18n/check.ts` ne repère les chaînes littérales visibles qui contournent `t()` que dans les fichiers de ses
  `COVERED_GLOBS` et `COVERED_FILES`. Ajoutez-y les fichiers de votre module d’extension.
- La [page des paramètres régionaux](../../../reference/generated/locales.md) (en anglais), générée, liste l’espace de
  noms.
