/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
export {
  type Loader,
  loadCatalogs,
  loadedCatalog,
  type Namespace,
  type NamespaceInfo,
  type NamespaceOptions,
  namespaces,
  currentLocale,
  defineNamespace,
  isStrict,
  registerCatalog,
  setLocale,
  setStrict,
  type Translator,
} from './catalog.ts'
export * from './format.ts'
export * from './locale.ts'
export {
  type Catalog,
  escapeHtml,
  fillSlots,
  type Message,
  markup,
  type Part,
  type PlaceholdersOf,
  type PluralMessage,
  placeholders,
  pluralForm,
  type Translation,
  type Value,
  type Values,
  type ValuesOf,
} from './message.ts'
export { pseudoize } from './pseudo.ts'
