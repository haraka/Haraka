import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { type MimePart, type MimeTree, messageIndexer } from '@haraka/message-index'
import { type BodyPartInfo, definePlugin } from 'haraka'
import { filterBody } from '../src/smtp/body-filter.ts'
import { BodyBudget, MessageBody } from '../src/smtp/body.ts'
import { type Started, start } from './support.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-body-filter-test-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const fold = (s: string) => (s.match(/.{1,76}/g) ?? []).join('\r\n')
const BINARY = Buffer.from(Array.from({ length: 700 }, (_, i) => (i * 37) % 256))
const HTML = '<html><body><p>Caf\u00e9</p></body></html>\r\n'

/** multipart/mixed: an alternative (QP text, base64 HTML), two attachments, and a forwarded message in a nested mixed. */
export const MESSAGE = [
  'From: a@sender.test',
  'To: x@example.com',
  'Subject: filters',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="mix"',
  '',
  '--mix',
  'Content-Type: multipart/alternative; boundary="alt"',
  '',
  '--alt',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Caf=C3=A9 au lait',
  '--alt',
  'Content-Type: text/html; charset=utf-8',
  'Content-Transfer-Encoding: base64',
  '',
  fold(Buffer.from(HTML).toString('base64')),
  '--alt--',
  '',
  '--mix',
  'Content-Type: application/octet-stream; name="a.bin"',
  'Content-Transfer-Encoding: base64',
  'Content-Disposition: attachment; filename="a.bin"',
  '',
  fold(BINARY.toString('base64')),
  '--mix',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Disposition: attachment; filename="notes.txt"',
  '',
  'attached notes',
  '--mix',
  'Content-Type: multipart/mixed; boundary="inner"',
  '',
  '--inner',
  'Content-Type: message/rfc822',
  '',
  'From: b@forward.test',
  'Subject: fwd',
  'Content-Type: text/plain',
  '',
  'forwarded body',
  '--inner--',
  '',
  '--mix--',
  '',
].join('\r\n')

export async function treeOf(bytes: Uint8Array): Promise<MimeTree> {
  const b = Buffer.from(bytes)
  return messageIndexer.tree(
    (r) =>
      new ReadableStream({
        start(c) {
          c.enqueue(b.subarray(r.start, r.end))
          c.close()
        },
      }),
    b.length,
  )
}

export function partAt(tree: MimeTree, section: string): MimePart {
  const find = (p: MimePart): MimePart | undefined =>
    p.section === section ? p : (p.children.map(find).find(Boolean) ?? (p.message ? find(p.message) : undefined))
  const found = find(tree.root)
  assert.ok(found, `no part ${section}`)
  return found
}

export async function decoded(tree: MimeTree, section: string): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const c of tree.decoded(partAt(tree, section))) chunks.push(c)
  return Buffer.concat(chunks).toString()
}

export const rawPart = (bytes: Uint8Array, tree: MimeTree, section: string): string => {
  const { body } = partAt(tree, section)
  return Buffer.from(bytes).subarray(body.start, body.end).toString('latin1')
}

/** The reply after DATA in one session through `inject`; `message` ends with CRLF. */
export async function deliver(s: Started, message: string, ip = '192.0.2.24'): Promise<string> {
  const c = s.server.inject('mx', { ip, port: 1 })
  await c.read()
  const replies: string[] = []
  for (const line of ['EHLO c.test', 'MAIL FROM:<a@sender.test>', 'RCPT TO:<x@example.com>', 'DATA']) {
    c.write(`${line}\r\n`)
    replies.push((await c.read()).toString())
  }
  c.write(`${message.replace(/^\./gm, '..')}.\r\n`)
  replies.push((await c.read()).toString())
  await c.end()
  return replies.at(-1) as string
}

describe('body_filter (native hook)', () => {
  let s: Started
  const seen: BodyPartInfo[] = []
  let stored = Buffer.alloc(0)
  let mode: 'footer' | 'same' | 'huge' | 'crash' = 'footer'
  before(async () => {
    const filter = definePlugin({
      name: 'filter',
      hooks: {
        body_filter(_ctx, bytes, part) {
          seen.push(part)
          if (mode === 'same') return Buffer.from(bytes)
          if (mode === 'huge') return Buffer.alloc(5000, 0x61)
          if (mode === 'crash') throw new Error('filter crashed')
          const text = Buffer.from(bytes).toString()
          if (part.contentType === 'text/plain') return Buffer.from(`${text}\r\n-- \r\nfooter \u00e9`)
          if (part.contentType === 'text/html') return Buffer.from(text.replace('</body>', '<p>footer</p></body>'))
        },
        async queue(ctx) {
          stored = Buffer.from(await (ctx.txn.body as MessageBody).bytes())
          return { id: 'kept' }
        },
      },
    })
    s = await start({ smtp: { main: { max_message_bytes: 4000 } }, plugins: ['filter'] }, { plugins: [filter] })
  })
  after(() => s.stop())

  it('rewrites the text parts it changes, re-encoded in their own transfer encoding', async () => {
    mode = 'footer'
    seen.length = 0
    assert.match(await deliver(s, MESSAGE), /^250 /)
    assert.deepEqual(
      seen.map((p) => [p.part, p.contentType, p.charset, p.transferEncoding, p.disposition]),
      [
        ['1.1', 'text/plain', 'utf-8', 'quoted-printable', null],
        ['1.2', 'text/html', 'utf-8', 'base64', null],
        ['4.1', 'message/rfc822', null, '7bit', null],
      ],
      'attachments never reach the hook',
    )
    const sent = Buffer.from(MESSAGE)
    const [before, now] = [await treeOf(sent), await treeOf(stored)]
    assert.equal(await decoded(now, '1.1'), 'Caf\u00e9 au lait\r\n-- \r\nfooter \u00e9')
    assert.equal(rawPart(stored, now, '1.1'), 'Caf=C3=A9 au lait\r\n=2D-=20\r\nfooter =C3=A9')
    assert.equal(await decoded(now, '1.2'), HTML.replace('</body>', '<p>footer</p></body>'))
    assert.ok(
      rawPart(stored, now, '1.2')
        .split('\r\n')
        .every((l) => /^[A-Za-z0-9+/=]{1,76}$/.test(l)),
      'base64 folded at 76',
    )
    for (const section of ['2', '3', '4.1'])
      assert.equal(rawPart(stored, now, section), rawPart(sent, before, section), `part ${section} byte for byte`)
    assert.equal(partAt(now, '1.1').transferEncoding, 'quoted-printable')
    assert.equal(partAt(now, '1.2').contentType.params.charset, 'utf-8')
  })

  it('stores the message as received when no part changed', async () => {
    mode = 'same'
    assert.match(await deliver(s, MESSAGE), /^250 /)
    const at = stored.indexOf('\r\n\r\n') + 4
    assert.equal(stored.subarray(at).toString(), MESSAGE.slice(MESSAGE.indexOf('\r\n\r\n') + 4))
  })

  it('keeps the message as received when the filters would take it past max_message_bytes', async () => {
    mode = 'huge'
    assert.match(await deliver(s, MESSAGE), /^250 /)
    assert.equal(
      stored.subarray(stored.indexOf('\r\n\r\n') + 4).toString(),
      MESSAGE.slice(MESSAGE.indexOf('\r\n\r\n') + 4),
    )
    assert.match(s.log.text(), /body filters would make the message over 4000 bytes: kept as received/)
  })
  it('answers a crashing filter with a tempfail', async () => {
    mode = 'crash'
    assert.match(await deliver(s, MESSAGE), /^451 /)
  })
})

