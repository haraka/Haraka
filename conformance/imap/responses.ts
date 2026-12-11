import type { BodyExtension, BodyStructure, Envelope, EnvelopeAddress } from '@haraka/message-index'
import { decodeMutf7 } from '../../packages/kernel/suite/src/imap/parser/mutf7.ts'
import type { Section, StatusItem } from '../../packages/kernel/suite/src/imap/ast.ts'
import type {
  FetchResponseItem,
  ListResponseData,
  Response,
  ResponseCode,
  ThreadResponseNode,
} from '../../packages/kernel/suite/src/imap/responses.ts'
import { list, num, str, type Token, Tokenizer } from './tokens.ts'

/**
 * Parses one server response line (with its literals) back into the typed `Response` the encoder takes: the inverse
 * of `haraka-suite/imap`'s encoder, for the RFC example corpus and the round-trip property (08 §8).
 */
export function parseResponse(input: Uint8Array | string, utf8 = false): Response {
  const bytes = typeof input === 'string' ? Buffer.from(input) : input
  const t = new Tokenizer(bytes)
  const mailbox = (tok: Token | undefined): string => {
    const s = str(tok) ?? ''
    if (utf8 || s.toUpperCase() === 'INBOX') return s.toUpperCase() === 'INBOX' ? 'INBOX' : s
    return decodeMutf7(s) ?? s
  }
  const tag = t.word()
  t.sp()
  if (tag === '+') return { type: 'continue', text: text(t) }
  const first = t.word()
  const upper = first.toUpperCase()
  if (tag !== '*') {
    t.sp()
    return { type: 'tagged', tag, status: upper as 'OK', ...respText(t) }
  }
  if (['OK', 'NO', 'BAD', 'PREAUTH', 'BYE'].includes(upper)) {
    t.sp()
    return { type: 'status', status: upper as 'OK', ...respText(t) }
  }
  if (/^\d+$/.test(first)) {
    t.sp()
    const kind = t.word().toUpperCase()
    const n = Number(first)
    if (kind === 'EXISTS' || kind === 'RECENT') return { type: kind, count: n }
    if (kind === 'EXPUNGE') return { type: 'EXPUNGE', seq: n }
    t.sp()
    return { type: 'FETCH', seq: n, items: fetchItems(list(t.token()), mailbox) }
  }
  t.sp()
  const args = () => t.all()
  switch (upper) {
    case 'CAPABILITY':
    case 'ENABLED':
      return { type: upper, capabilities: args().map((a) => str(a) as string) }
    case 'FLAGS':
      return { type: 'FLAGS', flags: list(t.token()).map((a) => str(a) as string) }
    case 'LIST':
    case 'LSUB':
      return { type: upper, data: listData(args(), mailbox) }
    case 'STATUS': {
      const [box, items] = args()
      const map = new Map<StatusItem, number | bigint | string>()
      const l = list(items)
      for (let i = 0; i < l.length; i += 2) {
        const k = (str(l[i]) as string).toUpperCase() as StatusItem
        const v = l[i + 1]
        map.set(
          k,
          k === 'HIGHESTMODSEQ' ? BigInt(str(v) as string) : k === 'MAILBOXID' ? (str(list(v)[0]) as string) : num(v),
        )
      }
      return { type: 'STATUS', mailbox: mailbox(box), items: map }
    }
    case 'VANISHED': {
      const a = args()
      const earlier = a[0]?.t === 'list'
      return { type: 'VANISHED', earlier, uids: str(a[earlier ? 1 : 0]) as string }
    }
    case 'SEARCH':
    case 'SORT': {
      const a = args()
      const last = a[a.length - 1]
      const modseq = last?.t === 'list' ? BigInt(str(last.items[1]) as string) : undefined
      return {
        type: upper,
        numbers: a.filter((x) => x.t !== 'list').map(num),
        ...(modseq === undefined ? {} : { modseq }),
      }
    }
    case 'ESEARCH':
      return { type: 'ESEARCH', data: esearch(args(), mailbox) }
    case 'THREAD':
      return { type: 'THREAD', threads: args().map(thread) }
    case 'NAMESPACE': {
      const ns = (tok: Token | undefined) =>
        tok?.t === 'nil' ? null : list(tok).map((d) => ({ prefix: mailbox(list(d)[0]), delimiter: str(list(d)[1]) }))
      const [p, o, s] = args()
      return { type: 'NAMESPACE', personal: ns(p), other: ns(o), shared: ns(s) }
    }
    case 'ID': {
      const [p] = args()
      if (p?.t === 'nil') return { type: 'ID', params: null }
      const l = list(p)
      const params = new Map<string, string | null>()
      for (let i = 0; i < l.length; i += 2) params.set(str(l[i]) as string, str(l[i + 1]))
      return { type: 'ID', params }
    }
    case 'QUOTA': {
      const [root, res] = args()
      const l = list(res)
      const resources = []
      for (let i = 0; i < l.length; i += 3)
        resources.push({ name: (str(l[i]) as string).toUpperCase(), usage: num(l[i + 1]), limit: num(l[i + 2]) })
      return { type: 'QUOTA', root: str(root) as string, resources }
    }
    case 'QUOTAROOT': {
      const [box, ...roots] = args()
      return { type: 'QUOTAROOT', mailbox: mailbox(box), roots: roots.map((r) => str(r) as string) }
    }
    case 'ACL': {
      const [box, ...rest] = args()
      const entries = []
      for (let i = 0; i < rest.length; i += 2)
        entries.push({ identifier: str(rest[i]) as string, rights: str(rest[i + 1]) as string })
      return { type: 'ACL', mailbox: mailbox(box), entries }
    }
    case 'LISTRIGHTS': {
      const [box, id, req, ...opt] = args()
      return {
        type: 'LISTRIGHTS',
        mailbox: mailbox(box),
        identifier: str(id) as string,
        required: str(req) as string,
        optional: opt.map((o) => str(o) as string),
      }
    }
    case 'MYRIGHTS': {
      const [box, rights] = args()
      return { type: 'MYRIGHTS', mailbox: mailbox(box), rights: str(rights) as string }
    }
    case 'METADATA': {
      const [box, ...rest] = args()
      if (rest[0]?.t !== 'list')
        return { type: 'METADATA', mailbox: mailbox(box), entries: rest.map((e) => str(e) as string) }
      const l = rest[0].items
      const entries = []
      for (let i = 0; i < l.length; i += 2) {
        const v = l[i + 1]
        entries.push({
          name: str(l[i]) as string,
          value: v?.t === 'string' ? v.v : v?.t === 'atom' ? Buffer.from(v.v) : null,
        })
      }
      return { type: 'METADATA', mailbox: mailbox(box), entries }
    }
    case 'GENURLAUTH':
      return { type: 'GENURLAUTH', urls: args().map((u) => str(u) as string) }
    case 'URLFETCH': {
      const a = args()
      const results = []
      for (let i = 0; i < a.length; i += 2) {
        const d = a[i + 1]
        results.push({ url: str(a[i]) as string, data: d?.t === 'string' ? d.v : null })
      }
      return { type: 'URLFETCH', results }
    }
    case 'UIDBATCHES': {
      const [corr, ranges] = args()
      const batches = ranges
        ? (str(ranges) as string).split(',').map((r) => r.split(':').map(Number) as [number, number])
        : []
      return { type: 'UIDBATCHES', tag: str(list(corr)[1]) as string, batches }
    }
    case 'JMAPACCESS':
      return { type: 'JMAPACCESS', url: str(args()[0]) as string }
    case 'XAPPLEPUSHSERVICE': {
      const a = args()
      const params = new Map<string, string>()
      for (let i = 0; i < a.length; i += 2) params.set(str(a[i]) as string, str(a[i + 1]) as string)
      return { type: 'XAPPLEPUSHSERVICE', params }
    }
  }
  throw new Error(`unknown response ${first}`)
}

