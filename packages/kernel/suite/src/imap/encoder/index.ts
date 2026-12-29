import type { BodyStructure, Envelope, EnvelopeAddress } from '@haraka/message-index'
import type { Section } from '../ast.ts'
import type {
  Encoder,
  EncoderOptions,
  EsearchData,
  FetchResponseItem,
  ListResponseData,
  NamespaceDesc,
  Response,
  ResponseCode,
  ThreadResponseNode,
} from '../responses.ts'
import { encodeMutf7 } from '../parser/mutf7.ts'
import { type Output, Writer } from './writer.ts'

export { Writer } from './writer.ts'

export const defaultEncoderOptions: EncoderOptions = { utf8: false, maxQuoted: 1024, rev2: false }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n: number) => String(n).padStart(2, '0')

/** date-time in UTC: `"17-Jul-1996 02:44:25 +0000"` (RFC 9051 §9). */
export function imapDateTime(ms: number): string {
  const d = new Date(ms)
  const day = String(d.getUTCDate()).padStart(2, ' ')
  return `"${day}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000"`
}

function code(w: Writer, c: ResponseCode): void {
  w.raw(`[${c.code}`)
  switch (c.code) {
    case 'NOUPDATE':
      w.raw(' ').string(c.tag)
      break
    case 'BADCHARSET':
      if (c.charsets.length) w.raw(' ').list(c.charsets, (s) => w.astring(s))
      break
    case 'CAPABILITY':
      w.raw(` ${c.capabilities.join(' ')}`)
      break
    case 'PERMANENTFLAGS':
      w.raw(' ').list(c.flags, (f) => w.raw(f))
      break
    case 'UIDNEXT':
      w.raw(` ${c.uid}`)
      break
    case 'UIDVALIDITY':
      w.raw(` ${c.uidValidity}`)
      break
    case 'UNSEEN':
      w.raw(` ${c.seq}`)
      break
    case 'APPENDUID':
      w.raw(` ${c.uidValidity} ${c.uids}`)
      break
    case 'COPYUID':
      w.raw(` ${c.uidValidity} ${c.from} ${c.to}`)
      break
    case 'HIGHESTMODSEQ':
      w.raw(` ${c.modseq}`)
      break
    case 'MODIFIED':
      w.raw(` ${c.set}`)
      break
    case 'DOWNGRADED':
      w.raw(` ${c.uids}`)
      break
    case 'MAILBOXID':
      w.raw(` (${c.id})`)
      break
    case 'METADATA':
      w.raw(` ${c.problem}${c.value === undefined ? '' : ` ${c.value}`}`)
      break
    case 'URLMECH':
      w.raw(` ${c.mechanisms.join(' ')}`)
      break
    case 'BADURL':
      w.raw(' ').text(c.url.replaceAll(']', '%5D'))
      break
    case 'MESSAGELIMIT':
      w.raw(` ${c.limit}${c.uid === null ? '' : ` ${c.uid}`}`)
      break
    case 'INPROGRESS':
      w.raw(' (')
        .string(c.tag)
        .raw(` ${c.done ?? 'NIL'} ${c.total ?? 'NIL'})`)
      break
  }
  w.raw(']')
}

function respText(w: Writer, c: ResponseCode | undefined, text: string): void {
  if (c) {
    code(w, c)
    if (text) w.raw(' ')
  }
  w.text(text)
}

function address(w: Writer, a: EnvelopeAddress): void {
  w.raw('(').nstring(a.name).raw(' ').nstring(a.adl).raw(' ').nstring(a.mailbox).raw(' ').nstring(a.host).raw(')')
}

function addresses(w: Writer, list: readonly EnvelopeAddress[] | null): void {
  if (!list?.length) {
    w.raw('NIL')
    return
  }
  w.list(list, (a) => address(w, a), '')
}

export function envelope(w: Writer, e: Envelope): void {
  w.raw('(').nstring(e.date).raw(' ').nstring(e.subject)
  for (const list of [e.from, e.sender, e.replyTo, e.to, e.cc, e.bcc]) {
    w.raw(' ')
    addresses(w, list)
  }
  w.raw(' ').nstring(e.inReplyTo).raw(' ').nstring(e.messageId).raw(')')
}

function params(w: Writer, p: readonly (readonly [string, string])[]): void {
  w.nlist(p, ([k, v]) => w.string(k).raw(' ').string(v))
}

