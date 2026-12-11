import type { SearchDateKey, SearchKey, SearchReturnOption } from '../ast.ts'
import type { Ctx } from './context.ts'
import { Fail, latin1, type Reader, text } from './reader.ts'
import { charset, date, keyword } from './values.ts'

/** Search strings in the CHARSET the client named; an unknown charset keeps the octets (the session answers BADCHARSET). */
export function decodeSearchString(bytes: Uint8Array, cs: string | null): string {
  if (cs === null || cs === 'UTF-8' || cs === 'US-ASCII') return text(bytes)
  try {
    return new TextDecoder(cs).decode(bytes)
  } catch {
    return latin1(bytes)
  }
}

const FLAG_KEYS = new Set([
  'ANSWERED',
  'DELETED',
  'DRAFT',
  'FLAGGED',
  'SEEN',
  'UNANSWERED',
  'UNDELETED',
  'UNDRAFT',
  'UNFLAGGED',
  'UNSEEN',
  'NEW',
  'OLD',
  'RECENT',
  'ALL',
  'SAVEDATESUPPORTED',
])
const STRING_KEYS = new Set(['BCC', 'BODY', 'CC', 'FROM', 'SUBJECT', 'TEXT', 'TO'])
const DATE_KEYS = new Set([
  'BEFORE',
  'ON',
  'SINCE',
  'SENTBEFORE',
  'SENTON',
  'SENTSINCE',
  'SAVEDBEFORE',
  'SAVEDON',
  'SAVEDSINCE',
])
const OBJECTID = /^[A-Za-z0-9_-]{1,255}$/

/** Search keys of the base grammar (RFC 9051 + rev1); extension keys need their module. */
export const BASE_SEARCH_KEYS: readonly SearchKey['key'][] = [
  'ALL',
  'ANSWERED',
  'BCC',
  'BEFORE',
  'BODY',
  'CC',
  'DELETED',
  'DRAFT',
  'FLAGGED',
  'FROM',
  'HEADER',
  'KEYWORD',
  'LARGER',
  'NEW',
  'NOT',
  'OLD',
  'ON',
  'OR',
  'RECENT',
  'SEEN',
  'SENTBEFORE',
  'SENTON',
  'SENTSINCE',
  'SINCE',
  'SMALLER',
  'SUBJECT',
  'TEXT',
  'TO',
  'UID',
  'UNANSWERED',
  'UNDELETED',
  'UNDRAFT',
  'UNFLAGGED',
  'UNKEYWORD',
  'UNSEEN',
]

class SearchParser {
  readonly #r: Reader
  readonly #ctx: Ctx
  readonly #charset: string | null
  #count = 0

  constructor(r: Reader, ctx: Ctx, cs: string | null) {
    this.#r = r
    this.#ctx = ctx
    this.#charset = cs
  }

