import type {
  AppendMessage,
  CatenatePart,
  ListReturnOption,
  ListSelectOption,
  MailboxName,
  SelectParams,
  SortCriterion,
  StatusItem,
} from '../ast.ts'
import { ANY, AUTH, type CommandBody, type CommandSpec, type Ctx, NOT_AUTH, SELECTED } from './context.ts'
import { fetchItems, fetchModifiers } from './fetch.ts'
import { Fail, type Reader } from './reader.ts'
import { searchCriteria, searchProgram, searchReturn } from './search.ts'
import { laterCommands } from './later.ts'
import { dateTime, flag, listMailbox, mailbox, storeFlag, storeFlagList } from './values.ts'

const simple = (
  verb: 'CAPABILITY' | 'NOOP' | 'LOGOUT' | 'STARTTLS' | 'NAMESPACE' | 'IDLE' | 'CHECK' | 'CLOSE' | 'UNSELECT',
  states: CommandSpec['states'],
): CommandSpec => ({
  verb,
  states,
  parse: () => ({ name: verb }),
})

const oneMailbox = (
  verb: 'DELETE' | 'SUBSCRIBE' | 'UNSUBSCRIBE' | 'GETQUOTAROOT' | 'GETACL' | 'MYRIGHTS',
): CommandSpec => ({
  verb,
  states: AUTH,
  parse: (r, ctx) => {
    r.sp()
    return { name: verb, mailbox: mailbox(r, ctx) }
  },
})