/** body-ext-1part / body-ext-mpart tail after md5 or params: dsp, lang, loc. */
function extTail(w: Writer, ext: BodyStructure['ext']): void {
  w.raw(' ')
  if (ext.disposition) {
    w.raw('(').string(ext.disposition.type).raw(' ')
    params(w, ext.disposition.params)
    w.raw(')')
  } else {
    w.raw('NIL')
  }
  w.raw(' ')
  const lang = ext.language
  if (!lang?.length) w.raw('NIL')
  else if (lang.length === 1) w.string(lang[0] as string)
  else w.list(lang, (l) => w.string(l))
  w.raw(' ').nstring(ext.location)
}

/** BODYSTRUCTURE, or BODY without extension data (RFC 9051 §7.5.2). */
export function bodyStructure(w: Writer, b: BodyStructure, extensible: boolean): void {
  w.raw('(')
  if (b.kind === 'multipart') {
    for (const part of b.parts) bodyStructure(w, part, extensible)
    w.raw(' ').string(b.subtype)
    if (extensible) {
      w.raw(' ')
      params(w, b.ext.params)
      extTail(w, b.ext)
    }
    w.raw(')')
    return
  }
  w.string(b.type).raw(' ').string(b.subtype).raw(' ')
  params(w, b.params)
  w.raw(' ').nstring(b.id).raw(' ').nstring(b.description).raw(' ').string(b.encoding).raw(` ${b.size}`)
  if (b.message) {
    w.raw(' ')
    envelope(w, b.message.envelope)
    w.raw(' ')
    bodyStructure(w, b.message.body, extensible)
  }
  if (b.lines !== null) w.raw(` ${b.lines}`)
  if (extensible) {
    w.raw(' ').nstring(b.ext.md5)
    extTail(w, b.ext)
  }
  w.raw(')')
}

/** `[1.2.HEADER.FIELDS (DATE FROM)]` */
export function section(w: Writer, s: Section): void {
  w.raw(`[${s.part.join('.')}`)
  if (s.text) w.raw(`${s.part.length ? '.' : ''}${s.text}`)
  if (s.fields) w.raw(' ').list(s.fields, (f) => w.astring(f))
  w.raw(']')
}

function fetchItem(w: Writer, f: FetchResponseItem): void {
  switch (f.item) {
    case 'UID':
      w.raw(`UID ${f.uid}`)
      return
    case 'FLAGS':
      w.raw('FLAGS ').list(f.flags, (x) => w.raw(x))
      return
    case 'INTERNALDATE':
      w.raw(`INTERNALDATE ${imapDateTime(f.date)}`)
      return
    case 'SAVEDATE':
      w.raw(`SAVEDATE ${f.date === null ? 'NIL' : imapDateTime(f.date)}`)
      return
    case 'RFC822.SIZE':
      w.raw(`RFC822.SIZE ${f.size}`)
      return
    case 'ENVELOPE':
      w.raw('ENVELOPE ')
      envelope(w, f.envelope)
      return
    case 'BODYSTRUCTURE':
    case 'BODY':
      w.raw(`${f.item} `)
      bodyStructure(w, f.body, f.item === 'BODYSTRUCTURE')
      return
    case 'MODSEQ':
      w.raw(`MODSEQ (${f.modseq})`)
      return
    case 'EMAILID':
    case 'THREADID':
      w.raw(`${f.item} ${f.id === null ? 'NIL' : `(${f.id})`}`)
      return
    case 'PREVIEW':
      w.raw('PREVIEW ').nstring(f.text)
      return
    case 'BINARY.SIZE':
      w.raw('BINARY.SIZE')
      section(w, f.section)
      w.raw(` ${f.size}`)
      return
    default:
      w.raw(f.item.replace('[]', ''))
      if (f.section) section(w, f.section)
      if (f.origin !== null) w.raw(`<${f.origin}>`)
      w.raw(' ').body(f.data, f.size, f.item === 'BINARY[]')
  }
}

function listData(w: Writer, type: string, d: ListResponseData): void {
  w.raw(`* ${type} `).list(d.attributes, (a) => w.raw(a))
  w.raw(' ')
  if (d.delimiter === null) w.raw('NIL')
  else w.string(d.delimiter)
  w.raw(' ').mailbox(d.mailbox)
  const ext: (() => void)[] = []
  const childInfo = d.childInfo ?? []
  if (childInfo.length) ext.push(() => w.raw('"CHILDINFO" ').list(childInfo, (c) => w.string(c)))
  if (d.oldName !== undefined)
    ext.push(() =>
      w
        .raw('"OLDNAME" (')
        .mailbox(d.oldName as string)
        .raw(')'),
    )
  if (ext.length) w.raw(' ').list(ext, (f) => f())
}

