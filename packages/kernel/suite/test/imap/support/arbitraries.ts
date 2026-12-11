import fc from 'fast-check'
import type { BodyStructure, Envelope, EnvelopeAddress } from '@haraka/message-index'
import type { Section, StatusItem } from '../../../src/imap/ast.ts'
import type { FetchResponseItem, Response, ResponseCode, ThreadResponseNode } from '../../../src/imap/responses.ts'

/** Typed responses the encoder takes, in the canonical shape the response parser gives back. */
const atomChar = fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefxyz0123456789-.$&!#'.split(''))
export const atom = fc.string({ unit: atomChar, minLength: 1, maxLength: 12 })
const flag = fc.oneof(
  atom,
  atom.map((a) => `\\${a}`),
)
const text = fc
  .string({ unit: fc.constantFrom(...'abc XYZ 019 .,:;!?()"\\%*{}'.split('')), maxLength: 40 })
  .filter((s) => !s.startsWith('[') && s.trim() === s)
/** Any string a header or name may hold, minus NUL. */
export const anyString = fc.string({ unit: 'grapheme', maxLength: 30 }).map((s) => s.replaceAll('\0', ''))
const nstring = fc.option(anyString, { nil: null })
const mailbox = anyString.filter((s) => s.toUpperCase() !== 'INBOX' && ![...s].some((c) => c < ' ' || c === '\x7f'))
const nz = fc.integer({ min: 1, max: 2 ** 32 - 1 })
const num = fc.nat({ max: 2 ** 32 - 1 })
const modseq = fc.bigInt({ min: 1n, max: 2n ** 63n - 1n })
const set = fc
  .array(
    fc.oneof(
      nz.map(String),
      fc.tuple(nz, nz).map(([a, b]) => `${a}:${b}`),
    ),
    { minLength: 1, maxLength: 4 },
  )
  .map((a) => a.join(','))
const bytes = fc.uint8Array({ maxLength: 40 })
const date = fc.integer({ min: 0, max: 4_102_444_800 }).map((s) => s * 1000)

const code: fc.Arbitrary<ResponseCode> = fc.oneof(
  fc
    .constantFrom(
      ...(['ALERT', 'PARSE', 'READ-ONLY', 'TRYCREATE', 'UNAVAILABLE', 'NONEXISTENT', 'CLOSED', 'UNKNOWN-CTE'] as const),
    )
    .map((c) => ({ code: c })),
  fc.record({ code: fc.constant('NOUPDATE' as const), tag: atom }),
  fc.record({ code: fc.constant('BADCHARSET' as const), charsets: fc.array(atom, { maxLength: 3 }) }),
  fc.record({ code: fc.constant('CAPABILITY' as const), capabilities: fc.array(atom, { minLength: 1, maxLength: 4 }) }),
  fc.record({ code: fc.constant('PERMANENTFLAGS' as const), flags: fc.array(flag, { maxLength: 4 }) }),
  fc.record({ code: fc.constant('UIDNEXT' as const), uid: nz }),
  fc.record({ code: fc.constant('UIDVALIDITY' as const), uidValidity: nz }),
  fc.record({ code: fc.constant('UNSEEN' as const), seq: nz }),
  fc.record({ code: fc.constant('APPENDUID' as const), uidValidity: nz, uids: set }),
  fc.record({ code: fc.constant('COPYUID' as const), uidValidity: nz, from: set, to: set }),
  fc.record({ code: fc.constant('HIGHESTMODSEQ' as const), modseq }),
  fc.record({ code: fc.constant('MODIFIED' as const), set }),
  fc.record({ code: fc.constant('MAILBOXID' as const), id: atom }),
  fc.record({
    code: fc.constant('METADATA' as const),
    problem: fc.constantFrom('TOOMANY' as const, 'NOPRIVATE' as const),
  }),
  fc.record({
    code: fc.constant('METADATA' as const),
    problem: fc.constantFrom('LONGENTRIES' as const, 'MAXSIZE' as const),
    value: num,
  }),
  fc.record({ code: fc.constant('URLMECH' as const), mechanisms: fc.array(atom, { minLength: 1, maxLength: 3 }) }),
  fc.record({ code: fc.constant('BADURL' as const), url: atom }),
  fc.record({ code: fc.constant('MESSAGELIMIT' as const), limit: nz, uid: fc.option(nz, { nil: null }) }),
  fc.record({
    code: fc.constant('INPROGRESS' as const),
    tag: atom,
    done: fc.option(num, { nil: null }),
    total: fc.option(num, { nil: null }),
  }),
)