/** base64 = *(4base64-char) [base64-terminal]; "=" is the empty initial response (RFC 4959). */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export const baseCommands: readonly CommandSpec[] = [
  simple('CAPABILITY', ANY),
  simple('NOOP', ANY),
  simple('LOGOUT', ANY),
  simple('STARTTLS', NOT_AUTH),
  simple('NAMESPACE', AUTH),
  simple('IDLE', AUTH),
  simple('CHECK', SELECTED),
  simple('CLOSE', SELECTED),
  simple('UNSELECT', SELECTED),
  {
    verb: 'AUTHENTICATE',
    states: NOT_AUTH,
    parse: (r) => {
      r.sp()
      const mechanism = r.word()
      let initialResponse: string | null = null
      if (r.maybeSp()) {
        initialResponse = r.atom()
        if (initialResponse !== '=' && !BASE64.test(initialResponse)) throw new Fail('Invalid base64')
      }
      return { name: 'AUTHENTICATE', mechanism, initialResponse }
    },
  },
  {
    verb: 'LOGIN',
    states: NOT_AUTH,
    parse: (r) => {
      r.sp()
      const username = r.astring()
      r.sp()
      return { name: 'LOGIN', username, password: r.astring() }
    },
  },
  {
    verb: 'ENABLE',
    states: AUTH,
    parse: (r) => {
      const capabilities: string[] = []
      do {
        r.sp()
        capabilities.push(r.word())
      } while (r.peek() === 0x20)
      return { name: 'ENABLE', capabilities }
    },
  },
  ...(['SELECT', 'EXAMINE'] as const).map(
    (verb): CommandSpec => ({
      verb,
      states: AUTH,
      parse: (r, ctx) => {
        r.sp()
        const box = mailbox(r, ctx)
        return { name: verb, mailbox: box, params: selectParams(r, ctx) }
      },
    }),
  ),
  {
    verb: 'CREATE',
    states: AUTH,
    parse: (r, ctx) => {
      r.sp()
      const box = mailbox(r, ctx)
      let use: string[] | null = null
      if (r.maybeSp()) {
        // RFC 6154 §3: create-param = "USE" SP "(" [use-attr *(SP use-attr)] ")"
        r.list(() => {
          if (r.word() !== 'USE' || !ctx.capabilities.has('CREATE-SPECIAL-USE') || use)
            throw new Fail('Unknown CREATE parameter')
          r.sp()
          use = r.list(() => flag(r), true)
        })
      }
      return { name: 'CREATE', mailbox: box, use: use ?? [] }
    },
  },
  oneMailbox('DELETE'),
  oneMailbox('SUBSCRIBE'),
  oneMailbox('UNSUBSCRIBE'),
  {
    verb: 'RENAME',
    states: AUTH,
    parse: (r, ctx) => {
      r.sp()
      const from = mailbox(r, ctx)
      r.sp()
      return { name: 'RENAME', from, to: mailbox(r, ctx) }
    },
  },
  { verb: 'LIST', states: AUTH, parse: list },
  {
    verb: 'LSUB',
    states: AUTH,
    parse: (r, ctx) => {
      r.sp()
      const reference = mailbox(r, ctx)
      r.sp()
      return { name: 'LSUB', reference, pattern: listMailbox(r, ctx) }
    },
  },
  {
    verb: 'STATUS',
    states: AUTH,
    parse: (r, ctx) => {
      r.sp()
      const box = mailbox(r, ctx)
      r.sp()
      return { name: 'STATUS', mailbox: box, items: statusItems(r, ctx) }
    },
  },
  { verb: 'APPEND', states: AUTH, parse: append },
  {
    verb: 'EXPUNGE',
    states: SELECTED,
    uid: true,
    parse: (r, ctx) => {
      if (!ctx.uid) return { name: 'EXPUNGE', uids: null }
      r.sp()
      return { name: 'EXPUNGE', uids: r.sequenceSet() }
    },
  },
  {
    verb: 'SEARCH',
    states: SELECTED,
    uid: true,
    bySeq: true,
    parse: (r, ctx) => {
      const ret = searchReturn(r, ctx)
      r.sp()
      const { charset, keys } = searchProgram(r, ctx)
      return { name: 'SEARCH', uid: ctx.uid, charset, return: ret, keys }
    },
  },
  {
    verb: 'FETCH',
    states: SELECTED,
    uid: true,
    bySeq: true,
    parse: (r, ctx) => {
      r.sp()
      const set = r.sequenceSet()
      r.sp()
      const items = fetchItems(r, ctx)
      return { name: 'FETCH', uid: ctx.uid, set, items, modifiers: fetchModifiers(r, ctx) }
    },
  },
  { verb: 'STORE', states: SELECTED, uid: true, bySeq: true, parse: store },
  ...(['COPY', 'MOVE'] as const).map(
    (verb): CommandSpec => ({
      verb,
      states: SELECTED,
      uid: true,
      bySeq: true,
      parse: (r, ctx) => {
        r.sp()
        const set = r.sequenceSet()
        r.sp()
        return { name: verb, uid: ctx.uid, set, mailbox: mailbox(r, ctx) }
      },
    }),
  ),
]

/** select-params (RFC 4466): CONDSTORE (RFC 7162 §3.1.8) and QRESYNC (§3.2.5). */
function selectParams(r: Reader, ctx: Ctx): SelectParams {
  if (!r.maybeSp()) return { condstore: false }
  let condstore = false
  let qresync: SelectParams['qresync']
  r.list(() => {
    const name = r.word()
    if (name === 'CONDSTORE' && ctx.capabilities.has('CONDSTORE') && !condstore) {
      condstore = true
    } else if (name === 'QRESYNC' && ctx.capabilities.has('QRESYNC') && !qresync) {
      if (!ctx.state.enabled.has('QRESYNC')) throw new Fail('QRESYNC must be enabled first')
      r.sp()
      qresync = qresyncParams(r)
    } else {
      throw new Fail(`Unknown SELECT parameter ${name}`)
    }
  })
  return { condstore, ...(qresync ? { qresync } : {}) }
}