describe('filterBody', () => {
  const body = async (message: string, spool = { after: -1, dir: '' }) => {
    const b = new MessageBody(undefined, spool)
    b.push(Buffer.from(message))
    await b.end()
    return b
  }

  it('decodes no part none of the filters wants', async () => {
    const b = await body(MESSAGE)
    const got: string[] = []
    const outcome = await filterBody(b, {
      maxBytes: 0,
      filters: (part) => {
        got.push(part.part)
        return null
      },
    })
    assert.equal(outcome, 'unchanged')
    assert.deepEqual(got, ['1.1', '1.2', '4.1'])
  })

  it('rewrites a single-part 7bit message, line endings made CRLF, and a spooled one', async () => {
    for (const spool of [
      { after: -1, dir: '' },
      { after: 0, dir: tmp },
    ]) {
      const b = await body('Subject: one\r\n\r\nline one\r\nline two\r\n', spool)
      b.headers.add('X-Edited', 'yes')
      const outcome = await filterBody(b, {
        maxBytes: 0,
        filters: () => async (bytes) => Buffer.concat([bytes, Buffer.from('added\nthere\n')]),
      })
      assert.equal(outcome, 'rewritten')
      assert.equal(b.spooled, spool.after === 0)
      assert.equal(
        Buffer.from(await b.bytes()).toString(),
        'Subject: one\r\nX-Edited: yes\r\n\r\nline one\r\nline two\r\nadded\r\nthere\r\n',
      )
      assert.equal((await b.mime()).root.body.end, b.size, 'the MIME tree is of the new bytes')
      await b.dispose()
    }
  })

  it('keeps the message when the rewrite is over maxBytes at its end, or finds no room', async () => {
    const b = await body(MESSAGE)
    const add = (part: BodyPartInfo) =>
      part.part === '1.1' ? async (bytes: Uint8Array) => Buffer.concat([bytes, Buffer.from('0123456789')]) : null
    assert.equal(await filterBody(b, { maxBytes: MESSAGE.length + 5, filters: add }), 'too-large')
    assert.equal(await filterBody(b, { maxBytes: MESSAGE.length + 10, filters: add }), 'rewritten')
    const full = new MessageBody(undefined, { after: -1, dir: '' }, new BodyBudget(MESSAGE.length + 100))
    full.push(Buffer.from(MESSAGE))
    await full.end()
    assert.equal(await filterBody(full, { maxBytes: 0, filters: add }), 'no-room')
    assert.equal(Buffer.from(await full.bytes()).toString(), MESSAGE)
  })

  it('writes a binary part as returned, and an empty base64 part without a line break', async () => {
    const mixed = (cte: string, content: string) =>
      `Content-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: ${cte}\r\n\r\n${content}\r\n--b--\r\n`
    const b = await body(mixed('binary', 'old'))
    await filterBody(b, { maxBytes: 0, filters: () => async () => Buffer.from('a\nb') })
    assert.equal(Buffer.from(await b.bytes()).toString(), mixed('binary', 'a\nb'))
    const empty = await body(mixed('base64', ''))
    await filterBody(empty, { maxBytes: 0, filters: () => async () => Buffer.from('hi') })
    assert.equal(Buffer.from(await empty.bytes()).toString(), mixed('base64', 'aGk='))
  })

  it('folds base64 and keeps the line break of a part that ends the message', async () => {
    const b = await body('Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\naGVsbG8=\r\n')
    await filterBody(b, { maxBytes: 0, filters: () => async () => Buffer.alloc(100, 0x41) })
    const out = Buffer.from(await b.bytes()).toString()
    assert.equal(out.slice(out.indexOf('\r\n\r\n') + 4), `${fold(`${'QUFB'.repeat(33)}QQ==`)}\r\n`)
  })
})