function esearch(w: Writer, d: EsearchData): void {
  w.raw('* ESEARCH')
  if (d.tag !== null || d.mailbox) {
    w.raw(' (')
    if (d.tag !== null) w.raw('TAG ').string(d.tag)
    if (d.mailbox)
      w.raw(`${d.tag !== null ? ' ' : ''}MAILBOX `)
        .mailbox(d.mailbox.name)
        .raw(` UIDVALIDITY ${d.mailbox.uidValidity}`)
    w.raw(')')
  }
  if (d.uid) w.raw(' UID')
  if (d.min !== undefined) w.raw(` MIN ${d.min}`)
  if (d.max !== undefined) w.raw(` MAX ${d.max}`)
  if (d.count !== undefined) w.raw(` COUNT ${d.count}`)
  if (d.all !== undefined) w.raw(` ALL ${d.all}`)
  if (d.modseq !== undefined) w.raw(` MODSEQ ${d.modseq}`)
  if (d.partial) w.raw(` PARTIAL (${d.partial.range[0]}:${d.partial.range[1]} ${d.partial.set || 'NIL'})`)
  for (const [name, list] of [
    ['ADDTO', d.addTo],
    ['REMOVEFROM', d.removeFrom],
  ] as const) {
    if (list?.length) w.raw(` ${name} (${list.map((x) => `${x.position} ${x.set}`).join(' ')})`)
  }
}

/**
 * RFC 5256 thread-list: a single child chains on, several children nest. A work stack, not recursion: a reply chain
 * is as deep as the mail that built it.
 */
function threadMembers(root: ThreadResponseNode): string {
  const out: string[] = []
  const stack: (ThreadResponseNode | string)[] = [root]
  while (stack.length) {
    const item = stack.pop() as ThreadResponseNode | string
    if (typeof item === 'string') {
      out.push(item)
      continue
    }
    const kids = item.children
    if (item.uid !== null) out.push(kids.length ? `${item.uid} ` : `${item.uid}`)
    if (kids.length === 1) stack.push(kids[0] as ThreadResponseNode)
    else for (let i = kids.length - 1; i >= 0; i--) stack.push(')', kids[i] as ThreadResponseNode, '(')
  }
  return out.join('')
}

function namespaces(w: Writer, list: readonly NamespaceDesc[] | null): void {
  if (!list?.length) {
    w.raw('NIL')
    return
  }
  w.list(
    list,
    (n) => {
      w.raw('(')
        .string(w.opts.utf8 ? n.prefix : encodeMutf7(n.prefix))
        .raw(' ')
      if (n.delimiter === null) w.raw('NIL')
      else w.string(n.delimiter)
      w.raw(')')
    },
    '',
  )
}

function idParams(w: Writer, p: ReadonlyMap<string, string | null> | null): void {
  if (!p?.size) {
    w.raw('NIL')
    return
  }
  w.list([...p], ([k, v]) => w.string(k).raw(' ').nstring(v))
}