/** "(" uidvalidity SP mod-sequence-value [SP known-uids] [SP seq-match-data] ")" */
function qresyncParams(r: Reader): NonNullable<SelectParams['qresync']> {
  r.char('(')
  r.enter()
  const uidValidity = r.number(true)
  r.sp()
  const modseq = r.modseq()
  let knownUids: NonNullable<SelectParams['qresync']>['knownUids']
  let seqMatch: NonNullable<SelectParams['qresync']>['seqMatch']
  if (r.maybeSp()) {
    if (r.peek() !== 0x28) knownUids = r.sequenceSet(false)
    if (!knownUids || r.maybeSp()) {
      r.char('(')
      r.enter()
      const seqs = r.sequenceSet(false)
      r.sp()
      seqMatch = { seqs, uids: r.sequenceSet(false) }
      r.char(')')
      r.leave()
    }
  }
  r.char(')')
  r.leave()
  return { uidValidity, modseq, ...(knownUids ? { knownUids } : {}), ...(seqMatch ? { seqMatch } : {}) }
}

const SELECT_OPTIONS: Record<string, string> = {
  SUBSCRIBED: 'LIST-EXTENDED',
  REMOTE: 'LIST-EXTENDED',
  RECURSIVEMATCH: 'LIST-EXTENDED',
  'SPECIAL-USE': 'SPECIAL-USE',
}

/** "LIST" [SP list-select-opts] SP mailbox SP mbox-or-pat [SP list-return-opts] (RFC 5258, 9051) */
function list(r: Reader, ctx: Ctx): CommandBody {
  r.sp()
  let select: ListSelectOption[] = []
  if (r.peek() === 0x28) {
    select = r.list(() => {
      const option = r.word()
      const cap = SELECT_OPTIONS[option]
      if (!cap || !ctx.capabilities.has(cap)) throw new Fail(`Unknown LIST selection option ${option}`)
      return option as ListSelectOption
    }, true)
    if (select.includes('RECURSIVEMATCH') && !select.some((o) => o === 'SUBSCRIBED' || o === 'SPECIAL-USE'))
      throw new Fail('RECURSIVEMATCH needs another selection option')
    r.sp()
  }
  const reference = mailbox(r, ctx)
  r.sp()
  const patterns = r.peek() === 0x28 ? r.list(() => listMailbox(r, ctx)) : [listMailbox(r, ctx)]
  let ret: ListReturnOption[] = []
  if (r.maybeSp()) {
    if (r.word() !== 'RETURN') throw new Fail('Expected RETURN')
    r.sp()
    ret = r.list(() => listReturn(r, ctx), true)
  }
  return { name: 'LIST', select, reference, patterns, return: ret }
}

const RETURN_OPTIONS: Record<string, string> = {
  SUBSCRIBED: 'LIST-EXTENDED',
  CHILDREN: 'LIST-EXTENDED',
  'SPECIAL-USE': 'SPECIAL-USE',
  MYRIGHTS: 'LIST-MYRIGHTS',
  STATUS: 'LIST-STATUS',
  METADATA: 'LIST-METADATA',
}

function listReturn(r: Reader, ctx: Ctx): ListReturnOption {
  const option = r.word()
  const cap = RETURN_OPTIONS[option]
  if (!cap || !ctx.capabilities.has(cap)) throw new Fail(`Unknown LIST return option ${option}`)
  if (option === 'STATUS') {
    r.sp()
    return { option, items: statusItems(r, ctx) }
  }
  if (option === 'METADATA') {
    r.sp()
    return { option, entries: r.list(() => r.astring()) }
  }
  return { option } as ListReturnOption
}

function statusItems(r: Reader, ctx: Ctx): StatusItem[] {
  return r.list(() => {
    const item = r.word()
    if (!ctx.statusItems.has(item)) throw new Fail(`Unknown STATUS item ${item}`)
    return item as StatusItem
  })
}

/** "APPEND" SP mailbox 1*append-message (RFC 4466; MULTIAPPEND RFC 3502; CATENATE RFC 4469; UTF8 RFC 9755) */
function append(r: Reader, ctx: Ctx): CommandBody {
  r.sp()
  const box = mailbox(r, ctx)
  const messages: AppendMessage[] = []
  do {
    if (messages.length && !ctx.capabilities.has('MULTIAPPEND')) throw new Fail('MULTIAPPEND is not supported')
    r.sp()
    messages.push(appendMessage(r, ctx))
  } while (!r.done)
  return { name: 'APPEND', mailbox: box, messages }
}

