import type { Command, CommandFrame, GrammarModule, ParseError, Parser, ParserState, StatusItem } from '../ast.ts'
import { baseCommands, extensionCommands } from './commands.ts'
import type { CommandSpec, Ctx } from './context.ts'
import { BASE_FETCH_ITEMS } from './fetch.ts'
import { defaultParserLimits, Fail, type ParserLimits, Reader } from './reader.ts'
import { BASE_SEARCH_KEYS } from './search.ts'

export { decodeMutf7, encodeMutf7 } from './mutf7.ts'
export { defaultParserLimits, type ParserLimits } from './reader.ts'

/** RFC 9051 folds these into the base; they are always on. */
export const REV2_BASE = [
  'IMAP4rev1',
  'IMAP4rev2',
  'NAMESPACE',
  'UNSELECT',
  'UIDPLUS',
  'ESEARCH',
  'SEARCHRES',
  'ENABLE',
  'IDLE',
  'SASL-IR',
  'LIST-EXTENDED',
  'LIST-STATUS',
  'MOVE',
  'LITERAL-',
  'BINARY',
  'SPECIAL-USE',
  'STATUS=SIZE',
] as const

const BASE_STATUS: readonly StatusItem[] = ['MESSAGES', 'UIDNEXT', 'UIDVALIDITY', 'UNSEEN', 'DELETED', 'SIZE', 'RECENT']

/** Grammar per extension (08 §4.2); a module's vocabulary is accepted only when its capability is active. */
export const grammarModules: readonly GrammarModule[] = [
  { capability: 'IMAP4rev2', fetchItems: BASE_FETCH_ITEMS, searchKeys: BASE_SEARCH_KEYS, statusItems: BASE_STATUS },
  { capability: 'ID', commands: ['ID'] },
  { capability: 'LITERAL+' },
  { capability: 'CHILDREN' },
  { capability: 'CREATE-SPECIAL-USE' },
  { capability: 'UTF8=ACCEPT' },
  { capability: 'APPENDLIMIT', statusItems: ['APPENDLIMIT'] },
  { capability: 'CONDSTORE', fetchItems: ['MODSEQ'], searchKeys: ['MODSEQ'], statusItems: ['HIGHESTMODSEQ'] },
  { capability: 'QRESYNC' },
  { capability: 'COMPRESS=DEFLATE', commands: ['COMPRESS'] },
  { capability: 'QUOTA', commands: ['GETQUOTA', 'GETQUOTAROOT'], statusItems: ['DELETED-STORAGE'] },
  { capability: 'QUOTASET', commands: ['SETQUOTA'] },
  { capability: 'SORT', commands: ['SORT'] },
  { capability: 'SORT=DISPLAY' },
  { capability: 'ESORT' },
  { capability: 'THREAD=ORDEREDSUBJECT', commands: ['THREAD'] },
  { capability: 'THREAD=REFERENCES', commands: ['THREAD'] },
  { capability: 'CONTEXT=SEARCH', commands: ['CANCELUPDATE'] },
  { capability: 'CONTEXT=SORT' },
  { capability: 'PARTIAL' },
  { capability: 'PREVIEW', fetchItems: ['PREVIEW'] },
  { capability: 'ACL', commands: ['GETACL', 'SETACL', 'DELETEACL', 'LISTRIGHTS', 'MYRIGHTS'] },
  { capability: 'LIST-MYRIGHTS' },
  { capability: 'METADATA', commands: ['GETMETADATA', 'SETMETADATA'] },
  { capability: 'METADATA-SERVER', commands: ['GETMETADATA', 'SETMETADATA'] },
  { capability: 'LIST-METADATA' },
  {
    capability: 'OBJECTID',
    fetchItems: ['EMAILID', 'THREADID'],
    searchKeys: ['EMAILID', 'THREADID'],
    statusItems: ['MAILBOXID'],
  },
  { capability: 'MULTIAPPEND' },
  { capability: 'WITHIN', searchKeys: ['OLDER', 'YOUNGER'] },
  {
    capability: 'SAVEDATE',
    fetchItems: ['SAVEDATE'],
    searchKeys: ['SAVEDBEFORE', 'SAVEDON', 'SAVEDSINCE', 'SAVEDATESUPPORTED'],
  },
  { capability: 'JMAPACCESS', commands: ['GETJMAPACCESS'] },
  { capability: 'REPLACE', commands: ['REPLACE'] },
  { capability: 'CATENATE' },
  { capability: 'NOTIFY', commands: ['NOTIFY'] },
  { capability: 'MULTISEARCH', commands: ['ESEARCH'] },
  { capability: 'URLAUTH', commands: ['RESETKEY', 'GENURLAUTH', 'URLFETCH'] },
  { capability: 'URLAUTH=BINARY' },
  { capability: 'UIDONLY' },
  { capability: 'UIDBATCHES', commands: ['UIDBATCHES'] },
  { capability: 'FILTERS', searchKeys: ['FILTER'] },
]