const address: fc.Arbitrary<EnvelopeAddress> = fc.record({
  name: nstring,
  adl: nstring,
  mailbox: nstring,
  host: nstring,
})
const addresses = fc.option(fc.array(address, { minLength: 1, maxLength: 3 }), { nil: null })
export const envelope: fc.Arbitrary<Envelope> = fc.record({
  date: nstring,
  subject: nstring,
  from: addresses,
  sender: addresses,
  replyTo: addresses,
  to: addresses,
  cc: addresses,
  bcc: addresses,
  inReplyTo: nstring,
  messageId: nstring,
})
const params = fc.array(fc.tuple(atom, anyString), { maxLength: 3 })
const ext = fc.record({
  md5: nstring,
  disposition: fc.option(fc.record({ type: atom, params }), { nil: null }),
  language: fc.option(fc.array(atom, { minLength: 1, maxLength: 3 }), { nil: null }),
  location: nstring,
})

export const body: fc.Arbitrary<BodyStructure> = fc.letrec<{ body: BodyStructure }>((tie) => ({
  body: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.record({
      kind: fc.constant('single' as const),
      type: fc.constantFrom('APPLICATION', 'IMAGE', 'audio'),
      subtype: atom,
      params,
      id: nstring,
      description: nstring,
      encoding: fc.constantFrom('7BIT', 'BASE64', 'x-uuencode'),
      size: num,
      lines: fc.constant(null),
      message: fc.constant(null),
      ext,
    }),
    fc.record({
      kind: fc.constant('single' as const),
      type: fc.constant('TEXT'),
      subtype: atom,
      params,
      id: nstring,
      description: nstring,
      encoding: fc.constant('QUOTED-PRINTABLE'),
      size: num,
      lines: num,
      message: fc.constant(null),
      ext,
    }),
    fc.record({
      kind: fc.constant('single' as const),
      type: fc.constant('MESSAGE'),
      subtype: fc.constantFrom('RFC822', 'GLOBAL'),
      params,
      id: nstring,
      description: nstring,
      encoding: fc.constant('7BIT'),
      size: num,
      lines: num,
      message: fc.record({ envelope, body: tie('body') }),
      ext,
    }),
    fc.record({
      kind: fc.constant('multipart' as const),
      parts: fc.array(tie('body'), { minLength: 1, maxLength: 3 }),
      subtype: atom,
      ext: fc.record({
        md5: fc.constant(null),
        disposition: ext.map((e) => e.disposition),
        language: ext.map((e) => e.language),
        location: nstring,
        params,
      }),
    }),
  ),
})).body

const section: fc.Arbitrary<Section> = fc.oneof(
  fc.record({ part: fc.array(nz, { maxLength: 3 }) }),
  fc.record({ part: fc.array(nz, { maxLength: 3 }), text: fc.constantFrom('HEADER' as const, 'TEXT' as const) }),
  fc.record({ part: fc.array(nz, { minLength: 1, maxLength: 3 }), text: fc.constant('MIME' as const) }),
  fc.record({
    part: fc.array(nz, { maxLength: 2 }),
    text: fc.constantFrom('HEADER.FIELDS' as const, 'HEADER.FIELDS.NOT' as const),
    fields: fc.array(
      atom.map((a) => a.toUpperCase()),
      { minLength: 1, maxLength: 3 },
    ),
  }),
)