function text(t: Tokenizer): string {
  return new TextDecoder().decode(t.rest())
}

function respText(t: Tokenizer): { code?: ResponseCode; text: string } {
  if (t.peek() !== 0x5b) return { text: text(t) }
  let depth = 0
  let quoted = false
  let i = t.pos + 1
  for (; i < t.bytes.length; i++) {
    const c = t.bytes[i]
    if (quoted) {
      if (c === 0x5c) i++
      else if (c === 0x22) quoted = false
    } else if (c === 0x22) quoted = true
    else if (c === 0x28) depth++
    else if (c === 0x29) depth--
    else if (c === 0x5d && depth === 0) break
  }
  const sub = new Tokenizer(t.bytes.subarray(t.pos + 1, i))
  t.pos = i + 1
  t.sp()
  const name = sub.word().toUpperCase()
  sub.sp()
  return { code: responseCode(name, sub.all()), text: text(t) }
}

function responseCode(code: string, a: readonly Token[]): ResponseCode {
  const w = (i: number) => str(a[i]) as string
  const n = (i: number) => num(a[i])
  switch (code) {
    case 'CAPABILITY':
      return { code, capabilities: a.map((x) => str(x) as string) }
    case 'PERMANENTFLAGS':
      return { code, flags: list(a[0]).map((f) => str(f) as string) }
    case 'BADCHARSET':
      return { code, charsets: a[0] ? list(a[0]).map((f) => str(f) as string) : [] }
    case 'NOUPDATE':
      return { code, tag: w(0) }
    case 'MAILBOXID':
      return { code, id: str(list(a[0])[0]) as string }
    case 'INPROGRESS': {
      const [tg, d, total] = list(a[0])
      return {
        code,
        tag: str(tg) as string,
        done: d?.t === 'nil' ? null : num(d),
        total: total?.t === 'nil' ? null : num(total),
      }
    }
    case 'UIDNEXT':
      return { code, uid: n(0) }
    case 'UIDVALIDITY':
      return { code, uidValidity: n(0) }
    case 'UNSEEN':
      return { code, seq: n(0) }
    case 'APPENDUID':
      return { code, uidValidity: n(0), uids: w(1) }
    case 'COPYUID':
      return { code, uidValidity: n(0), from: w(1), to: w(2) }
    case 'HIGHESTMODSEQ':
      return { code, modseq: BigInt(w(0)) }
    case 'MODIFIED':
      return { code, set: w(0) }
    case 'METADATA':
      return { code, problem: w(0).toUpperCase() as 'TOOMANY', ...(a[1] === undefined ? {} : { value: n(1) }) }
    case 'URLMECH':
      return { code, mechanisms: a.map((x) => str(x) as string) }
    case 'BADURL':
      return { code, url: a.map((x) => (x.t === 'string' ? `"${str(x)}"` : str(x))).join(' ') }
    case 'MESSAGELIMIT':
      return { code, limit: n(0), uid: a[1] === undefined ? null : n(1) }
  }
  if (a.length) throw new Error(`unknown response code ${code}`)
  return { code } as ResponseCode
}