/** append-message = append-opts SP append-data, without the leading SP. */
export function appendMessage(r: Reader, ctx: Ctx): AppendMessage {
  let flags: string[] = []
  let internalDate: string | null = null
  if (r.peek() === 0x28) {
    flags = storeFlagList(r)
    r.sp()
  }
  if (r.peek() === 0x22) {
    internalDate = dateTime(r)
    r.sp()
  }
  const c = r.peek()
  if (c === 0x7b || c === 0x7e) {
    return { flags, internalDate, data: { type: 'literal', literal: r.literal(true), utf8: false } }
  }
  const ext = r.word()
  r.sp()
  if (ext === 'UTF8' && ctx.capabilities.has('UTF8=ACCEPT')) {
    r.char('(')
    if (r.peek() !== 0x7e) throw new Fail('UTF8 needs a literal8')
    const literal = r.literal(true)
    r.char(')')
    return { flags, internalDate, data: { type: 'literal', literal, utf8: true } }
  }
  if (ext === 'CATENATE' && ctx.capabilities.has('CATENATE')) {
    const parts = r.list((): CatenatePart => {
      const kind = r.word()
      r.sp()
      if (kind === 'URL') return { kind, url: r.astring() }
      if (kind === 'UTF8' && ctx.capabilities.has('UTF8=ACCEPT')) {
        r.char('(')
        const text = r.literal(true)
        r.char(')')
        return { kind: 'TEXT', text }
      }
      if (kind !== 'TEXT') throw new Fail('Invalid CATENATE part')
      return { kind, text: r.literal(false) }
    })
    return { flags, internalDate, data: { type: 'catenate', parts } }
  }
  throw new Fail(`Unknown APPEND data ${ext}`)
}

/** "STORE" SP sequence-set [store-modifiers] SP store-att-flags (RFC 9051, 4466, 7162) */
function store(r: Reader, ctx: Ctx): CommandBody {
  r.sp()
  const set = r.sequenceSet()
  r.sp()
  let unchangedSince: bigint | undefined
  if (r.peek() === 0x28) {
    r.list(() => {
      if (r.word() !== 'UNCHANGEDSINCE' || !ctx.capabilities.has('CONDSTORE') || unchangedSince !== undefined)
        throw new Fail('Invalid STORE modifier')
      r.sp()
      unchangedSince = r.modseq(true)
    })
    r.sp()
  }
  const op = r.maybe('+') ? '+' : r.maybe('-') ? '-' : ''
  const item = r.name()
  if (item !== 'FLAGS' && item !== 'FLAGS.SILENT') throw new Fail('Expected FLAGS')
  r.sp()
  const flags: string[] = []
  if (r.peek() === 0x28) {
    flags.push(...storeFlagList(r))
  } else {
    do flags.push(storeFlag(r))
    while (r.maybeSp())
  }
  return {
    name: 'STORE',
    uid: ctx.uid,
    set,
    op,
    silent: item === 'FLAGS.SILENT',
    flags,
    ...(unchangedSince === undefined ? {} : { unchangedSince }),
  }
}

const MAX_ID_PAIRS = 30

const SORT_KEYS: Record<string, string> = {
  ARRIVAL: 'SORT',
  CC: 'SORT',
  DATE: 'SORT',
  FROM: 'SORT',
  SIZE: 'SORT',
  SUBJECT: 'SORT',
  TO: 'SORT',
  DISPLAYFROM: 'SORT=DISPLAY',
  DISPLAYTO: 'SORT=DISPLAY',
}

