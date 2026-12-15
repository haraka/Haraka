import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { parseUrlauth } from '../../src/imap/index.ts'
import { startImap, type TestServer } from './support/fixtures.ts'

const last = (lines: string[]) => lines.at(-1) as string

async function login(server: TestServer, user = 'alice'): Promise<RawImap> {
  const c = new RawImap(server.port)
  await c.greeting
  await c.run(`LOGIN ${user} pw`)
  return c
}

describe('IMAP security hardening', () => {
  let server: TestServer
  let client: RawImap

  before(async () => {
    server = await startImap({ settings: { loginRequiresTls: false, appendLimit: 1024 } })
    client = await login(server)
    await client.run('APPEND INBOX', `From: a@example.com\r\nSubject: s\r\n\r\n${'x'.repeat(600)}\r\n`)
  })

  after(async () => {
    client.close()
    await server.close()
  })

  it('answers SETMETADATA with more entries than fit on the call stack as too many', async () => {
    // under the 64 KiB line limit: 64 lines of 2,500 entries, each line ending in a non-synchronising literal
    const line = (n: number) => Array.from({ length: 2500 }, (_, i) => `/private/e${n}x${i} "v"`).join(' ')
    const entries = Array.from({ length: 64 }, (_, n) => `${line(n)} /private/v${n} {1+}\r\nv`).join(' ')
    assert.match(last(await client.run(`SETMETADATA "" (${entries})`)), /NO \[METADATA TOOMANY\]/)
  })

  it('refuses SETMETADATA and hides GETMETADATA for server-internal /private/vendor/haraka/* keys', async () => {
    // Seed an internal key directly in the store (simulating JMAP Identity / Sieve / URLAUTH key)
    const st = await server.store.open('alice' as AccountId)
    try {
      const inbox = (await st.mailboxes()).find((m) => m.name === 'INBOX')
      assert.ok(inbox)
      await st.setMetadata(null, [
        {
          name: '/private/vendor/haraka/jmap/identity/i1',
          value: new TextEncoder().encode('{"email":"alice@example.com"}'),
        },
      ])
      await st.setMetadata(inbox.id, [
        { name: '/private/vendor/haraka/urlauth-key', value: new Uint8Array([1, 2, 3, 4]) },
      ])
    } finally {
      await st.close()
    }

    // SETMETADATA must refuse writing/deleting any /private/vendor/haraka/* entry (case-insensitive)
    assert.match(
      last(await client.run('SETMETADATA INBOX (/private/vendor/haraka/urlauth-key "0000000000000000")')),
      /NO/,
    )
    assert.match(last(await client.run('SETMETADATA "" (/PRIVATE/VENDOR/HARAKA/jmap/identity/forged "{}")')), /NO/)
    assert.match(last(await client.run('SETMETADATA "" (/private/vendor/haraka/sieve/active "evil")')), /NO/)

    // GETMETADATA must hide all /private/vendor/haraka/* entries (both mailbox and server)
    const mbMeta = await client.run('GETMETADATA (DEPTH infinity) INBOX (/private)')
    assert.equal(
      mbMeta.some((l) => l.includes('urlauth-key')),
      false,
    )
    const srvMeta = await client.run('GETMETADATA (DEPTH infinity) "" (/private)')
    assert.equal(
      srvMeta.some((l) => l.includes('haraka')),
      false,
    )
    const directMeta = await client.run('GETMETADATA "" (/private/vendor/haraka/jmap/identity/i1)')
    assert.equal(
      directMeta.some((l) => l.includes('alice@example.com')),
      false,
    )
  })

  it('aborts CATENATE mid-stream once total bytes exceed appendLimit and handles malformed percent-encoding', async () => {
    await client.run('SELECT INBOX')
    // Three copies of a 600-byte message = 1800 bytes > 1024 appendLimit
    const tooBig = await client.run(
      'APPEND INBOX CATENATE (URL "/INBOX/;UID=1" URL "/INBOX/;UID=1" URL "/INBOX/;UID=1")',
    )
    assert.match(last(tooBig), /NO \[TOOBIG\]/)

    // Malformed percent-encoding in CATENATE URL returns BADURL, not SERVERBUG
    const badPct = await client.run('APPEND INBOX CATENATE (URL "/INBOX%ZZ/;UID=1")')
    assert.match(last(badPct), /NO \[BADURL/)
    assert.doesNotMatch(last(badPct), /SERVERBUG/)
  })

  it('returns null from parseUrlauth on malformed percent-encoding in SECTION or EXPIRE instead of throwing', () => {
    assert.equal(parseUrlauth('imap://alice@example.com/INBOX/;UID=1/;SECTION=%E0%A4%A;URLAUTH=authuser'), null)
    assert.equal(parseUrlauth('imap://alice@example.com/INBOX/;UID=1;EXPIRE=%E0%A4%A;URLAUTH=authuser'), null)
  })
})

describe('IMAP METADATA limits (RFC 5464 §4.3)', () => {
  let server: TestServer
  let client: RawImap
  before(async () => {
    server = await startImap()
    client = await login(server)
  })
  after(async () => {
    client.close()
    await server.close()
  })

  it('refuses a value over MAXSIZE', async () => {
    const big = 'v'.repeat(64 * 1024 + 1)
    const r = await client.run(`SETMETADATA INBOX (/private/big {${big.length}+}\r\n${big})`)
    assert.match(last(r), /NO \[METADATA MAXSIZE 65536\]/)
    assert.match(last(await client.run(`SETMETADATA INBOX (/private/ok {10}\r\n${'v'.repeat(10)})`)), /OK/)
  })

  it('refuses entries past the per-mailbox count, and counts deletions', async () => {
    const entries = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => `/shared/e${from + i} "x"`).join(' ')
    assert.match(last(await client.run(`SETMETADATA "" (${entries(0, 255)})`)), /OK/)
    assert.match(last(await client.run('SETMETADATA "" (/shared/e0 "again")')), /OK/)
    assert.match(last(await client.run(`SETMETADATA "" (${entries(255, 2)})`)), /NO \[METADATA TOOMANY\]/)
    assert.match(last(await client.run('SETMETADATA "" (/shared/e1 NIL /shared/e255 "y")')), /OK/)
  })
})
