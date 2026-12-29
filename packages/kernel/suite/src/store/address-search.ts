import { canonicalDomain, displayDomain } from 'haraka/idna'
import type { SearchQuery, TextField } from './model.ts'

const ADDRESS_FIELDS: ReadonlySet<TextField> = new Set(['from', 'to', 'cc', 'bcc'])

/**
 * The spellings under which `value` may be stored in an address header: the domain at the end as typed, as the A-label
 * and as the lower-case U-label, each in NFC and NFD, the given spelling first. Values that do not end in a whole
 * domain name (a fragment of one label) stay as typed.
 */
export function addressSpellings(value: string): string[] {
  const at = value.lastIndexOf('@')
  const head = value.slice(0, at + 1)
  const domain = value.slice(at + 1)
  const canonical = canonicalDomain(domain)
  const domains = canonical === null ? [domain] : [domain, canonical, displayDomain(canonical)]
  const forms = domains.flatMap((d) => [d, d.normalize('NFC'), d.normalize('NFD')])
  return [...new Set(forms.map((d) => `${head.normalize('NFC')}${d}`).concat(value))]
}

/** A text leaf of the store query; one for an address field matches whichever spelling of a domain the header has. */
export function textQuery(field: TextField, value: string): SearchQuery {
  const spellings = ADDRESS_FIELDS.has(field) ? addressSpellings(value) : [value]
  const leaves = spellings.map((v): SearchQuery => ({ key: 'text', field, value: v }))
  return leaves.length === 1 ? (leaves[0] as SearchQuery) : { op: 'or', of: leaves }
}