function listData(a: readonly Token[], mailbox: (t: Token | undefined) => string): ListResponseData {
  const [attrs, delim, box, ext] = a
  const data: { -readonly [K in keyof ListResponseData]: ListResponseData[K] } = {
    attributes: list(attrs).map((x) => str(x) as string),
    delimiter: str(delim),
    mailbox: mailbox(box),
  }
  const e = ext ? list(ext) : []
  for (let i = 0; i < e.length; i += 2) {
    const key = (str(e[i]) as string).toUpperCase()
    if (key === 'CHILDINFO') data.childInfo = list(e[i + 1]).map((x) => str(x) as 'SUBSCRIBED')
    if (key === 'OLDNAME') data.oldName = mailbox(list(e[i + 1])[0])
  }
  return data
}

function esearch(
  a: readonly Token[],
  mailbox: (t: Token | undefined) => string,
): Extract<Response, { type: 'ESEARCH' }>['data'] {
  const d: Record<string, unknown> = { tag: null, uid: false }
  let i = 0
  if (a[0]?.t === 'list') {
    const c = a[0].items
    for (let j = 0; j < c.length; j += 2) {
      const k = (str(c[j]) as string).toUpperCase()
      if (k === 'TAG') d.tag = str(c[j + 1])
      if (k === 'MAILBOX') d.mailbox = { name: mailbox(c[j + 1]), uidValidity: num(c[j + 3]) }
    }
    i = 1
  }
  for (; i < a.length; i++) {
    const k = (str(a[i]) as string).toUpperCase()
    if (k === 'UID') {
      d.uid = true
      continue
    }
    const v = a[++i]
    if (k === 'MIN' || k === 'MAX' || k === 'COUNT') d[k.toLowerCase()] = num(v)
    else if (k === 'ALL') d.all = str(v)
    else if (k === 'MODSEQ') d.modseq = BigInt(str(v) as string)
    else if (k === 'PARTIAL') {
      const [range, set] = list(v)
      const [x, y] = (str(range) as string).split(/:(?=-?\d)/).map(Number)
      d.partial = { range: [x, y], set: str(set) ?? '' }
    } else if (k === 'ADDTO' || k === 'REMOVEFROM') {
      const l = list(v)
      const out = []
      for (let j = 0; j < l.length; j += 2) out.push({ position: num(l[j]), set: str(l[j + 1]) as string })
      d[k === 'ADDTO' ? 'addTo' : 'removeFrom'] = out
    }
  }
  return d as unknown as Extract<Response, { type: 'ESEARCH' }>['data']
}

