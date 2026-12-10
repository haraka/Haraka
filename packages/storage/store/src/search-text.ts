import type { IndexedText } from '@haraka/message-index'
import type { TextTerm } from './search.ts'

/** The columns a text index keeps per message, built by `searchDocument`. */
export const SEARCH_COLUMNS = ['subject', 'from', 'to', 'cc', 'bcc', 'headers', 'body'] as const
export type SearchColumn = (typeof SEARCH_COLUMNS)[number]
export type SearchDocument = Readonly<Record<SearchColumn, string>>

/** Joins header values in the `headers` column; a value containing it is never treated as exact. */
export const FIELD_SEPARATOR = '\uffff'

/**
 * The case folding of the verify step (`matchesQuery`). An index that stores `searchDocument` and matches the folded
 * value as a plain substring returns exactly what verify would accept.
 */
export const foldText = (s: string): string => s.toLowerCase()

export function searchDocument(text: IndexedText): SearchDocument {
  return {
    subject: foldText(text.subject),
    from: foldText(text.from),
    to: foldText(text.to),
    cc: foldText(text.cc),
    bcc: foldText(text.bcc),
    headers: text.headers.map((h) => foldText(h.value)).join(FIELD_SEPARATOR),
    body: foldText(text.body),
  }
}

/** The columns a term may match in; a message matches when any of them contains the folded value. */
export function termColumns(term: TextTerm): readonly SearchColumn[] {
  if (term.field === 'text') return ['headers', 'body']
  if (term.field === 'header') return ['headers']
  return [term.field]
}

/** A term whose column match is exactly the verify result: not `header` (the name is not indexed), no separator. */
export const exactTerm = (term: TextTerm): boolean => term.field !== 'header' && !term.value.includes(FIELD_SEPARATOR)

/** The reference matcher over a document; the memory index uses it, drivers must agree with it. */
export function documentMatches(doc: SearchDocument, term: TextTerm): boolean {
  const value = foldText(term.value)
  return termColumns(term).some((c) => doc[c].includes(value))
}
