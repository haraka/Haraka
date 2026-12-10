import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { acceptDiff, dovecotSession, main as acceptMain, type Session } from '../../conformance/imap/dovecot-accept.ts'
import { frameAll, frameText, fuzz, imapkitAccepts, main as fuzzMain } from '../../conformance/imap/fuzz.ts'
import { commandGenerator, mutate, rfc9051Grammar } from '../../conformance/imap/generate.ts'
import { Sink, tmpDir } from '../support/tmp.ts'

/** A stand-in for RFC 9051's text: the §9 heading twice (contents, then the section) and a small grammar. */
const RFC = `9.  Formal Syntax ........ 1
9.  Formal Syntax

   command         = tag SP (command-any / command-select / login / authenticate / idle) CRLF
   command-any     = "NOOP" / "CAPABILITY"
   command-select  = "FETCH" SP sequence-set SP "FLAGS" / "APPEND" SP mailbox SP literal /
                     "SEARCH" SP search-key / "STORE" SP sequence-set SP "+FLAGS" SP flag /
                     "COPY" SP sequence-set SP mailbox / "APPEND" SP mailbox SP literal8 /
                     "LIST" SP mailbox SP mailbox / "ENABLE" SP atom /
                     "APPEND" SP mailbox SP date-time SP literal / "XTEST" SP x
   login           = "LOGIN" SP astring SP astring
   authenticate    = "AUTHENTICATE" SP auth-type [SP initial-resp]
   idle            = "IDLE" CRLF "DONE"
   initial-resp    = base64 / "="
   auth-type       = atom
   search-key      = "BEFORE" SP date / "SENTON" SP date / "TEXT" SP astring / "UID" SP sequence-set
   date            = date-day "-" date-month "-" date-year
   date-month      = "Jan" / "Feb"
   flag            = "\\Seen" / atom
   mailbox         = "INBOX" / astring
   astring         = 1*ATOM-CHAR / string
   string          = quoted / literal
   quoted          = DQUOTE *QUOTED-CHAR DQUOTE
   atom            = 1*ATOM-CHAR
   sequence-set    = (seq-number / seq-range) ["," sequence-set]
   seq-range       = seq-number ":" seq-number
   seq-number      = nz-number / "*"
   time            = 2DIGIT ":" 2DIGIT
   zone            = ("+" / "-") 4DIGIT
   date-time       = DQUOTE date-day-fixed "-" date-month "-" date-year SP time SP zone DQUOTE
   x               = quoted / UTF8-CHAR / TEXT-CHAR / ALPHA / number / nz-number64 / number64 / charset / option-extension / search-ret-opt-ext

10.  Author's Note
`

/** Extension rules, as the RFCs give them; the generator's glue hooks sort, thread, quota and ID into `command`. */
const EXT = `
   command-any =/ "CHECK"
   sort = "SORT" SP "(" "DATE" ")" SP "UTF-8" SP "ALL"
   thread = "THREAD" SP thread-alg SP "UTF-8" SP "ALL"
   thread-alg = "REFERENCES" / thread-alg-ext
   thread-alg-ext = atom
   getquota = "GETQUOTA" SP astring
   getquotaroot = "GETQUOTAROOT" SP mailbox
   setquota = "SETQUOTA" SP astring SP "(" ")"
   nstring = string / nil
   nil = "NIL"
`

describe('IMAP command generator', () => {
  test('generated commands are framed and parsed; overrides cover the prose rules', () => {
    const gen = commandGenerator(rfc9051Grammar(RFC), 3)
    for (let i = 0; i < 300; i++) {
      const c = gen.next()
      assert.ok(c.endsWith('\r\n'), c)
      assert.equal(frameAll([Buffer.from(c)]).frames.length, 1, c)
    }
    const g = commandGenerator(rfc9051Grammar(RFC), 4)
    assert.ok(Array.from({ length: 200 }, () => g.next()).some((c) => / IDLE\r\n$/.test(c)))
  })

  test('mutations end with CRLF and differ from the input', () => {
    let changed = 0
    for (let s = 0; s < 200; s++) {
      const m = mutate('a FETCH 1:* (FLAGS)\r\n', s)
      assert.ok(m.endsWith('\r\n'))
      if (m !== 'a FETCH 1:* (FLAGS)\r\n') changed++
    }
    assert.ok(changed > 150)
  })
})