/** thread-list = "(" (thread-members / thread-nested) ")" (RFC 5256) */
function thread(t: Token): ThreadResponseNode {
  const items = list(t)
  const build = (from: number): ThreadResponseNode => {
    const it = items[from]
    if (it === undefined) return { uid: null, children: [] }
    if (it.t === 'list') {
      const kids = items.slice(from).map(thread)
      return kids.length === 1 ? (kids[0] as ThreadResponseNode) : { uid: null, children: kids }
    }
    const rest = items.length > from + 1 ? build(from + 1) : null
    const children = rest === null ? [] : rest.uid === null && rest.children.length > 1 ? rest.children : [rest]
    return { uid: num(it), children }
  }
  return build(0)
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']

/** date-time to ms since the epoch. */
export function parseDateTime(s: string): number {
  const m = /^ ?(\d{1,2})-(\w{3})-(\d{4}) (\d\d):(\d\d):(\d\d) ([+-])(\d\d)(\d\d)$/.exec(s)
  if (!m) throw new Error(`bad date-time ${s}`)
  const offset = (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9]))
  return (
    Date.UTC(
      Number(m[3]),
      MONTHS.indexOf((m[2] as string).toUpperCase()),
      Number(m[1]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6]),
    ) -
    offset * 60_000
  )
}

function sectionOf(key: string): { name: string; section: Section | null; origin: number | null } {
  const m = /^([A-Z0-9.]+)(?:\[(.*)\])?(?:<(\d+)>)?$/i.exec(key)
  if (!m) throw new Error(`bad fetch key ${key}`)
  const name = (m[1] as string).toUpperCase()
  if (m[2] === undefined) return { name, section: null, origin: null }
  const spec = m[2]
  const sp = spec.indexOf(' ')
  const head = sp < 0 ? spec : spec.slice(0, sp)
  const fields =
    sp < 0 ? undefined : list(new Tokenizer(Buffer.from(spec.slice(sp + 1))).token()).map((f) => str(f) as string)
  const parts = head.split('.')
  const part: number[] = []
  while (parts.length && /^\d+$/.test(parts[0] as string)) part.push(Number(parts.shift()))
  const text = parts.join('.').toUpperCase()
  return {
    name,
    section: { part, ...(text ? { text: text as Section['text'] } : {}), ...(fields ? { fields } : {}) },
    origin: m[3] === undefined ? null : Number(m[3]),
  }
}

function fetchItems(l: readonly Token[], mailbox: (t: Token | undefined) => string): FetchResponseItem[] {
  void mailbox
  const out: FetchResponseItem[] = []
  for (let i = 0; i < l.length; i += 2) {
    const { name, section, origin } = sectionOf(str(l[i]) as string)
    const v = l[i + 1]
    switch (name) {
      case 'UID':
        out.push({ item: 'UID', uid: num(v) })
        break
      case 'FLAGS':
        out.push({ item: 'FLAGS', flags: list(v).map((f) => str(f) as string) })
        break
      case 'INTERNALDATE':
        out.push({ item: 'INTERNALDATE', date: parseDateTime(str(v) as string) })
        break
      case 'SAVEDATE':
        out.push({ item: 'SAVEDATE', date: v?.t === 'nil' ? null : parseDateTime(str(v) as string) })
        break
      case 'RFC822.SIZE':
        out.push({ item: 'RFC822.SIZE', size: num(v) })
        break
      case 'ENVELOPE':
        out.push({ item: 'ENVELOPE', envelope: envelope(v) })
        break
      case 'BODYSTRUCTURE':
      case 'BODY':
        if (section === null) {
          out.push({ item: name, body: body(v) })
          break
        }
        out.push(data('BODY[]', section, origin, v))
        break
      case 'MODSEQ':
        out.push({ item: 'MODSEQ', modseq: BigInt(str(list(v)[0]) as string) })
        break
      case 'EMAILID':
      case 'THREADID':
        out.push({ item: name, id: v?.t === 'nil' ? null : (str(list(v)[0]) as string) })
        break
      case 'PREVIEW':
        out.push({ item: 'PREVIEW', text: str(v) })
        break
      case 'BINARY.SIZE':
        out.push({ item: 'BINARY.SIZE', section: section as Section, size: num(v) })
        break
      case 'BINARY':
        out.push(data('BINARY[]', section, origin, v))
        break
      default:
        out.push(data(name as 'RFC822', section, origin, v))
    }
  }
  return out
}

