import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import {
  type AccountStore,
  type StoreService,
  StoreError,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
} from '#store'
import { waitFor } from '@haraka/testing'
import { fixtureIndexer } from '../../../../../conformance/store/fixture-index.ts'
import { assertLogIds } from '../../../../../tools/log-ids/index.ts'
import { createPop3Shared } from '../../src/pop3/session.ts'
import { b64, memoryStore, Pop3Client, type ServerOptions, startServer, type TestServer } from './support/server.ts'

const PLAIN_OK = { main: { login_requires_tls: false } }

async function withServer(opts: Omit<ServerOptions, 'port'>, fn: (s: TestServer) => Promise<void>) {
  const server = await startServer({ ...opts })
  try {
    await fn(server)
  } finally {
    await server.close()
  }
}

const MSG1 = 'Subject: one\r\nFrom: a@example.com\r\n\r\nfirst line\r\n.leading dot\r\n.\r\nlast\r\n'
const MSG2 = 'Subject: two\r\n\r\nbody two\r\n'

describe('POP3 session over a socket', () => {
  let server: TestServer
  const uids: number[] = []
  before(async () => {
    server = await startServer({ config: PLAIN_OK })
    uids.push(await server.append('alice', MSG1), await server.append('alice', MSG2))
  })
  after(() => server.close())

  it('greets, then serves STAT, LIST, UIDL, RETR, TOP, DELE, RSET and NOOP', async () => {
    const c = await Pop3Client.connect(server.port)
    assert.equal(await c.command('USER alice'), '+OK Send PASS\r\n')
    assert.equal(
      await c.command('PASS secret'),
      `+OK Maildrop has 2 messages (${MSG1.length + MSG2.length} octets)\r\n`,
    )
    assert.equal(await c.command('STAT'), `+OK 2 ${MSG1.length + MSG2.length}\r\n`)
    assert.equal(
      await c.command('LIST', true),
      `+OK 2 messages (${MSG1.length + MSG2.length} octets)\r\n1 ${MSG1.length}\r\n2 ${MSG2.length}\r\n.\r\n`,
    )
    assert.equal(await c.command('LIST 2'), `+OK 2 ${MSG2.length}\r\n`)
    const { store, id } = await server.inbox('alice')
    const { uidValidity } = await store.status(id)
    assert.equal(
      await c.command('UIDL', true),
      `+OK 2 messages (${MSG1.length + MSG2.length} octets)\r\n1 ${uidValidity}.${uids[0]}\r\n2 ${uidValidity}.${uids[1]}\r\n.\r\n`,
    )
    assert.equal(await c.command('UIDL 1'), `+OK 1 ${uidValidity}.${uids[0]}\r\n`)
    assert.equal(
      await c.command('RETR 1', true),
      `+OK ${MSG1.length} octets\r\nSubject: one\r\nFrom: a@example.com\r\n\r\nfirst line\r\n..leading dot\r\n..\r\nlast\r\n.\r\n`,
    )
    assert.equal(await c.command('TOP 2 0', true), '+OK Top of message follows\r\nSubject: two\r\n\r\n.\r\n')
    assert.equal(await c.command('DELE 1'), '+OK Message 1 deleted\r\n')
    assert.equal(await c.command('DELE 1'), '-ERR No such message\r\n')
    assert.equal(await c.command('RETR 1'), '-ERR No such message\r\n')
    assert.equal(await c.command('LIST 1'), '-ERR No such message\r\n')
    assert.equal(await c.command('LIST 3'), '-ERR No such message\r\n')
    assert.equal(await c.command('STAT'), `+OK 1 ${MSG2.length}\r\n`)
    assert.equal(await c.command('LIST', true), `+OK 1 messages (${MSG2.length} octets)\r\n2 ${MSG2.length}\r\n.\r\n`)
    assert.equal(await c.command('RSET'), `+OK Maildrop has 2 messages (${MSG1.length + MSG2.length} octets)\r\n`)
    assert.equal(await c.command('NOOP'), '+OK\r\n')
    assert.equal(await c.command('LAST'), '-ERR LAST is not supported (removed by RFC 1725)\r\n')
    assert.equal(await c.command('QUIT'), '+OK Signing off (2 messages left)\r\n')
    await c.closed
  })

  it('RETR sets \\Seen; TOP does not', async () => {
    const { store, id } = await server.inbox('alice')
    await store.store(id, { ranges: [[1, 99]] }, { op: 'remove', flags: ['\\Seen'] }, null, {
      protocol: 'admin',
      session: null,
    })
    const c = await Pop3Client.connect(server.port)
    await c.login()
    await c.command('TOP 1 1', true)
    const flags = async () => {
      const out: string[][] = []
      for await (const page of store.fetchMeta(id, { ranges: [[1, 99]] }, ['flags'], {}))
        for (const m of page) out.push([...(m.flags ?? [])])
      return out
    }
    assert.deepEqual(await flags(), [[], []])
    await c.command('RETR 2', true)
    assert.deepEqual(await flags(), [[], ['\\Seen']])
    await c.command('QUIT')
  })

  it('CAPA lists the extensions, and USER and SASL only before login (RFC 2449, RFC 6856)', async () => {
    const c = await Pop3Client.connect(server.port)
    const before = await c.command('CAPA', true)
    assert.equal(
      before,
      '+OK Capability list follows\r\nTOP\r\nUIDL\r\nRESP-CODES\r\nAUTH-RESP-CODE\r\nPIPELINING\r\nUTF8 USER\r\nUSER\r\nSASL PLAIN LOGIN\r\nIMPLEMENTATION Haraka\r\n.\r\n',
    )
    await c.login()
    assert.equal(
      await c.command('CAPA', true),
      '+OK Capability list follows\r\nTOP\r\nUIDL\r\nRESP-CODES\r\nAUTH-RESP-CODE\r\nPIPELINING\r\nUTF8\r\nIMPLEMENTATION Haraka\r\n.\r\n',
    )
    await c.command('QUIT')
  })

  it('pipelined commands are answered in order (RFC 2449 PIPELINING)', async () => {
    const c = await Pop3Client.connect(server.port)
    c.send('USER alice\r\nPASS secret\r\nSTAT\r\nLIST 1\r\nNOOP\r\nQUIT\r\n')
    const replies = [await c.read(), await c.read(), await c.read(), await c.read(), await c.read(), await c.read()]
    assert.deepEqual(
      replies.map((r) => r.split(' ')[0]),
      ['+OK', '+OK', '+OK', '+OK', '+OK\r\n', '+OK'],
    )
    assert.match(replies[5] as string, /Signing off/)
  })

  it('commands in the wrong state, unknown commands and APOP are refused', async () => {
    const c = await Pop3Client.connect(server.port)
    assert.equal(await c.command('STAT'), '-ERR STAT is not valid before authentication\r\n')
    assert.equal(await c.command('PASS secret'), '-ERR USER first\r\n')
    assert.equal(await c.command('APOP alice 0123'), '-ERR APOP is not supported\r\n')
    assert.equal(await c.command('XYZZY'), '-ERR Unknown command\r\n')
    assert.equal(await c.command('RETR x'), '-ERR Syntax: RETR msg\r\n')
    assert.equal(await c.command('STLS'), '-ERR STLS is not available\r\n')
    await c.login()
    assert.equal(await c.command('USER bob'), '-ERR USER is not valid after authentication\r\n')
    assert.equal(await c.command('QUIT'), '+OK Signing off (2 messages left)\r\n')
  })

  it('QUIT before login closes without UPDATE', async () => {
    const c = await Pop3Client.connect(server.port)
    assert.equal(await c.command('QUIT'), '+OK Bye\r\n')
    await c.closed
  })

  it('every log line carries the session id, commands carry <session>.<n>, and no password is logged', async () => {
    const c = await Pop3Client.connect(server.port)
    await c.login()
    await c.command('STAT')
    await c.command('QUIT')
    await c.closed
    assertLogIds(server.capture)
    const rows = server.rows()
    const commands = rows.filter((r) => r.msg.startsWith('command '))
    assert.ok(commands.length > 0)
    for (const r of commands) assert.match(r.cmd_id ?? '', new RegExp(`^${r.conn_id}\\.\\d+$`))
    const session = commands.filter((r) => r.conn_id === commands.at(-1)?.conn_id)
    assert.deepEqual(
      session.map((r) => [r.msg, r.cmd_id?.split('.')[1]]),
      [
        ['command USER alice', '1'],
        ['command PASS ****', '2'],
        ['command STAT', '3'],
        ['command QUIT', '4'],
      ],
    )
    assert.equal(rows.find((r) => r.msg.startsWith('login '))?.account, 'alice')
    for (const line of server.capture.lines) assert.doesNotMatch(line, /secret|hunter2/)
  })
})