/** Commands of extensions beyond the rev2 base, each named by the capability that brings it. */
export const extensionCommands: Readonly<Record<string, readonly CommandSpec[]>> = {
  ...laterCommands,
  ID: [
    {
      verb: 'ID',
      states: ANY,
      parse: (r) => {
        r.sp()
        if (r.nil()) return { name: 'ID', params: null }
        const params = new Map<string, string | null>()
        r.list(() => {
          // RFC 2971 §3.3: at most 30 pairs, fields up to 30 octets, values up to 1024
          const field = r.string()
          r.sp()
          const value = r.nstring()
          if (params.size >= MAX_ID_PAIRS || field.length > 30 || (value?.length ?? 0) > 1024)
            throw new Fail('ID parameters too long')
          params.set(field, value)
        }, true)
        return { name: 'ID', params }
      },
    },
  ],
  'COMPRESS=DEFLATE': [
    {
      verb: 'COMPRESS',
      states: AUTH,
      parse: (r) => {
        r.sp()
        if (r.word() !== 'DEFLATE') throw new Fail('Unknown compression mechanism')
        return { name: 'COMPRESS', mechanism: 'DEFLATE' }
      },
    },
  ],
  QUOTA: [
    {
      verb: 'GETQUOTA',
      states: AUTH,
      parse: (r) => {
        r.sp()
        return { name: 'GETQUOTA', root: r.astring() }
      },
    },
    oneMailbox('GETQUOTAROOT'),
  ],
  QUOTASET: [
    {
      verb: 'SETQUOTA',
      states: AUTH,
      parse: (r) => {
        r.sp()
        const root = r.astring()
        r.sp()
        const limits = new Map<string, number>()
        r.list(() => {
          const resource = r.word()
          r.sp()
          limits.set(resource, r.number64())
        }, true)
        return { name: 'SETQUOTA', root, limits }
      },
    },
  ],
  ACL: [
    oneMailbox('GETACL'),
    oneMailbox('MYRIGHTS'),
    {
      verb: 'SETACL',
      states: AUTH,
      parse: (r, ctx) => {
        r.sp()
        const box = mailbox(r, ctx)
        r.sp()
        const identifier = r.astring()
        r.sp()
        return { name: 'SETACL', mailbox: box, identifier, rights: r.astring() }
      },
    },
    ...(['DELETEACL', 'LISTRIGHTS'] as const).map(
      (verb): CommandSpec => ({
        verb,
        states: AUTH,
        parse: (r, ctx) => {
          r.sp()
          const box = mailbox(r, ctx)
          r.sp()
          return { name: verb, mailbox: box, identifier: r.astring() }
        },
      }),
    ),
  ],
  METADATA: [
    { verb: 'GETMETADATA', states: AUTH, parse: getMetadata },
    {
      verb: 'SETMETADATA',
      states: AUTH,
      parse: (r, ctx) => {
        r.sp()
        const box = metadataMailbox(r, ctx)
        r.sp()
        const entries = r.list(() => {
          const name = r.astring()
          r.sp()
          return { name, value: r.nil() ? null : r.stringBytes(true) }
        })
        return { name: 'SETMETADATA', mailbox: box, entries }
      },
    },
  ],
  SORT: [
    {
      verb: 'SORT',
      states: SELECTED,
      uid: true,
      bySeq: true,
      parse: (r, ctx) => {
        const ret = searchReturn(r, ctx)
        if (ret && !ctx.capabilities.has('ESORT')) throw new Fail('SORT RETURN needs ESORT')
        r.sp()
        const criteria = r.list((): SortCriterion => {
          let key = r.word()
          const reverse = key === 'REVERSE'
          if (reverse) {
            r.sp()
            key = r.word()
          }
          const cap = SORT_KEYS[key]
          if (!cap || !ctx.capabilities.has(cap)) throw new Fail(`Unknown sort key ${key}`)
          return { key: key as SortCriterion['key'], reverse }
        })
        r.sp()
        const { charset, keys } = searchCriteria(r, ctx)
        return { name: 'SORT', uid: ctx.uid, criteria, charset, return: ret, keys }
      },
    },
  ],
  'THREAD=ORDEREDSUBJECT': [
    {
      verb: 'THREAD',
      states: SELECTED,
      uid: true,
      bySeq: true,
      parse: (r, ctx) => {
        r.sp()
        const algorithm = r.word()
        if (!ctx.capabilities.has(`THREAD=${algorithm}`)) throw new Fail(`Unknown THREAD algorithm ${algorithm}`)
        r.sp()
        const { charset, keys } = searchCriteria(r, ctx)
        return { name: 'THREAD', uid: ctx.uid, algorithm, charset, keys }
      },
    },
  ],
  'CONTEXT=SEARCH': [
    {
      verb: 'CANCELUPDATE',
      states: SELECTED,
      parse: (r) => {
        const tags: string[] = []
        do {
          r.sp()
          if (r.peek() !== 0x22) throw new Fail('Expected a quoted tag')
          tags.push(r.string())
        } while (!r.done)
        return { name: 'CANCELUPDATE', tags }
      },
    },
  ],
  JMAPACCESS: [{ verb: 'GETJMAPACCESS', states: AUTH, parse: () => ({ name: 'GETJMAPACCESS' }) }],
  REPLACE: [
    {
      verb: 'REPLACE',
      states: SELECTED,
      uid: true,
      bySeq: true,
      parse: (r, ctx) => {
        r.sp()
        const target = r.maybe('*') ? '*' : r.number(true)
        r.sp()
        const box = mailbox(r, ctx)
        r.sp()
        return { name: 'REPLACE', uid: ctx.uid, target, mailbox: box, message: appendMessage(r, ctx) }
      },
    },
  ],
  UIDBATCHES: [
    {
      verb: 'UIDBATCHES',
      states: SELECTED,
      parse: (r) => {
        r.sp()
        const size = r.number(true)
        if (!r.maybeSp()) return { name: 'UIDBATCHES', size }
        const a = r.number(true)
        r.char(':')
        return { name: 'UIDBATCHES', size, range: [a, r.number(true)] }
      },
    },
  ],
}