const fetchItem: fc.Arbitrary<FetchResponseItem> = fc.oneof(
  fc.record({ item: fc.constant('UID' as const), uid: nz }),
  fc.record({ item: fc.constant('FLAGS' as const), flags: fc.array(flag, { maxLength: 4 }) }),
  fc.record({ item: fc.constant('INTERNALDATE' as const), date }),
  fc.record({ item: fc.constant('SAVEDATE' as const), date: fc.option(date, { nil: null }) }),
  fc.record({ item: fc.constant('RFC822.SIZE' as const), size: num }),
  fc.record({ item: fc.constant('ENVELOPE' as const), envelope }),
  fc.record({ item: fc.constantFrom('BODYSTRUCTURE' as const), body }),
  fc.record({ item: fc.constant('MODSEQ' as const), modseq }),
  fc.record({ item: fc.constantFrom('EMAILID' as const, 'THREADID' as const), id: fc.option(atom, { nil: null }) }),
  fc.record({ item: fc.constant('PREVIEW' as const), text: nstring }),
  fc.record({
    item: fc.constant('BINARY.SIZE' as const),
    section: fc.record({ part: fc.array(nz, { maxLength: 3 }) }),
    size: num,
  }),
  fc
    .record({
      item: fc.constantFrom('BODY[]' as const, 'BINARY[]' as const),
      section,
      origin: fc.option(num, { nil: null }),
      data: fc.option(bytes, { nil: null }),
    })
    .map((f) => ({
      ...f,
      section: f.item === 'BINARY[]' ? { part: f.section.part } : f.section,
      size: f.data?.length ?? 0,
    })),
  fc
    .record({ item: fc.constantFrom('RFC822' as const, 'RFC822.HEADER' as const, 'RFC822.TEXT' as const), data: bytes })
    .map((f) => ({ ...f, section: null, origin: null, size: f.data.length })),
)

const status = fc.constantFrom(...(['MESSAGES', 'UIDNEXT', 'UNSEEN', 'SIZE', 'HIGHESTMODSEQ', 'MAILBOXID'] as const))
const statusValue = (k: StatusItem) => (k === 'HIGHESTMODSEQ' ? modseq : k === 'MAILBOXID' ? atom : num)

const threadAt = (depth: number): fc.Arbitrary<ThreadResponseNode> =>
  fc.record({ uid: nz, children: depth ? fc.array(threadAt(depth - 1), { maxLength: 3 }) : fc.constant([]) })
const thread = threadAt(3)
const threadRoot = fc.oneof(
  thread,
  fc.array(thread, { minLength: 2, maxLength: 3 }).map((children) => ({ uid: null, children })),
)

const namespaces = fc.option(
  fc.array(fc.record({ prefix: mailbox, delimiter: fc.option(fc.constantFrom('/', '.'), { nil: null }) }), {
    minLength: 1,
    maxLength: 2,
  }),
  { nil: null },
)

