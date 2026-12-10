import type { BlobId } from '@haraka/core'
import type { EnvelopeAddress, IndexBuilder, MessageIndex, MessageIndexer, MimePart } from '@haraka/message-index'

/**
 * A small stand-in for @haraka/message-index's indexer (built in parallel): one text part, header fields
 * unfolded, addresses split naively. Enough for the store's search, sort and thread paths to have real keys.
 */
export function fixtureIndexer(): Pick<MessageIndexer, 'builder'> {
  return { builder: () => fixtureBuilder() }
}

const baseSubject = (s: string) => {
  let out = s.trim()
  for (let prev = ''; prev !== out; ) {
    prev = out
    out = out.replace(/^(re|fwd?)(\[\d+\])?:\s*/i, '').trim()
  }
  return out.toLowerCase()
}

const address = (value: string): EnvelopeAddress[] =>
  value
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean)
    .map((a) => {
      const addr = /<([^>]*)>/.exec(a)?.[1] ?? a
      const [mailbox = '', host = ''] = addr.split('@')
      const name = a.includes('<') ? a.slice(0, a.indexOf('<')).trim().replace(/^"|"$/g, '') || null : null
      return { name, adl: null, mailbox, host }
    })

const ids = (v: string | undefined) => (v ? [...v.matchAll(/<[^>]+>/g)].map((m) => m[0]) : [])

function part(section: string, header: [number, number], body: [number, number], lines: number): MimePart {
  return {
    section,
    header: { start: header[0], end: header[1] },
    body: { start: body[0], end: body[1] },
    contentType: { type: 'text', subtype: 'plain', params: { charset: 'us-ascii' } },
    transferEncoding: '7bit',
    disposition: null,
    id: null,
    description: null,
    language: null,
    location: null,
    md5: null,
    size: body[1] - body[0],
    lines,
    children: [],
    message: null,
    problems: [],
  }
}

export function buildFixtureIndex(bytes: Uint8Array, blob: BlobId, internalDate: number): MessageIndex {
  const text = Buffer.from(bytes).toString('latin1')
  const sep = /\r?\n\r?\n/.exec(text)
  const headerEnd = sep ? sep.index + sep[0].length : text.length
  const headerText = text.slice(0, sep ? sep.index : text.length)
  const body = text.slice(headerEnd)
  const headers = headerText
    .replace(/\r?\n[ \t]+/g, ' ')
    .split(/\r?\n/)
    .filter((l) => l.includes(':'))
    .map((l) => ({ name: l.slice(0, l.indexOf(':')).trim(), value: l.slice(l.indexOf(':') + 1).trim() }))
  const get = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value
  const subject = get('subject') ?? ''
  const dateHeader = get('date')
  const parsed = dateHeader ? Date.parse(dateHeader) : Number.NaN
  const date = Number.isNaN(parsed) ? internalDate : parsed
  const from = address(get('from') ?? '')
  const to = address(get('to') ?? '')
  const cc = address(get('cc') ?? '')
  const first = (a: EnvelopeAddress[]) => (a[0] ? `${a[0].mailbox}@${a[0].host}`.toLowerCase() : '')
  const display = (a: EnvelopeAddress[]) => (a[0]?.name ?? first(a)).toLowerCase()
  const lines = body.split('\n').length - (body.endsWith('\n') ? 1 : 0)
  const root = part('', [0, headerEnd], [headerEnd, bytes.length], lines)
  const references = ids(get('references'))
  return {
    version: 1,
    blob,
    size: bytes.length,
    header: { start: 0, end: headerEnd },
    root,
    envelope: {
      date: dateHeader ?? null,
      subject: get('subject') ?? null,
      from: from.length ? from : null,
      sender: from.length ? from : null,
      replyTo: from.length ? from : null,
      to: to.length ? to : null,
      cc: cc.length ? cc : null,
      bcc: null,
      inReplyTo: get('in-reply-to') ?? null,
      messageId: get('message-id') ?? null,
    },
    bodyStructure: {
      kind: 'single',
      type: 'text',
      subtype: 'plain',
      params: [['charset', 'us-ascii']],
      id: null,
      description: null,
      encoding: '7bit',
      size: root.size,
      lines,
      message: null,
      ext: { md5: null, disposition: null, language: null, location: null },
    },
    jmap: {
      bodyStructure: {
        partId: '1',
        blobId: null,
        size: root.size,
        headers,
        name: null,
        type: 'text/plain',
        charset: 'us-ascii',
        disposition: null,
        cid: null,
        language: null,
        location: null,
        subParts: null,
      },
      textBody: ['1'],
      htmlBody: ['1'],
      attachments: [],
    },
    preview: body.trim().slice(0, 256) || null,
    hasAttachment: false,
    charsets: ['us-ascii'],
    sort: {
      arrival: internalDate,
      cc: first(cc),
      date,
      from: first(from),
      size: bytes.length,
      subject: baseSubject(subject),
      to: first(to),
      displayFrom: display(from),
      displayTo: display(to),
    },
    thread: {
      messageId: ids(get('message-id'))[0] ?? null,
      inReplyTo: ids(get('in-reply-to'))[0] ?? null,
      references,
      baseSubject: baseSubject(subject),
      isReply: /^\s*(re|fwd?)(\[\d+\])?:/i.test(subject),
      date,
    },
    text: {
      subject,
      from: get('from') ?? '',
      to: get('to') ?? '',
      cc: get('cc') ?? '',
      bcc: get('bcc') ?? '',
      headers,
      body,
      attachmentNames: [],
      languages: [],
      truncated: false,
    },
    damaged: false,
  }
}

function fixtureBuilder(): IndexBuilder {
  const chunks: Uint8Array[] = []
  return {
    push: (chunk) => void chunks.push(chunk),
    end: (meta) => buildFixtureIndex(Buffer.concat(chunks), meta.blob, meta.internalDate),
  }
}