/** Capabilities that bring another module's commands: either THREAD algorithm, server-only METADATA. */
const SHARED_GRAMMAR: Record<string, string> = {
  'THREAD=REFERENCES': 'THREAD=ORDEREDSUBJECT',
  'METADATA-SERVER': 'METADATA',
}

export interface ParserOptions {
  /** Advertised capabilities; vocabulary of other modules is refused. Default: every module. */
  readonly capabilities?: readonly string[]
  readonly limits?: Partial<ParserLimits>
}

const TAG = /^[\x21\x23\x24\x26\x27\x2c-\x5b\x5d-\x7a\x7c\x7e]+$/

function readTag(r: Reader): string {
  const start = r.pos
  while (r.peek() !== 0x20 && r.peek() !== -1) r.pos++
  const tag = r.sliceLatin1(start, r.pos)
  if (!TAG.test(tag)) {
    r.pos = start
    throw new Fail(tag ? 'Invalid tag' : 'Empty command')
  }
  return tag
}

class ImapParser implements Parser {
  readonly #limits: ParserLimits
  readonly #specs = new Map<string, CommandSpec>()
  readonly #capabilities: ReadonlySet<string>
  readonly #fetchItems = new Set<string>()
  readonly #searchKeys = new Set<string>()
  readonly #statusItems = new Set<string>()

  constructor(options: ParserOptions) {
    this.#limits = { ...defaultParserLimits, ...options.limits }
    const caps = new Set<string>([...REV2_BASE, ...(options.capabilities ?? grammarModules.map((m) => m.capability))])
    this.#capabilities = caps
    for (const spec of baseCommands) this.#specs.set(spec.verb, spec)
    for (const module of grammarModules) {
      if (!caps.has(module.capability)) continue
      for (const spec of extensionCommands[SHARED_GRAMMAR[module.capability] ?? module.capability] ?? [])
        this.#specs.set(spec.verb, spec)
      for (const item of module.fetchItems ?? []) this.#fetchItems.add(item)
      for (const key of module.searchKeys ?? []) this.#searchKeys.add(key)
      for (const item of module.statusItems ?? []) this.#statusItems.add(item)
    }
  }

  parse(frame: CommandFrame, state: ParserState): Command | ParseError {
    const r = new Reader(frame, this.#limits)
    let tag: string | null = null
    try {
      tag = readTag(r)
      r.sp()
      let verb = r.word()
      const uid = verb === 'UID'
      if (uid) {
        r.sp()
        verb = r.word()
      }
      const spec = this.#specs.get(verb)
      if (!spec) {
        if (uid) throw new Fail(`Unknown UID command ${verb}`)
        r.maybeSp()
        return { tag, name: 'X-UNKNOWN', verb, args: r.raw() }
      }
      if (uid && !spec.uid) throw new Fail(`UID ${verb} is not a command`)
      if (!spec.states.includes(state.state)) throw new Fail(`${verb} not allowed in ${state.state} state`)
      if (state.uidOnly && spec.bySeq && !uid)
        throw new Fail(`${verb} needs UID after UIDONLY`, { code: 'UIDREQUIRED' })
      const ctx: Ctx = {
        state,
        tag,
        uid,
        fetchItems: this.#fetchItems,
        searchKeys: this.#searchKeys,
        statusItems: this.#statusItems,
        capabilities: this.#capabilities,
      }
      const body = spec.parse(r, ctx)
      r.end()
      return { tag, ...body } as Command
    } catch (error) {
      // The contract is "never throw" (08 §8); a bug surfaces as this reason, which the fuzz oracle fails on.
      if (!(error instanceof Fail)) return { tag, reason: `Internal error: ${(error as Error).message}` }
      return { tag, reason: error.message, ...(error.code ? { code: error.code } : {}) }
    }
  }
}

export function createParser(options: ParserOptions = {}): Parser {
  return new ImapParser(options)
}
