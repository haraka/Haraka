import assert from 'node:assert/strict'
import net from 'node:net'
import { describe, it } from 'node:test'
import { bounded } from '@haraka/testing'
import { main, searchIndexFor } from '../../../../../conformance/search/imap-server.ts'

/** A minimal IMAP client: sends a line and collects until the tagged reply or a continuation. */
function client(port: number) {
  const socket = net.connect(port, '127.0.0.1')
  let buffer = ''
  let waiter: (() => void) | null = null
  socket.setEncoding('utf8')
  socket.on('data', (d) => {
    buffer += d
    waiter?.()
  })
  const until = (done: (b: string) => boolean, what: string) =>
    bounded(
      new Promise<string>((resolve) => {
        const check = () => {
          if (!done(buffer)) return
          const out = buffer
          buffer = ''
          waiter = null
          resolve(out)
        }
        waiter = check
        check()
      }),
      what,
    )
  return {
    greeting: () => until((b) => b.includes('\r\n'), 'the greeting'),
    async send(line: string, tag: string) {
      socket.write(`${line}\r\n`)
      return until(
        (b) => b.includes(`\r\n${tag} `) || b.startsWith(`${tag} `) || /^\+ /m.test(b),
        `the reply to ${tag}`,
      )
    },
    close: () => socket.destroy(),
  }
}

describe('IMAP server under test with a SearchIndex', () => {
  it('answers SEARCH through the index, before and after it caught up', async () => {
    const lines: string[] = []
    const out = {
      write(s: string) {
        lines.push(s)
        return true
      },
    }
    const close = await main(['--search', 'fts5'], out)
    const ready = lines.join('')
    try {
      const { imapPort } = JSON.parse(ready) as { imapPort: number }
      const c = client(imapPort)
      await c.greeting()
      assert.match(await c.send('a LOGIN imaptest pass', 'a'), /a OK/)
      const msg = 'From: x@example.com\r\nSubject: =?UTF-8?Q?Gr=C3=BC=C3=9Fe?=\r\n\r\nthe needle in the haystack\r\n'
      assert.match(await c.send(`b APPEND INBOX {${Buffer.byteLength(msg)}}`, 'b'), /^\+ /m)
      assert.match(await c.send(msg, 'b'), /b OK/)
      assert.match(await c.send('c SELECT INBOX', 'c'), /c OK/)
      assert.match(await c.send('d SEARCH BODY NEEDLE', 'd'), /\* SEARCH 1\r\n/)
      await new Promise((r) => setTimeout(r, 50))
      assert.match(await c.send('e SEARCH BODY haystack', 'e'), /\* SEARCH 1\r\n/)
      assert.match(await c.send('f SEARCH BODY nothing', 'f'), /\* SEARCH\r\n/)
      c.close()
    } finally {
      await close()
    }
  })

  it('knows its index names', async () => {
    assert.equal(searchIndexFor('none', '/tmp/x'), undefined)
    const p = searchIndexFor('fts5-process', '/tmp/x')
    assert.equal(p?.name, 'fts5')
    await p?.close()
    assert.throws(() => searchIndexFor('nope', '/tmp/x'), /unknown search index/)
  })
})
