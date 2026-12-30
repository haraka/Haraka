import fs from 'node:fs'
import path from 'node:path'
import { crc32, deflateRawSync, gzipSync } from 'node:zlib'

export const FIXTURES = path.join(import.meta.dirname, 'fixtures')

export const xmlFixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURES, 'xml', `${name}.xml`))

export const xmlFixtureNames = (): string[] =>
  fs
    .readdirSync(path.join(FIXTURES, 'xml'))
    .filter((f) => f.endsWith('.xml'))
    .map((f) => f.slice(0, -4))
    .sort()

/** A zip with the given entries (stored or deflated), as an archiver would write it. */
export function zip(entries: readonly { name: string; data: Uint8Array; stored?: boolean }[]): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name)
    const data = Buffer.from(e.data)
    const body = e.stored ? data : deflateRawSync(data)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(e.stored ? 0 : 8, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const head = Buffer.alloc(46)
    head.writeUInt32LE(0x02014b50, 0)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(20, 6)
    head.writeUInt16LE(e.stored ? 0 : 8, 10)
    head.writeUInt32LE(crc, 16)
    head.writeUInt32LE(body.length, 20)
    head.writeUInt32LE(data.length, 24)
    head.writeUInt16LE(name.length, 28)
    head.writeUInt32LE(offset, 42)
    locals.push(local, name, body)
    central.push(head, name)
    offset += local.length + name.length + body.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

const base64 = (b: Uint8Array) =>
  Buffer.from(b)
    .toString('base64')
    .replace(/(.{76})(?=.)/g, '$1\r\n')

export interface Attachment {
  readonly type: string
  readonly filename?: string
  readonly data: Uint8Array
}

/** A report mail in the shapes the big reporters send: text, then one attachment. */
export function reportMail(
  attachment: Attachment | null,
  o: { subject?: string; text?: boolean; html?: boolean } = {},
): Buffer {
  const boundary = 'dmarc-test-boundary'
  const subject = o.subject ?? 'Report Domain: example.com Submitter: reporter.example.net Report-ID: <rpt-1>'
  const parts: string[] = []
  if (o.text !== false)
    parts.push('Content-Type: text/plain; charset=utf-8\r\n\r\nThis is an aggregate DMARC report.\r\n')
  if (o.html) parts.push('Content-Type: text/html; charset=utf-8\r\n\r\n<p>report</p>\r\n')
  if (attachment) {
    const name = attachment.filename ? `; name="${attachment.filename}"` : ''
    const disposition = attachment.filename
      ? `Content-Disposition: attachment; filename="${attachment.filename}"\r\n`
      : ''
    parts.push(
      `Content-Type: ${attachment.type}${name}\r\nContent-Transfer-Encoding: base64\r\n${disposition}\r\n${base64(attachment.data)}\r\n`,
    )
  }
  return Buffer.from(
    [
      'From: noreply-dmarc@reporter.example.net',
      'To: dmarc@example.com',
      `Subject: ${subject}`,
      'Message-ID: <rpt-1@reporter.example.net>',
      'Date: Wed, 31 Dec 2026 01:00:00 +0000',
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      ...parts.map((p) => `--${boundary}\r\n${p}`),
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  )
}

export const gzipMail = (xml: Uint8Array, o: Parameters<typeof reportMail>[1] = {}) =>
  reportMail(
    {
      type: 'application/gzip',
      filename: 'reporter.example.net!example.com!1767139200!1767225599.xml.gz',
      data: gzipSync(xml),
    },
    o,
  )

export const zipMail = (xml: Uint8Array, o: Parameters<typeof reportMail>[1] = {}) =>
  reportMail(
    {
      type: 'application/zip',
      filename: 'reporter.example.net!example.com!1767139200!1767225599.zip',
      data: zip([{ name: 'report.xml', data: xml }]),
    },
    o,
  )

/** Every `.eml` in `dir` (none when it does not exist), by file name. */
export function emlFiles(dir: string | undefined): { name: string; raw: Buffer }[] {
  if (!dir || !fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.eml'))
    .sort()
    .map((name) => ({ name, raw: fs.readFileSync(path.join(dir, name)) }))
}