function encodeInto(w: Writer, r: Response): void {
  switch (r.type) {
    case 'tagged':
      w.raw(`${r.tag} ${r.status} `)
      respText(w, r.code, r.text)
      break
    case 'status':
      w.raw(`* ${r.status} `)
      respText(w, r.code, r.text)
      break
    case 'continue':
      w.raw('+ ').text(r.text)
      break
    case 'CAPABILITY':
    case 'ENABLED':
      w.raw(`* ${r.type}${r.capabilities.map((c) => ` ${c}`).join('')}`)
      break
    case 'FLAGS':
      w.raw('* FLAGS ').list(r.flags, (f) => w.raw(f))
      break
    case 'LIST':
    case 'LSUB':
      listData(w, r.type, r.data)
      break
    case 'STATUS':
      w.raw('* STATUS ')
        .mailbox(r.mailbox)
        .raw(' ')
        .list([...r.items], ([k, v]) => w.raw(typeof v === 'string' ? `${k} (${v})` : `${k} ${v}`))
      break
    case 'EXISTS':
    case 'RECENT':
      w.raw(`* ${r.count} ${r.type}`)
      break
    case 'EXPUNGE':
      w.raw(`* ${r.seq} EXPUNGE`)
      break
    case 'VANISHED':
      w.raw(`* VANISHED ${r.earlier ? '(EARLIER) ' : ''}${r.uids}`)
      break
    case 'FETCH':
      w.raw(`* ${r.seq} FETCH `).list(r.items, (f) => fetchItem(w, f))
      break
    case 'SEARCH':
    case 'SORT':
      w.raw(`* ${r.type}${r.numbers.map((n) => ` ${n}`).join('')}`)
      if (r.modseq !== undefined) w.raw(` (MODSEQ ${r.modseq})`)
      break
    case 'ESEARCH':
      esearch(w, r.data)
      break
    case 'THREAD':
      w.raw(`* THREAD${r.threads.length ? ' ' : ''}${r.threads.map((t) => `(${threadMembers(t)})`).join('')}`)
      break
    case 'NAMESPACE':
      w.raw('* NAMESPACE ')
      namespaces(w, r.personal)
      w.raw(' ')
      namespaces(w, r.other)
      w.raw(' ')
      namespaces(w, r.shared)
      break
    case 'ID':
      w.raw('* ID ')
      idParams(w, r.params)
      break
    case 'QUOTA':
      w.raw('* QUOTA ')
        .astring(r.root)
        .raw(' ')
        .list(r.resources, (q) => w.raw(`${q.name} ${q.usage} ${q.limit}`))
      break
    case 'QUOTAROOT':
      w.raw('* QUOTAROOT ').mailbox(r.mailbox)
      for (const root of r.roots) w.raw(' ').astring(root)
      break
    case 'ACL':
      w.raw('* ACL ').mailbox(r.mailbox)
      for (const e of r.entries) w.raw(' ').astring(e.identifier).raw(' ').astring(e.rights)
      break
    case 'LISTRIGHTS':
      w.raw('* LISTRIGHTS ').mailbox(r.mailbox).raw(' ').astring(r.identifier).raw(' ').astring(r.required)
      for (const o of r.optional) w.raw(' ').astring(o)
      break
    case 'MYRIGHTS':
      w.raw('* MYRIGHTS ').mailbox(r.mailbox).raw(' ').astring(r.rights)
      break
    case 'METADATA':
      w.raw('* METADATA ').mailbox(r.mailbox).raw(' ')
      metadataEntries(w, r.entries)
      break
    case 'GENURLAUTH':
      w.raw('* GENURLAUTH')
      for (const u of r.urls) w.raw(' ').string(u)
      break
    case 'URLFETCH':
      w.raw('* URLFETCH')
      for (const u of r.results) {
        w.raw(' ').string(u.url).raw(' ')
        if ('size' in u) w.body(u.data, u.size, false)
        else w.nstring(u.data)
      }
      break
    case 'UIDBATCHES':
      w.raw('* UIDBATCHES (TAG ').string(r.tag).raw(')')
      if (r.batches.length) w.raw(` ${r.batches.map(([a, b]) => `${a}:${b}`).join(',')}`)
      break
    case 'JMAPACCESS':
      w.raw('* JMAPACCESS ').string(r.url)
      break
    case 'XAPPLEPUSHSERVICE':
      w.raw('* XAPPLEPUSHSERVICE')
      for (const [k, v] of r.params) w.raw(` ${k} `).string(v)
      break
  }
  w.raw('\r\n')
}

function metadataEntries(w: Writer, entries: Extract<Response, { type: 'METADATA' }>['entries']): void {
  if (entries.length && typeof entries[0] === 'string') {
    ;(entries as readonly string[]).forEach((e, i) => {
      if (i) w.raw(' ')
      w.astring(e)
    })
    return
  }
  w.list(entries as readonly { name: string; value: Uint8Array | null }[], (e) => {
    w.astring(e.name).raw(' ')
    if (e.value === null) w.raw('NIL')
    else if (e.value.includes(0)) w.literal(e.value, true)
    else w.string(e.value)
  })
}

class ImapEncoder implements Encoder {
  encode(response: Response, opts: EncoderOptions): readonly Output[] {
    const w = new Writer(opts)
    encodeInto(w, response)
    return w.done()
  }
}

export function createEncoder(): Encoder {
  return new ImapEncoder()
}
