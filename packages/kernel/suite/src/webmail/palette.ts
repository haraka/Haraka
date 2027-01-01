import { foldForSearch } from './folders.ts'

export interface Searchable {
  readonly id: string
  readonly title: string
  /** Extra words that find the command but are not shown. */
  readonly keywords?: string
}

/** Shorter words match only as themselves: two or three letters are in order in almost any title. */
const MIN_FUZZY = 4

const WORD = /[\p{L}\p{N}]+/gu

/** The offset of the first word of `title` that starts with `word`, or -1. */
function wordStart(title: string, word: string): number {
  for (const m of title.matchAll(WORD)) if (m[0].startsWith(word)) return m.index
  return -1
}

/**
 * How well one word of the query matches: lower is better, null is no match. The hundreds are the kind of match (the
 * start of the title, of a word of it, inside it, a keyword, letters in order); the rest is how early it is.
 */
function tier(word: string, title: string, keywords: string): number | null {
  const start = wordStart(title, word)
  if (title.startsWith(word)) return 0
  if (start >= 0) return 100 + Math.min(start, 99)
  const inside = title.indexOf(word)
  if (inside >= 0) return 200 + Math.min(inside, 99)
  if (wordStart(keywords, word) >= 0 || keywords.includes(word)) return 300
  return word.length >= MIN_FUZZY && isSubsequence(word, title) ? 400 : null
}

function isSubsequence(word: string, text: string): boolean {
  let at = 0
  for (const ch of text) if (ch === word[at] && ++at === word.length) return true
  return false
}

/**
 * The items a query matches, best first. Every word of the query must match: as the start of the title, the start of a
 * word of it, anywhere in it, in the keywords, or as its letters in order. Equal matches keep their order.
 */
export function rank<T extends Searchable>(items: readonly T[], query: string): T[] {
  const words = [...foldForSearch(query).matchAll(WORD)].map((m) => m[0])
  if (words.length === 0) return query.trim() === '' ? [...items] : []
  const scored: { item: T; score: number }[] = []
  for (const item of items) {
    const title = foldForSearch(item.title)
    const keywords = foldForSearch(item.keywords ?? '')
    let score = 0
    for (const word of words) {
      const t = tier(word, title, keywords)
      if (t === null) {
        score = -1
        break
      }
      score += t
    }
    if (score >= 0) scored.push({ item, score })
  }
  return scored.sort((a, b) => a.score - b.score).map((s) => s.item)
}

export const RECENT_MAX = 5

/** `ids` with `id` in front, listed once, cut to the newest {@link RECENT_MAX}. */
export const remember = (ids: readonly string[], id: string): string[] =>
  [id, ...ids.filter((i) => i !== id)].slice(0, RECENT_MAX)

/** The stored list of recent command ids; a damaged value is an empty list. */
export function parseRecent(raw: string | null): string[] {
  try {
    const list: unknown = JSON.parse(raw ?? '')
    return Array.isArray(list) && list.every((i) => typeof i === 'string') ? list.slice(0, RECENT_MAX) : []
  } catch {
    return []
  }
}

/** The items whose ids are in `ids`, in the order of `ids`; an id nothing has any more is skipped. */
export function recentOf<T extends Searchable>(items: readonly T[], ids: readonly string[]): T[] {
  const byId = new Map(items.map((i) => [i.id, i]))
  return ids.flatMap((id) => byId.get(id) ?? [])
}
