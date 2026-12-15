import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import type { ScriptStore } from '#sieve'
import { bounded, waitFor } from '@haraka/testing'
import { assertLogIds } from '../../../../../tools/log-ids/index.ts'
import { Client, fixtureSasl, memoryScripts, plain, type Server, startServer } from './support.ts'

const servers: Server[] = []
after(async () => {
  for (const s of servers) await s.close()
})

async function server(...args: Parameters<typeof startServer>) {
  const s = await startServer(...args)
  servers.push(s)
  return s
}

async function login(port: number): Promise<Client> {
  const c = await Client.connect(port)
  assert.match(await c.command(`AUTHENTICATE "PLAIN" "${plain('alice', 'secret')}"`), /^OK "Authenticated"\r\n$/)
  return c
}

const SCRIPT = 'require ["fileinto"];\r\nif header :contains "subject" "x" { fileinto "X"; }\r\n'
const lit = (s: string) => `{${Buffer.byteLength(s)}+}\r\n${s}`

describe('ManageSieve over TCP', () => {
  it('greets with the capabilities and answers CAPABILITY', async () => {
    const s = await server()
    const c = await Client.connect(s.port)
    assert.equal(
      c.data,
      [
        '"IMPLEMENTATION" "Haraka test"',
        '"SASL" "PLAIN LOGIN FINAL NULL"',
        '"SIEVE" "fileinto vacation enotify"',
        '"STARTTLS"',
        '"MAXREDIRECTS" "4"',
        '"NOTIFY" "mailto"',
        '"VERSION" "1.0"',
        '"UNAUTHENTICATE"',
        'OK',
        '',
      ].join('\r\n'),
    )
    assert.match(await c.command('capability'), /"STARTTLS"\r\n.*OK\r\n$/s)
    assert.equal(await c.command('NOOP'), 'OK "NOOP completed"\r\n')
    assert.equal(await c.command('NOOP "sync-1"'), 'OK (TAG "sync-1") "Done"\r\n')
    assert.equal(await c.command('LISTSCRIPTS'), 'NO "Authenticate first"\r\n')
    assert.equal(await c.command('UNAUTHENTICATE'), 'NO "Authenticate first"\r\n')
    assert.equal(await c.command('FROB'), 'NO "Unknown command"\r\n')
    assert.equal(await c.command('NOOP 12'), 'NO "NOOP: expected a string"\r\n')
    assert.equal(await c.command('LOGOUT'), 'OK "Logout completed"\r\n')
    await c.closed
  })

  it('closes with BYE after max_bad_commands unknown or malformed commands', async () => {
    const s = await server({ maxBadCommands: 3 })
    const c = await Client.connect(s.port)
    assert.equal(await c.command('FROB'), 'NO "Unknown command"\r\n')
    assert.equal(await c.command('NOOP 12'), 'NO "NOOP: expected a string"\r\n')
    assert.equal(await c.command('"x'), 'BYE "Too many bad commands"\r\n')
    await c.closed
  })

  it('manages scripts end to end (RFC 5804 §2.5–2.12)', async () => {
    const s = await server()
    const c = await login(s.port)
    const caps = await c.command('CAPABILITY')
    assert.match(caps, /"OWNER" "alice"\r\n/)
    assert.doesNotMatch(caps, /STARTTLS/)
    assert.equal(await c.command('HAVESPACE "main" 100'), 'OK\r\n')
    assert.equal(
      await c.command('HAVESPACE "main" 999999999'),
      'NO (QUOTA/MAXSIZE) "script is larger than 262144 bytes"\r\n',
    )
    assert.equal(await c.command(`PUTSCRIPT "main" ${lit(SCRIPT)}`), 'OK\r\n')
    assert.equal(await c.command(`PUTSCRIPT "other" "keep;"`), 'OK\r\n')
    assert.equal(await c.command('LISTSCRIPTS'), '"main"\r\n"other"\r\nOK\r\n')
    assert.equal(await c.command('GETSCRIPT "main"'), `{${SCRIPT.length}}\r\n${SCRIPT}\r\nOK\r\n`)
    assert.equal(await c.command('GETSCRIPT "other"'), '"keep;"\r\nOK\r\n')
    assert.equal(await c.command('GETSCRIPT "nope"'), 'NO (NONEXISTENT) "There is no script by that name"\r\n')
    assert.equal(await c.command('SETACTIVE "main"'), 'OK\r\n')
    assert.equal(await c.command('SETACTIVE "nope"'), 'NO (NONEXISTENT) "There is no script by that name"\r\n')
    assert.equal(await c.command('LISTSCRIPTS'), '"main" ACTIVE\r\n"other"\r\nOK\r\n')
    assert.equal(await c.command('DELETESCRIPT "main"'), 'NO (ACTIVE) "the active script cannot be deleted"\r\n')
    assert.equal(
      await c.command('RENAMESCRIPT "main" "other"'),
      'NO (ALREADYEXISTS) "a script with that name exists"\r\n',
    )
    assert.equal(await c.command('RENAMESCRIPT "main" "renamed"'), 'OK\r\n')
    assert.equal(await c.command('RENAMESCRIPT "gone" "x"'), 'NO (NONEXISTENT) "no such script"\r\n')
    assert.equal(await c.command('LISTSCRIPTS'), '"other"\r\n"renamed" ACTIVE\r\nOK\r\n')
    assert.equal(await c.command('SETACTIVE ""'), 'OK\r\n')
    assert.equal(await c.command('DELETESCRIPT "renamed"'), 'OK\r\n')
    assert.equal(await c.command('DELETESCRIPT "renamed"'), 'NO (NONEXISTENT) "There is no script by that name"\r\n')
    assert.equal(await c.command('LISTSCRIPTS'), '"other"\r\nOK\r\n')
    const stored = await s.scripts.get('alice' as AccountId, 'other')
    assert.equal(stored?.source, 'keep;')
    assert.equal(await c.command('LOGOUT'), 'OK "Logout completed"\r\n')
  })

  it('validates scripts: compile errors with the line, empty, size, names, UTF-8', async () => {
    const s = await server({ scripts: memoryScripts({ maxScriptBytes: 100, maxScripts: 1 }) })
    const c = await login(s.port)
    const bad = '#comment\r\nInvalidSieveCommand;\r\n'
    assert.match(await c.command(`PUTSCRIPT "foo" ${lit(bad)}`), /^NO "line 2: .*"\r\n$/)
    assert.match(await c.command(`CHECKSCRIPT ${lit(bad)}`), /^NO "line 2: .*"\r\n$/)
    assert.equal(await c.command('CHECKSCRIPT "keep;"'), 'OK\r\n')
    assert.match(await c.command('CHECKSCRIPT "require \\"regex\\"; keep;"'), /^NO "line 1: .*regex.*"\r\n$/)
    assert.equal(await c.command('PUTSCRIPT "foo" ""'), 'NO "Empty script"\r\n')
    assert.equal(
      await c.command(`PUTSCRIPT "foo" ${lit(`#${'x'.repeat(200)}\r\nkeep;`)}`),
      'NO (QUOTA/MAXSIZE) "Script is larger than 100 octets"\r\n',
    )
    assert.equal(await c.command('PUTSCRIPT "a/b" "keep;"'), 'NO (BADNAME) "invalid script name"\r\n')
    assert.equal(await c.command('HAVESPACE "" 1'), 'NO (BADNAME) "invalid script name"\r\n')
    assert.equal(await c.command('PUTSCRIPT "one" "keep;"'), 'OK\r\n')
    assert.equal(await c.command('PUTSCRIPT "two" "keep;"'), 'NO (QUOTA/MAXSCRIPTS) "at most 1 scripts"\r\n')
    assert.equal(await c.command('HAVESPACE "two" 5'), 'NO (QUOTA/MAXSCRIPTS) "at most 1 scripts"\r\n')
    c.send(Buffer.concat([Buffer.from('PUTSCRIPT "one" {2+}\r\n'), Buffer.from([0xff, 0xfe]), Buffer.from('\r\n')]))
    assert.equal(await c.response(), 'NO "PUTSCRIPT: not valid UTF-8"\r\n')
    assert.equal(await c.command('PUTSCRIPT "one"'), 'NO "PUTSCRIPT: missing argument"\r\n')
    assert.equal(await c.command('HAVESPACE "one" "1"'), 'NO "HAVESPACE: expected a number"\r\n')
    assert.equal(await c.command('LISTSCRIPTS "x"'), 'NO "LISTSCRIPTS: too many arguments"\r\n')
    c.send(`PUTSCRIPT "x" {300000+}\r\n${'#'.repeat(300000)}\r\n`)
    assert.equal(
      await c.response(),
      `NO (QUOTA/MAXSIZE) "literal of 300000 octets is larger than ${256 * 1024 + 1024}"\r\n`,
    )
    c.end()
  })

  it('AUTHENTICATE: continuations, abort, failures, BYE after too many, no account', async () => {
    const s = await server()
    const c = await Client.connect(s.port)
    c.send('AUTHENTICATE "LOGIN"\r\n')
    assert.equal(await c.line(), `"${Buffer.from('Username:').toString('base64')}"\r\n`)
    c.send(`"${Buffer.from('alice').toString('base64')}"\r\n`)
    assert.equal(await c.line(), `"${Buffer.from('Password:').toString('base64')}"\r\n`)
    c.send(`{8+}\r\n${Buffer.from('secret').toString('base64')}\r\n`)
    assert.equal(await c.response(), 'OK "Authenticated"\r\n')
    assert.equal(await c.command('AUTHENTICATE "PLAIN"'), 'NO "Already authenticated"\r\n')
    assert.equal(await c.command('STARTTLS'), 'NO "Already authenticated"\r\n')
    assert.equal(await c.command('UNAUTHENTICATE'), 'OK\r\n')
    assert.equal(await c.command('LISTSCRIPTS'), 'NO "Authenticate first"\r\n')

    c.send('AUTHENTICATE "PLAIN"\r\n')
    assert.equal(await c.line(), '""\r\n')
    assert.equal(await c.command('"*"'), 'NO "Authentication aborted"\r\n')
    assert.equal(await c.command('AUTHENTICATE "CRAM-MD5"'), 'NO "Mechanism CRAM-MD5 is not available"\r\n')
    assert.equal(await c.command('AUTHENTICATE "NULL"'), 'NO "Mechanism NULL is not available"\r\n')
    assert.equal(await c.command(`AUTHENTICATE "PLAIN" "${plain('alice', 'wrong')}"`), 'NO "Authentication failed"\r\n')
    c.send('AUTHENTICATE "PLAIN"\r\n')
    await c.line()
    assert.equal(await c.command('"not base64!"'), 'NO "Authentication failed"\r\n')
    assert.equal(await c.command('AUTHENTICATE "PLAIN" "%%%"'), 'BYE "Too many authentication failures"\r\n')
    await c.closed

    const d = await Client.connect(s.port)
    assert.equal(await d.command(`AUTHENTICATE "PLAIN" "${plain('noacct', 'pw')}"`), 'NO "Authentication failed"\r\n')
    assert.equal(
      await d.command(`AUTHENTICATE "PLAIN" "${plain('later', 'x')}"`),
      'NO (TRYLATER) "Temporary failure, try again later"\r\n',
    )
    assert.equal(
      await d.command(`AUTHENTICATE "PLAIN" "${plain('boom', 'x')}"`),
      'NO (TRYLATER) "Temporary failure, try again later"\r\n',
    )
    d.send('AUTHENTICATE "PLAIN"\r\n')
    await d.line()
    assert.equal(await d.command('"a" "b"'), 'NO "Authentication failed"\r\n')
    d.send('AUTHENTICATE "PLAIN"\r\n')
    await d.line()
    assert.equal(await d.command('"unterminated'), 'BYE "Too many authentication failures"\r\n')
    await d.closed

    const e = await Client.connect(s.port)
    assert.equal(
      await e.command('AUTHENTICATE "FINAL"'),
      `OK (SASL "${Buffer.from('v=done').toString('base64')}") "Authenticated"\r\n`,
    )
    e.end()
    const f = await Client.connect(s.port)
    assert.equal(
      await f.command(`AUTHENTICATE "PLAIN" "${plain('greedy', 'x')}"`),
      'BYE "Too many authentication failures"\r\n',
    )
    await f.closed
    const g = await Client.connect(s.port)
    assert.equal(await g.command(`authenticate plain ${plain('alice', 'secret')}`), 'OK "Authenticated"\r\n')
    g.end()
  })

  it('STARTTLS re-issues capabilities without STARTTLS; SASL mechanisms follow the TLS state', async () => {
    const s = await server({ sasl: fixtureSasl({ requireTls: true }) })
    const c = await Client.connect(s.port)
    assert.match(c.data, /"SASL" "FINAL"\r\n/)
    assert.equal(
      await c.command(`AUTHENTICATE "PLAIN" "${plain('alice', 'secret')}"`),
      'NO "Mechanism PLAIN is not available"\r\n',
    )
    // bytes after STARTTLS are discarded: no command injection into the TLS session
    assert.equal(await c.command('STARTTLS\r\nLOGOUT'), 'OK "Begin TLS negotiation"\r\n')
    const caps = await c.starttls()
    assert.match(caps, /"SASL" "PLAIN LOGIN FINAL NULL"\r\n/)
    assert.doesNotMatch(caps, /STARTTLS/)
    assert.match(caps, /OK "TLS negotiation successful"\r\n$/)
    assert.equal(await c.command('STARTTLS'), 'NO "STARTTLS is not available"\r\n')
    assert.equal(await c.command(`AUTHENTICATE "PLAIN" "${plain('alice', 'secret')}"`), 'OK "Authenticated"\r\n')
    assert.equal(await c.command('PUTSCRIPT "t" "keep;"'), 'OK\r\n')
    assert.equal(await c.command('LOGOUT'), 'OK "Logout completed"\r\n')
    await c.closed
  })

  it('without a STARTTLS listener: no STARTTLS capability, STARTTLS refused', async () => {
    const s = await server({}, { mode: 'none' })
    const c = await Client.connect(s.port)
    assert.doesNotMatch(c.data, /STARTTLS/)
    assert.equal(await c.command('STARTTLS'), 'NO "STARTTLS is not available"\r\n')
    c.end()
  })

  it('pipelines commands in order; protocol errors get NO; an overlong line gets BYE', async () => {
    const s = await server({ engine: { maxLineBytes: 64 } })
    const c = await Client.connect(s.port)
    c.send(`AUTHENTICATE "PLAIN" "${plain('alice', 'secret')}"\r\n`)
    await c.response()
    c.send('PUTSCRIPT "a" "keep;"\r\nPUTSCRIPT "b" "stop;"\r\nNOOP "x\r\n(bad\r\n"name" x\r\nLISTSCRIPTS\r\n')
    for (const want of [
      'OK\r\n',
      'OK\r\n',
      'NO "Syntax: unterminated quoted string"\r\n',
      'NO "Syntax: unexpected character 0x28"\r\n',
      'NO "Syntax: expected a command name"\r\n',
    ])
      assert.equal(await c.response(), want)
    assert.equal(await c.response(), '"a"\r\n"b"\r\nOK\r\n')
    assert.equal(await c.command(`NOOP "${'x'.repeat(80)}"`), 'BYE "Line too long"\r\n')
    await c.closed
  })

  it('a store failure is NO (TRYLATER) and logged with the connection id', async () => {
    const real = memoryScripts()
    const failing: ScriptStore = { ...real, list: async () => Promise.reject(new Error('disk on fire')) }
    const s = await server({ scripts: failing })
    const c = await login(s.port)
    assert.equal(await c.command('LISTSCRIPTS'), 'NO (TRYLATER) "Temporary failure, try again later"\r\n')
    c.end()
    await c.closed
    await waitFor(
      () => s.capture.lines.some((l) => /^\[ERROR\] \[MS1\] \[managesieve\] LISTSCRIPTS failed/.test(l)),
      'the logged store failure',
    )
  })

  it('idle timeouts: the listener idle before AUTHENTICATE, auth-idle after', async () => {
    const s = await server({ engine: { authIdleMs: 150 } }, { idleMs: 100 })
    const c = await Client.connect(s.port)
    assert.equal(await c.response(), 'BYE "Idle timeout"\r\n')
    await c.closed
    const d = await login(s.port)
    assert.equal(await d.command('NOOP'), 'OK "NOOP completed"\r\n')
    assert.equal(await d.response(), 'BYE "Idle timeout"\r\n')
    await d.closed
  })

  it('drain sends BYE (TRYLATER) to idle sessions and after the command in progress', async () => {
    let release: () => void = () => undefined
    let listing: () => void = () => undefined
    const listed = new Promise<void>((r) => (listing = r))
    const real = memoryScripts()
    const slow: ScriptStore = {
      ...real,
      list: (a, sig) =>
        new Promise((r) => {
          release = () => r(real.list(a, sig))
          listing()
        }),
    }
    const s = await server({ scripts: slow })
    const idle = await Client.connect(s.port)
    const busy = await login(s.port)
    busy.send('LISTSCRIPTS\r\n')
    await bounded(listed, 'LISTSCRIPTS to reach the store')
    for (const session of s.handler.sessions) session.drain()
    assert.equal(await idle.response(), 'BYE (TRYLATER) "Server shutting down"\r\n')
    release()
    assert.equal(await busy.response(), 'OK\r\n')
    assert.equal(await busy.response(), 'BYE (TRYLATER) "Server shutting down"\r\n')
    await Promise.all([idle.closed, busy.closed])
  })

  it('every log line carries the connection id (00 §3.2.14)', async () => {
    const s = await server()
    const c = await login(s.port)
    await c.command(`PUTSCRIPT "main" ${lit(SCRIPT)}`)
    await c.command('SETACTIVE "main"')
    await c.command('UNAUTHENTICATE')
    await c.command(`AUTHENTICATE "PLAIN" "${plain('alice', 'nope')}"`)
    await c.command('LOGOUT')
    await c.closed
    await s.close()
    servers.splice(servers.indexOf(s), 1)
    assert.ok(s.capture.lines.some((l) => l.includes('[MS1] [managesieve] putscript name="main"')))
    assert.ok(s.capture.lines.some((l) => l.includes('[MS1] [managesieve] disconnect user=')))
    assertLogIds(s.capture)
  })
})