export const response: fc.Arbitrary<Response> = fc.oneof(
  fc.record({
    type: fc.constant('tagged' as const),
    tag: atom,
    status: fc.constantFrom('OK' as const, 'NO' as const, 'BAD' as const),
    code: code,
    text,
  }),
  fc.record({ type: fc.constant('tagged' as const), tag: atom, status: fc.constant('OK' as const), text }),
  fc.record({
    type: fc.constant('status' as const),
    status: fc.constantFrom('OK' as const, 'BYE' as const, 'PREAUTH' as const),
    code,
    text,
  }),
  fc.record({ type: fc.constant('continue' as const), text }),
  fc.record({
    type: fc.constantFrom('CAPABILITY' as const, 'ENABLED' as const),
    capabilities: fc.array(atom, { maxLength: 4 }),
  }),
  fc.record({ type: fc.constant('FLAGS' as const), flags: fc.array(flag, { maxLength: 4 }) }),
  fc.record({
    type: fc.constantFrom('LIST' as const, 'LSUB' as const),
    data: fc.record(
      {
        attributes: fc.array(
          flag.map((f) => `\\${f.replace('\\', '')}`),
          { maxLength: 3 },
        ),
        delimiter: fc.option(fc.constantFrom('/', '.', '"', '\\'), { nil: null }),
        mailbox,
        childInfo: fc.constant(['SUBSCRIBED' as const]),
        oldName: mailbox,
      },
      { requiredKeys: ['attributes', 'delimiter', 'mailbox'] },
    ),
  }),
  fc.record({
    type: fc.constant('STATUS' as const),
    mailbox,
    items: fc
      .uniqueArray(status, { maxLength: 4 })
      .chain((keys) =>
        fc
          .tuple(...keys.map(statusValue))
          .map((vals) => new Map<StatusItem, number | bigint | string>(keys.map((k, i) => [k, vals[i] as number]))),
      ),
  }),
  fc.record({ type: fc.constantFrom('EXISTS' as const, 'RECENT' as const), count: num }),
  fc.record({ type: fc.constant('EXPUNGE' as const), seq: nz }),
  fc.record({ type: fc.constant('VANISHED' as const), earlier: fc.boolean(), uids: set }),
  fc.record({
    type: fc.constant('FETCH' as const),
    seq: nz,
    items: fc.array(fetchItem, { minLength: 1, maxLength: 4 }),
  }),
  fc.record(
    { type: fc.constantFrom('SEARCH' as const, 'SORT' as const), numbers: fc.array(nz, { maxLength: 5 }), modseq },
    { requiredKeys: ['type', 'numbers'] },
  ),
  fc.record({
    type: fc.constant('ESEARCH' as const),
    data: fc.record(
      {
        tag: fc.option(atom, { nil: null }),
        uid: fc.boolean(),
        mailbox: fc.record({ name: mailbox, uidValidity: nz }),
        min: nz,
        max: nz,
        count: num,
        all: set,
        modseq,
        partial: fc.record({ range: fc.tuple(nz, nz), set: fc.oneof(set, fc.constant('')) }),
        addTo: fc.array(fc.record({ position: num, set }), { minLength: 1, maxLength: 2 }),
        removeFrom: fc.array(fc.record({ position: num, set }), { minLength: 1, maxLength: 2 }),
      },
      { requiredKeys: ['tag', 'uid'] },
    ),
  }),
  fc.record({ type: fc.constant('THREAD' as const), threads: fc.array(threadRoot, { maxLength: 3 }) }),
  fc.record({ type: fc.constant('NAMESPACE' as const), personal: namespaces, other: namespaces, shared: namespaces }),
  fc.record({
    type: fc.constant('ID' as const),
    params: fc.option(
      fc
        .uniqueArray(fc.tuple(atom, nstring), { minLength: 1, maxLength: 3, selector: (p) => p[0] })
        .map((p) => new Map(p)),
      { nil: null },
    ),
  }),
  fc.record({
    type: fc.constant('QUOTA' as const),
    root: anyString,
    resources: fc.array(fc.record({ name: fc.constantFrom('STORAGE', 'MESSAGE'), usage: num, limit: num }), {
      minLength: 1,
      maxLength: 2,
    }),
  }),
  fc.record({ type: fc.constant('QUOTAROOT' as const), mailbox, roots: fc.array(anyString, { maxLength: 2 }) }),
  fc.record({
    type: fc.constant('ACL' as const),
    mailbox,
    entries: fc.array(fc.record({ identifier: anyString, rights: atom }), { maxLength: 2 }),
  }),
  fc.record({
    type: fc.constant('LISTRIGHTS' as const),
    mailbox,
    identifier: anyString,
    required: fc.oneof(atom, fc.constant('')),
    optional: fc.array(atom, { maxLength: 2 }),
  }),
  fc.record({ type: fc.constant('MYRIGHTS' as const), mailbox, rights: atom }),
  fc.record({
    type: fc.constant('METADATA' as const),
    mailbox,
    entries: fc.array(
      atom.map((a) => `/private/${a}`),
      { minLength: 1, maxLength: 2 },
    ),
  }),
  fc.record({
    type: fc.constant('METADATA' as const),
    mailbox,
    entries: fc.array(fc.record({ name: atom.map((a) => `/shared/${a}`), value: fc.option(bytes, { nil: null }) }), {
      minLength: 1,
      maxLength: 2,
    }),
  }),
  fc.record({ type: fc.constant('GENURLAUTH' as const), urls: fc.array(anyString, { minLength: 1, maxLength: 2 }) }),
  fc.record({
    type: fc.constant('URLFETCH' as const),
    results: fc.array(fc.record({ url: anyString, data: fc.option(bytes, { nil: null }) }), {
      minLength: 1,
      maxLength: 2,
    }),
  }),
  fc.record({
    type: fc.constant('UIDBATCHES' as const),
    tag: atom,
    batches: fc.array(fc.tuple(nz, nz), { maxLength: 3 }),
  }),
  fc.record({
    type: fc.constant('XAPPLEPUSHSERVICE' as const),
    params: fc.uniqueArray(fc.tuple(atom, anyString), { maxLength: 2, selector: (p) => p[0] }).map((p) => new Map(p)),
  }),
  fc.record({ type: fc.constant('JMAPACCESS' as const), url: anyString }),
)