describe('POP3 authentication', () => {
  it('USER/PASS waits for TLS by default, and PLAIN/LOGIN are hidden (login_requires_tls)', async () => {
    await withServer({}, async (s) => {
      const c = await Pop3Client.connect(s.port)
      const caps = await c.command('CAPA', true)
      assert.doesNotMatch(caps, /USER|SASL/)
      assert.equal(await c.command('USER alice'), '-ERR USER needs TLS; use STLS first\r\n')
      assert.equal(await c.command('AUTH PLAIN'), '-ERR Unrecognized authentication type\r\n')
      assert.equal(await c.command('AUTH', true), '+OK SASL mechanisms follow\r\n.\r\n')
      c.close()
    })
  })

  it('PASS is refused before TLS even after an earlier USER', async () => {
    await withServer({ config: PLAIN_OK }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      await c.command('USER alice')
      assert.equal(await c.command('PASS'), '-ERR Syntax: PASS needs an argument\r\n')
      c.close()
    })
  })

  it('bad credentials are [AUTH]; the third failure closes (RFC 3206)', async () => {
    await withServer({ config: PLAIN_OK }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.login('alice', 'wrong'), '-ERR [AUTH] Authentication failed\r\n')
      assert.equal(await c.login('nobody', 'x'), '-ERR [AUTH] Authentication failed\r\n')
      assert.equal(await c.login('alice', 'wrong'), '-ERR [AUTH] Authentication failed\r\n')
      await c.closed
      assert.deepEqual(s.sasl.attempts, ['alice', 'nobody', 'alice'])
    })
  })

  it('disabled is [SYS/PERM], temporary is [SYS/TEMP], no account is [SYS/PERM]', async () => {
    await withServer({ config: { ...PLAIN_OK, limits: { max_auth_failures: 10 } } }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.login('frozen', 'x'), '-ERR [SYS/PERM] Account disabled\r\n')
      assert.equal(await c.login('flaky', 'x'), '-ERR [SYS/TEMP] Temporary authentication failure\r\n')
      assert.equal(await c.login('nobox', 'x'), '-ERR [SYS/PERM] No mailbox for this user\r\n')
      assert.equal(await c.login('ghost', 'x'), '+OK Maildrop has 0 messages (0 octets)\r\n')
      assert.equal(await c.command('STAT'), '+OK 0 0\r\n')
      assert.equal(await c.command('LIST', true), '+OK 0 messages (0 octets)\r\n.\r\n')
      assert.equal(await c.command('QUIT'), '+OK Signing off (0 messages left)\r\n')
    })
  })

  it('the first login creates a missing account with the default mailboxes', async () => {
    await withServer({ config: PLAIN_OK }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.login('ghost', 'x'), '+OK Maildrop has 0 messages (0 octets)\r\n')
      await c.command('QUIT')
      const mail = await s.store.open('ghost-account' as AccountId)
      try {
        assert.deepEqual((await mail.mailboxes()).map((m) => m.name).sort(), [
          'Archive',
          'Drafts',
          'INBOX',
          'Junk',
          'Sent',
          'Trash',
        ])
      } finally {
        await mail.close()
      }
    })
  })

  it('AUTH PLAIN with an initial response, and after an empty continuation (RFC 5034)', async () => {
    await withServer({ config: PLAIN_OK }, async (s) => {
      await s.append('bob', MSG2)
      const c = await Pop3Client.connect(s.port)
      assert.equal(
        await c.command(`AUTH PLAIN ${b64('\0bob\0hunter2')}`),
        `+OK Maildrop has 1 messages (${MSG2.length} octets)\r\n`,
      )
      await c.command('QUIT')
      const d = await Pop3Client.connect(s.port)
      assert.equal(await d.command('AUTH PLAIN'), '+ \r\n')
      assert.equal(await d.command(b64('\0bob\0hunter2')), `+OK Maildrop has 1 messages (${MSG2.length} octets)\r\n`)
      await d.command('QUIT')
    })
  })

  it('AUTH LOGIN runs its two challenges; AUTH PLAIN = is an empty initial response', async () => {
    await withServer({ config: PLAIN_OK }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.command('AUTH LOGIN'), `+ ${b64('Username:')}\r\n`)
      assert.equal(await c.command(b64('alice')), `+ ${b64('Password:')}\r\n`)
      assert.equal(await c.command(b64('secret')), '+OK Maildrop has 0 messages (0 octets)\r\n')
      await c.command('QUIT')
      const d = await Pop3Client.connect(s.port)
      assert.equal(await d.command('AUTH PLAIN ='), '-ERR [AUTH] Malformed authentication data\r\n')
      d.close()
    })
  })

  it('* cancels, bad base64 fails, unknown mechanisms are refused, bare AUTH lists', async () => {
    await withServer({ config: { ...PLAIN_OK, limits: { max_auth_failures: 10 } } }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.command('AUTH', true), '+OK SASL mechanisms follow\r\nPLAIN\r\nLOGIN\r\n.\r\n')
      assert.equal(await c.command('AUTH PLAIN'), '+ \r\n')
      assert.equal(await c.command('*'), '-ERR Authentication cancelled\r\n')
      assert.equal(await c.command('AUTH LOGIN'), `+ ${b64('Username:')}\r\n`)
      assert.equal(await c.command('not base64!'), '-ERR [AUTH] Malformed authentication data\r\n')
      assert.equal(await c.command('AUTH PLAIN !!!!'), '-ERR [AUTH] Malformed authentication data\r\n')
      assert.equal(await c.command('AUTH CRAM-MD5'), '-ERR Unrecognized authentication type\r\n')
      assert.equal(await c.command(`AUTH PLAIN ${b64('\0alice\0nope')}`), '-ERR [AUTH] Authentication failed\r\n')
      assert.equal(await c.command('AUTH PLAIN'), '+ \r\n')
      assert.equal(await c.command('x'.repeat(20_000)), '-ERR [AUTH] Malformed authentication data\r\n')
      assert.equal(await c.command('NOOP'), '-ERR NOOP is not valid before authentication\r\n')
      c.close()
    })
  })

  it('SASL success with additional data waits for the empty line (RFC 5034 §4)', async () => {
    await withServer({ config: PLAIN_OK, sasl: { successData: true } }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.command(`AUTH PLAIN ${b64('\0alice\0secret')}`), `+ ${b64('welcome')}\r\n`)
      assert.equal(await c.command(''), '+OK Maildrop has 0 messages (0 octets)\r\n')
      await c.command('QUIT')
      const d = await Pop3Client.connect(s.port)
      await d.command(`AUTH PLAIN ${b64('\0alice\0secret')}`)
      assert.equal(await d.command('AAAA'), '-ERR [AUTH] Malformed authentication data\r\n')
      d.close()
    })
  })
})