/** "" = the server (RFC 5464 §4). */
function metadataMailbox(r: Reader, ctx: Ctx): MailboxName | null {
  const box = mailbox(r, ctx)
  return box.raw.length === 0 ? null : box
}

/**
 * "GETMETADATA" [SP getmetadata-options] SP mailbox SP entries (RFC 5464 §4.2). The RFC's own examples put the
 * options after the mailbox and list several entries without parentheses; both are accepted (quirks table).
 */
function getMetadata(r: Reader, ctx: Ctx): CommandBody {
  r.sp()
  const options: { maxSize?: number; depth?: 0 | 1 | 'infinity' } = {}
  if (r.peek() === 0x28) {
    metadataOptions(r, options)
    r.sp()
  }
  const box = metadataMailbox(r, ctx)
  r.sp()
  if (r.peek() === 0x28 && !Object.keys(options).length && isOptionList(r)) {
    metadataOptions(r, options)
    r.sp()
  }
  const entries = r.peek() === 0x28 ? r.list(() => r.astring()) : [r.astring()]
  while (entries.length && r.maybeSp()) entries.push(r.astring())
  return { name: 'GETMETADATA', mailbox: box, entries, options }
}

/** An option list starts with `MAXSIZE ` or `DEPTH `; an entry list starts with an entry name. */
function isOptionList(r: Reader): boolean {
  let word = ''
  for (let i = 1; i <= 8 && r.peek(i) > 0x20; i++) word += String.fromCharCode(r.peek(i))
  return /^(MAXSIZE|DEPTH)$/i.test(word) && r.peek(word.length + 1) === 0x20
}

function metadataOptions(r: Reader, options: { maxSize?: number; depth?: 0 | 1 | 'infinity' }): void {
  r.list(() => {
    const name = r.word()
    r.sp()
    if (name === 'MAXSIZE' && options.maxSize === undefined) {
      options.maxSize = r.number()
    } else if (name === 'DEPTH' && options.depth === undefined) {
      const depth = r.word()
      if (depth !== '0' && depth !== '1' && depth !== 'INFINITY') throw new Fail('Invalid DEPTH')
      options.depth = depth === 'INFINITY' ? 'infinity' : depth === '0' ? 0 : 1
    } else {
      throw new Fail(`Unknown GETMETADATA option ${name}`)
    }
  })
}