function data(
  item: 'BODY[]' | 'BINARY[]' | 'RFC822' | 'RFC822.HEADER' | 'RFC822.TEXT',
  section: Section | null,
  origin: number | null,
  v: Token | undefined,
): FetchResponseItem {
  const bytes = v?.t === 'string' ? v.v : v?.t === 'atom' ? Buffer.from(v.v) : null
  return { item, section, origin, size: bytes?.length ?? 0, data: bytes }
}

function address(t: Token): EnvelopeAddress {
  const [name, adl, mailbox, host] = list(t).map(str)
  return { name: name ?? null, adl: adl ?? null, mailbox: mailbox ?? null, host: host ?? null }
}

export function envelope(t: Token | undefined): Envelope {
  const e = list(t)
  const addrs = (x: Token | undefined) => (x?.t === 'nil' ? null : list(x).map(address))
  return {
    date: str(e[0]),
    subject: str(e[1]),
    from: addrs(e[2]),
    sender: addrs(e[3]),
    replyTo: addrs(e[4]),
    to: addrs(e[5]),
    cc: addrs(e[6]),
    bcc: addrs(e[7]),
    inReplyTo: str(e[8]),
    messageId: str(e[9]),
  }
}

function params(t: Token | undefined): [string, string][] {
  if (!t || t.t === 'nil') return []
  const l = list(t)
  const out: [string, string][] = []
  for (let i = 0; i < l.length; i += 2) out.push([str(l[i]) as string, str(l[i + 1]) as string])
  return out
}

function ext(rest: readonly Token[]): BodyExtension {
  const [dsp, lang, loc] = rest
  const d = dsp && dsp.t === 'list' ? { type: str(dsp.items[0]) as string, params: params(dsp.items[1]) } : null
  const language =
    !lang || lang.t === 'nil'
      ? null
      : lang.t === 'list'
        ? lang.items.map((x) => str(x) as string)
        : [str(lang) as string]
  return { md5: null, disposition: d, language, location: loc ? str(loc) : null }
}

export function body(t: Token | undefined): BodyStructure {
  const l = list(t)
  if (l[0]?.t === 'list') {
    const parts: BodyStructure[] = []
    let i = 0
    while (l[i]?.t === 'list') parts.push(body(l[i++]))
    const subtype = str(l[i]) as string
    return { kind: 'multipart', parts, subtype, ext: { ...ext(l.slice(i + 2)), params: params(l[i + 1]) } }
  }
  const type = str(l[0]) as string
  const subtype = str(l[1]) as string
  let i = 7
  let message: { envelope: Envelope; body: BodyStructure } | null = null
  let lines: number | null = null
  if (type.toUpperCase() === 'MESSAGE' && ['RFC822', 'GLOBAL'].includes(subtype.toUpperCase())) {
    message = { envelope: envelope(l[7]), body: body(l[8]) }
    lines = num(l[9])
    i = 10
  } else if (type.toUpperCase() === 'TEXT') {
    lines = num(l[7])
    i = 8
  }
  return {
    kind: 'single',
    type,
    subtype,
    params: params(l[2]),
    id: str(l[3]),
    description: str(l[4]),
    encoding: str(l[5]) as string,
    size: num(l[6]),
    lines,
    message,
    ext: { ...ext(l.slice(i + 1)), md5: l[i] ? str(l[i]) : null },
  }
}