  /** search-key *(SP search-key), as one key (AND of several). */
  program(): SearchKey {
    const keys = [this.key()]
    while (this.#r.maybeSp()) keys.push(this.key())
    return keys.length === 1 ? (keys[0] as SearchKey) : { key: 'AND', of: keys }
  }

  #string(): string {
    return decodeSearchString(this.#r.astringBytes(), this.#charset)
  }

  key(): SearchKey {
    const r = this.#r
    if (++this.#count > r.limits.maxSearchKeys) throw new Fail('Too many search keys')
    const c = r.peek()
    if (c === 0x28) {
      const keys = r.list(() => this.key())
      return keys.length === 1 ? (keys[0] as SearchKey) : { key: 'AND', of: keys }
    }
    if ((c >= 0x30 && c <= 0x39) || c === 0x2a || c === 0x24) {
      const set = r.sequenceSet()
      if (this.#ctx.state.uidOnly)
        throw new Fail('Message sequence numbers are not allowed after UIDONLY', { code: 'UIDREQUIRED' })
      return { key: 'SEQ', set }
    }
    const name = r.word()
    if (!this.#ctx.searchKeys.has(name)) throw new Fail(`Unknown search key ${name}`)
    if (FLAG_KEYS.has(name)) return { key: name } as SearchKey
    r.sp()
    if (STRING_KEYS.has(name)) return { key: name, value: this.#string() } as SearchKey
    if (DATE_KEYS.has(name)) return { key: name as SearchDateKey, date: date(r) }
    switch (name) {
      case 'NOT': {
        r.enter()
        const of = this.key()
        r.leave()
        return { key: 'NOT', of }
      }
      case 'OR': {
        r.enter()
        const a = this.key()
        r.sp()
        const b = this.key()
        r.leave()
        return { key: 'OR', of: [a, b] }
      }
      case 'HEADER': {
        const header = r.astring()
        r.sp()
        return { key: 'HEADER', name: header, value: this.#string() }
      }
      case 'KEYWORD':
      case 'UNKEYWORD':
        return { key: name, flag: keyword(r) }
      case 'LARGER':
      case 'SMALLER':
        return { key: name, size: r.number64() }
      case 'OLDER':
      case 'YOUNGER':
        return { key: name, seconds: r.number(true) }
      case 'UID':
        return { key: 'UID', set: r.sequenceSet() }
      case 'MODSEQ':
        return this.#modseq()
      case 'EMAILID':
      case 'THREADID': {
        const id = r.atom()
        if (!OBJECTID.test(id)) throw new Fail('Invalid object id')
        return { key: name, id }
      }
      default:
        // FILTER, the last key a module can register
        return { key: 'FILTER', name: r.astring() }
    }
  }

  /** "MODSEQ" [SP entry-name SP entry-type-req] SP mod-sequence-valzer (RFC 7162 §3.1.5). */
  #modseq(): SearchKey {
    const r = this.#r
    if (r.peek() !== 0x22) return { key: 'MODSEQ', modseq: r.modseq(true) }
    const name = latin1(r.stringBytes())
    if (!name.toLowerCase().startsWith('/flags/')) throw new Fail('Invalid MODSEQ entry name')
    r.sp()
    const type = r.word().toLowerCase()
    if (type !== 'priv' && type !== 'shared' && type !== 'all') throw new Fail('Invalid MODSEQ entry type')
    r.sp()
    return { key: 'MODSEQ', modseq: r.modseq(true), entry: { name, type } }
  }
}

/** search-program = ["CHARSET" SP charset SP] search-key *(SP search-key) */
export function searchProgram(r: Reader, ctx: Ctx): { charset: string | null; keys: SearchKey } {
  let cs: string | null = null
  const p = r.pos
  if (/^CHARSET$/i.test(r.peek() === 0x28 ? '' : safeWord(r))) {
    r.sp()
    cs = charset(r)
    r.sp()
  } else {
    r.pos = p
  }
  return { charset: cs, keys: new SearchParser(r, ctx, cs).program() }
}

/** search-criteria = charset 1*(SP search-key) (RFC 5256: SORT and THREAD name the charset without a keyword). */
export function searchCriteria(r: Reader, ctx: Ctx): { charset: string; keys: SearchKey } {
  const cs = charset(r)
  r.sp()
  return { charset: cs, keys: new SearchParser(r, ctx, cs).program() }
}

function safeWord(r: Reader): string {
  try {
    return r.word()
  } catch {
    return ''
  }
}

/** search-return-opts = SP "RETURN" SP "(" [search-return-opt *(SP search-return-opt)] ")" (RFC 4731, 5267, 9394) */
export function searchReturn(r: Reader, ctx: Ctx): SearchReturnOption[] | null {
  const p = r.pos
  if (!r.maybeSp() || r.peek() === 0x28 || safeWord(r) !== 'RETURN') {
    r.pos = p
    return null
  }
  r.sp()
  return r.list(() => returnOption(r, ctx), true)
}

const RETURN_CAPABILITY: Record<string, string> = {
  MIN: 'ESEARCH',
  MAX: 'ESEARCH',
  ALL: 'ESEARCH',
  COUNT: 'ESEARCH',
  SAVE: 'SEARCHRES',
  CONTEXT: 'CONTEXT=SEARCH',
  UPDATE: 'CONTEXT=SEARCH',
  PARTIAL: 'PARTIAL',
}

function returnOption(r: Reader, ctx: Ctx): SearchReturnOption {
  const option = r.word()
  const cap = RETURN_CAPABILITY[option]
  if (!cap || !ctx.capabilities.has(cap)) throw new Fail(`Unknown search return option ${option}`)
  if (option !== 'PARTIAL') return { option } as SearchReturnOption
  r.sp()
  return { option: 'PARTIAL', range: partialRange(r) }
}

/** partial-range = nz-number ":" nz-number / "-" nz-number ":" "-" nz-number (RFC 9394), as sent. */
export function partialRange(r: Reader): [number, number] {
  const last = r.maybe('-')
  const a = r.number(true)
  r.char(':')
  if (last) r.char('-')
  const b = r.number(true)
  return last ? [-a, -b] : [a, b]
}
