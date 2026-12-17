import assert from 'node:assert/strict'
import { type MimePart, type MimeTree, messageIndexer } from '@haraka/message-index'
import type { Started } from './support.ts'

export const fold = (s: string) => (s.match(/.{1,76}/g) ?? []).join('\r\n')
export const BINARY = Buffer.from(Array.from({ length: 700 }, (_, i) => (i * 37) % 256))
export const HTML = '<html><body><p>Caf\u00e9</p></body></html>\r\n'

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
export async function deliver(
  s: Pick<Started, 'server'>,
  message: string,
  ip = '192.0.2.24',
  from = 'a@sender.test',
): Promise<string> {
  const c = s.server.inject('mx', { ip, port: 1 })
  await c.read()
  const replies: string[] = []
  for (const line of ['EHLO c.test', `MAIL FROM:<${from}>`, 'RCPT TO:<x@example.com>', 'DATA']) {
    c.write(`${line}\r\n`)
    replies.push((await c.read()).toString())
  }
  c.write(`${message.replace(/^\./gm, '..')}.\r\n`)
  replies.push((await c.read()).toString())
  await c.end()
  return replies.at(-1) as string
}