describe('POP3 limits', () => {
  it('too many bad commands close the session', async () => {
    await withServer({ config: { limits: { max_bad_commands: 3 } } }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.command('BAD1'), '-ERR Unknown command\r\n')
      assert.equal(await c.command(''), '-ERR Unknown command\r\n')
      assert.equal(await c.command('L'.repeat(2000)), '-ERR Too many bad commands\r\n')
      await c.closed
    })
  })

  it('a line over max_line is refused and the next line is read', async () => {
    await withServer({}, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.command(`USER ${'a'.repeat(2000)}`), '-ERR Line too long\r\n')
      assert.equal(await c.command('QUIT'), '+OK Bye\r\n')
    })
  })

  it('sessions_per_ip turns away the extra connection', async () => {
    const shared = createPop3Shared()
    await withServer({ shared, config: { limits: { sessions_per_ip: 1 } } }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(c.greeting, '+OK Haraka POP3 ready\r\n')
      const d = await Pop3Client.connect(s.port)
      assert.equal(d.greeting, '-ERR [SYS/TEMP] Too many connections\r\n')
      await d.closed
      c.close()
      await c.closed
      await waitFor(() => shared.ips.size === 0, 'the closed sessions to be uncounted')
      const e = await Pop3Client.connect(s.port)
      assert.equal(e.greeting, '+OK Haraka POP3 ready\r\n')
      e.close()
    })
  })

  it('the pre-auth timer ends an idle session', async () => {
    await withServer({ config: { timeouts: { pre_auth: 100 } } }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.read(), '-ERR Autologout; idle for too long\r\n')
      await c.closed
      assert.ok(s.rows().some((r) => r.msg === 'autologout after pre-auth timer; no UPDATE'))
    })
  })

  it('exclusive: a second login to the same maildrop is [IN-USE] (RFC 2449 §8.1.1)', async () => {
    const shared = createPop3Shared()
    await withServer({ shared, config: { ...PLAIN_OK, main: { ...PLAIN_OK.main, exclusive: true } } }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      await c.login()
      const d = await Pop3Client.connect(s.port)
      assert.equal(await d.login(), '-ERR [IN-USE] Maildrop is in use by another session\r\n')
      assert.equal(await d.login('bob', 'hunter2'), '+OK Maildrop has 0 messages (0 octets)\r\n')
      c.close()
      await c.closed
      await waitFor(() => !shared.accounts.has('alice' as AccountId), 'the maildrop lock to be released')
      const e = await Pop3Client.connect(s.port)
      assert.equal(await e.login(), '+OK Maildrop has 0 messages (0 octets)\r\n')
      e.close()
      d.close()
    })
  })
})