describe('IMAP fuzz oracle', () => {
  test('a short run is clean and counts imapkit differences', () => {
    const r = fuzz({ seed: 9, seconds: 30, iterations: 400, rfc9051: RFC, extensions: [EXT] })
    assert.deepEqual(r.failures, [])
    assert.equal(r.iterations, 400)
    assert.equal(r.valid, 200)
    assert.ok(Object.keys(r.imapkit).length > 0)
  })

  test('frame text and imapkit acceptance', () => {
    const { frames } = frameAll([Buffer.from('a LOGIN {3+}\r\nabc x\r\n')])
    assert.equal(frameText(frames[0] as never), 'a LOGIN {3+}\r\nabc x')
    assert.equal(imapkitAccepts('a LOGIN {3+}\r\nabc x'), null)
    assert.match(imapkitAccepts('a ((') as string, /./)
    const streamed = frameAll([
      Buffer.from('a X {300000}\r\n'),
      Buffer.alloc(150000, 0x61),
      Buffer.alloc(150000, 0x61),
      Buffer.from('\r\n'),
    ])
    assert.equal(streamed.frames.length, 1)
    assert.equal(streamed.events.filter((e) => (e as { type: string }).type === 'literal-chunk').length, 1)
    assert.equal(frameAll([Buffer.from(`a ${'x'.repeat(70000)}\r\nb NOOP\r\n`)]).frames.length, 1)
  })

  test('main writes a report and fails on invariant failures only', async () => {
    const dir = tmpDir('imap-fuzz')
    fs.writeFileSync(path.join(dir, 'rfc9051.txt'), RFC)
    const out = new Sink()
    const report = path.join(dir, 'r.json')
    assert.equal(
      await fuzzMain(
        ['--iterations', '50', '--seconds', '10', '--seed', '1', '--rfc-cache', dir, '--report', report, '--base-only'],
        out,
      ),
      0,
    )
    assert.match(out.text, /50 inputs \(25 valid, 25 mutated\).*0 failures/)
    assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).iterations, 50)
  })
})

/** Greets, answers "+" to literals, BAD to commands with BADME, nothing to STALL, OK otherwise. */
function fakeImap(): Promise<{ port: number; close(): void }> {
  const server = net.createServer((sock) => {
    sock.write('* OK fake\r\n')
    let buf = ''
    sock.on('data', (d) => {
      buf += d.toString('latin1')
      for (let eol = buf.indexOf('\r\n'); eol >= 0; eol = buf.indexOf('\r\n')) {
        const line = buf.slice(0, eol)
        buf = buf.slice(eol + 2)
        const tag = line.split(' ')[0]
        if (/\{\d+\}$/.test(line)) {
          const n = Number(/\{(\d+)\}$/.exec(line)?.[1])
          sock.write('+ go\r\n')
          buf = buf.slice(n)
          sock.write(`${tag} OK appended\r\n`)
        } else if (line.includes('STALL')) {
          // no answer
        } else sock.write(`${tag} ${line.includes('BADME') ? 'BAD no' : 'OK done (0.001 + 0.000 secs).'}\r\n`)
      }
    })
    sock.on('error', () => {})
  })
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ port: (server.address() as net.AddressInfo).port, close: () => server.close() }),
    ),
  )
}

describe('Dovecot acceptance diff', () => {
  const servers: { close(): void }[] = []
  after(() => {
    for (const s of servers) s.close()
  })

  test('same answers, differences by class, timeouts reconnect', async () => {
    let connects = 0
    const replies: Record<string, (tag: string) => string | null> = {
      NOOP: (t) => `${t} OK`,
      FETCH: (t) => `${t} BAD Error in IMAP command FETCH: Invalid messageset (0.001 + 0.000 secs).`,
      CAPABILITY: () => null,
    }
    const connect = async (): Promise<Session> => {
      connects++
      return {
        async send(line, tag) {
          const verb = line.toString('latin1').split(' ')[1]?.replace(/\r\n$/, '').toUpperCase() as string
          return (replies[verb] ?? ((t: string) => `${t} OK`))(tag)
        },
        close() {},
      }
    }
    const r = await acceptDiff(connect, { rfc9051: RFC, seed: 2, count: 400 })
    assert.ok(r.sent > 0 && r.same > 0 && r.skipped > 0)
    assert.ok(Object.keys(r.differences).some((k) => k.startsWith('FETCH | ours ok FETCH | dovecot BAD')))
    assert.equal(connects, r.timeouts + 1)
  })

  test('main against a live server, with and without starting a container', async () => {
    const fake = await fakeImap()
    servers.push(fake)
    const s = await dovecotSession(fake.port, 'u')
    assert.equal(await s.send(Buffer.from('Z1 BADME\r\n'), 'Z1'), 'Z1 BAD no')
    s.close()
    const dir = tmpDir('accept')
    fs.writeFileSync(path.join(dir, 'rfc9051.txt'), RFC)
    const docker = path.join(dir, 'docker')
    fs.writeFileSync(docker, `#!${process.execPath}\n`)
    fs.chmodSync(docker, 0o755)
    for (const extra of [[], ['--start-dovecot']]) {
      const out = new Sink()
      const args = [
        '--count',
        '30',
        '--port',
        String(fake.port),
        '--rfc-cache',
        dir,
        '--report',
        path.join(dir, 'r.json'),
        ...extra,
      ]
      assert.equal(await acceptMain(args, out, docker), 0)
      assert.match(out.text, /dovecot acceptance: \d+ sent/)
    }
  })
})