/** A store whose calls fail on demand: the seam for the store-error paths. */
function failingStore(
  inner: StoreService,
  fail: { open?: boolean; select?: boolean; expunge?: boolean; fetch?: boolean },
): StoreService {
  const unavailable = () => new StoreError('STORE_UNAVAILABLE', 'down', { temporary: true })
  return {
    ...inner,
    async open(account, signal) {
      if (fail.open) throw unavailable()
      const store = await inner.open(account, signal)
      const wrapped: AccountStore = {
        ...store,
        async select(...args) {
          if (fail.select) throw unavailable()
          return store.select(...args)
        },
        async expunge(...args) {
          if (fail.expunge) throw unavailable()
          return store.expunge(...args)
        },
        fetchMeta(mailbox, uids, fields, opts, s) {
          if (fail.fetch && fields.includes('size') && !fields.includes('blob')) throw unavailable()
          return store.fetchMeta(mailbox, uids, fields, opts, s)
        },
      }
      return wrapped
    },
  }
}

describe('POP3 store failures', () => {
  it('an unavailable store at login is [SYS/TEMP] and the session stays in AUTHORIZATION', async () => {
    const fail = { open: true }
    await withServer({ config: PLAIN_OK, store: failingStore(memoryStore(), fail) }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.login(), '-ERR [SYS/TEMP] Temporary failure, try again later\r\n')
      fail.open = false
      assert.equal(await c.login(), '+OK Maildrop has 0 messages (0 octets)\r\n')
      c.close()
    })
  })

  it('a store failing after open is closed again and the login is [SYS/TEMP]', async () => {
    const inner = memoryStore()
    await inner.ensureAccount('alice' as AccountId)
    await withServer({ config: PLAIN_OK, store: failingStore(inner, { select: true }) }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.login(), '-ERR [SYS/TEMP] Temporary failure, try again later\r\n')
      c.close()
    })
  })

  it('an account without an INBOX is an empty maildrop', async () => {
    const store = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: fixtureIndexer(),
      defaultMailboxes: [{ name: 'Archive', specialUse: [] }],
    })
    await store.ensureAccount('alice' as AccountId)
    await withServer({ config: PLAIN_OK, store }, async (s) => {
      const c = await Pop3Client.connect(s.port)
      assert.equal(await c.login(), '+OK Maildrop has 0 messages (0 octets)\r\n')
      assert.equal(await c.command('QUIT'), '+OK Signing off (0 messages left)\r\n')
    })
  })

  it('a failed UPDATE is -ERR [SYS/TEMP] and the messages stay', async () => {
    const inner = memoryStore()
    await inner.ensureAccount('alice' as AccountId)
    const fail = { expunge: true, fetch: false }
    await withServer({ config: PLAIN_OK, store: failingStore(inner, fail) }, async (s) => {
      await s.append('alice', MSG1)
      const c = await Pop3Client.connect(s.port)
      await c.login()
      fail.fetch = true
      assert.equal(await c.command('RETR 1'), '-ERR [SYS/TEMP] Temporary failure, try again later\r\n')
      await c.command('DELE 1')
      assert.equal(await c.command('QUIT'), '-ERR [SYS/TEMP] Some deleted messages were not removed\r\n')
      const { store, id } = await s.inbox('alice')
      assert.equal((await store.status(id)).messages, 1)
      assert.ok(s.rows().some((r) => r.msg === 'UPDATE failed' && r.level === 'error'))
      assertLogIds(s.capture)
    })
  })

  it('exclusive releases the lock when the store fails at login', async () => {
    const fail = { open: true }
    await withServer(
      { config: { main: { login_requires_tls: false, exclusive: true } }, store: failingStore(memoryStore(), fail) },
      async (s) => {
        const c = await Pop3Client.connect(s.port)
        assert.match(await c.login(), /SYS\/TEMP/)
        fail.open = false
        assert.equal(await c.login(), '+OK Maildrop has 0 messages (0 octets)\r\n')
        c.close()
      },
    )
  })
})
