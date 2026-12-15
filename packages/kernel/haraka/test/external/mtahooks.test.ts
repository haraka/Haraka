import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import type { HookRequest, RegistrationRequest } from '#core'
import { bounded, waitFor } from '@haraka/testing'
import {
  type ReferenceScannerOptions,
  type ScanResult,
  startReferenceScanner,
} from '../../../../../conformance/external/reference-scanner.ts'
import { selfSigned } from '../../../suite/test/pop3/support/server.ts'
import { envelopeAddress } from '#outbound'
import { externalConfigSchema } from '../../src/external/config.ts'
import { mtaHooksPlugin, scannersOf } from '../../src/external/mtahooks/plugin.ts'
import { kit } from '../mailauth/support/kit.ts'
import { Client, memoryQueue, start } from '../support.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-milter-hooks-'))
const cleanup: (() => unknown)[] = []
after(async () => {
  for (const c of cleanup.reverse()) await c()
  fs.rmSync(dir, { recursive: true, force: true })
})

const GTUBE = `XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-${'STANDARD-ANTI-UBE-TEST-EMAIL'}*C.34X`

async function scanner(options: ReferenceScannerOptions = {}) {
  const s = await startReferenceScanner(options)
  cleanup.push(s.close)
  return s
}

async function server(sections: Record<string, Record<string, unknown>>) {
  const queue = memoryQueue()
  const s = await start({ plugins: ['mtahooks'], external: sections }, { queue })
  cleanup.push(s.stop)
  return { ...s, queue }
}

const ask = (c: Client, line: string): Promise<string> => Promise.race([c.send(line), c.closed.then(() => 'closed')])
const MSG = (body = 'hello', extra = '') =>
  `From: <a@x.test>\r\nTo: <b@example.com>\r\nSubject: hi\r\n${extra}\r\n${body}\r\n`

async function send(port: number, opts: { rcpts?: string[]; body?: string } = {}) {
  const c = await Client.connect(port)
  const r: Record<string, string> = { greeting: await c.read() }
  r.ehlo = await ask(c, 'EHLO client.test')
  r.mail = await ask(c, 'MAIL FROM:<a@x.test> BODY=8BITMIME')
  const out: string[] = []
  for (const to of opts.rcpts ?? ['b@example.com']) out.push(await ask(c, `RCPT TO:<${to}>`))
  r.rcpt = out.join('|')
  r.data = await ask(c, 'DATA')
  if (r.data.startsWith('354')) r.dot = await ask(c, `${MSG(opts.body)}.`)
  r.quit = await ask(c, 'QUIT')
  c.close()
  return r
}

const section = (s: { registrationUrl: string; token: string }, extra: Record<string, unknown> = {}) => ({
  registration: s.registrationUrl,
  token: s.token,
  stages: 'rcpt,data',
  properties: '/session,/envelope,/message,/rawMessage',
  grant: ['/action', '/response', '/message/headers', '/ext/org.example.reference max=1024'],
  timeout_ms: 1000,
  ...extra,
})

describe('MTA Hooks client against the reference scanner', () => {
  it('registers, sends the data stage, applies the patch and queues', async () => {
    const sc = await scanner()
    const s = await server({ 'mtahooks.spam': section(sc) })
    const r = await send(s.port)
    assert.match(r.dot as string, /^250/, JSON.stringify(r))
    const reg = [...sc.registrations.values()][0]
    assert.ok(reg)
    const data = sc.hooks.find((h) => h.request.stage === 'data')
    assert.equal(data?.registration, reg.id)
    assert.ok((data?.context.length ?? 0) > 0)
    assert.equal(data?.request.action, 'accept')
    assert.equal(data?.request.decidedBy, 'mta')
    assert.deepEqual(data?.request.envelope?.from, { address: 'a@x.test', parameters: { BODY: '8BITMIME' } })
    assert.equal(data?.request.envelope?.to[0]?.status, 'accepted')
    assert.match(Buffer.from(String(data?.request.rawMessage), 'base64').toString(), /Subject: hi/)
    assert.equal(data?.request.senderAuth, undefined)
    const [q] = [...s.queue.items.values()]
    assert.match(q?.body.toString() ?? '', /^X-Reference-Scanner: clean\r\n/)
  })

  it("names this package's version in the registration and the User-Agent", async () => {
    const { version } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'package.json'), 'utf8'))
    const requests: RegistrationRequest[] = []
    const sc = await scanner({
      confirm: (req) => {
        requests.push(req)
        return req
      },
    })
    const s = await server({ 'mtahooks.spam': section(sc) })
    assert.match((await send(s.port)).dot as string, /^250/)
    assert.equal(requests[0]?.softwareVersion, version)
    assert.equal(requests[0]?.name, 'mx.test')
    assert.deepEqual([...sc.userAgents], [`Haraka/${version}`])
  })

  it('rejects at rcpt and data', async () => {
    const sc = await scanner()
    const s = await server({ 'mtahooks.spam': section(sc) })
    const r = await send(s.port, { rcpts: ['blocked@example.com', 'b@example.com'], body: GTUBE })
    assert.match(r.rcpt as string, /^550 5\.1\.1 Blocked recipient\|250/)
    assert.match(r.dot as string, /^550 5\.7\.1 Spam detected/)
    assert.equal(s.queue.items.size, 0)
  })

  it('discovers the registration endpoint, and deregisters on shutdown', async () => {
    const sc = await scanner()
    const s = await server({ 'mtahooks.spam': { ...section(sc), registration: undefined, discovery: sc.discovery } })
    assert.match((await send(s.port)).dot as string, /^250/)
    const id = [...sc.registrations.keys()][0]
    await s.stop()
    assert.deepEqual(sc.deleted, [id])
  })

  it('speaks NDJSON over a unix socket', async () => {
    const sc = await scanner({ path: path.join(dir, 'scanner.sock') })
    const s = await server({
      'mtahooks.local': {
        socket: sc.socket,
        stages: 'rcpt,data',
        properties: '/envelope,/rawMessage',
        grant: ['/action', '/response', '/message/headers', '/ext/org.example.reference'],
      },
    })
    const r = await send(s.port, { rcpts: ['blocked@example.com', 'b@example.com'] })
    assert.match(r.rcpt as string, /^550 5\.1\.1 Blocked recipient\|250/)
    assert.match(r.dot as string, /^250/)
    assert.match([...s.queue.items.values()][0]?.body.toString() ?? '', /^X-Reference-Scanner: clean/)
    assert.equal(sc.hooks[0]?.request.session, undefined)
  })

  it('uses HTTPS with a private CA and a client certificate', async () => {
    const { key, cert } = selfSigned()
    fs.writeFileSync(path.join(dir, 'key.pem'), key)
    fs.writeFileSync(path.join(dir, 'cert.pem'), cert)
    const sc = await scanner({ tls: { key, cert, clientCa: cert } })
    const s = await server({
      'mtahooks.tls': {
        ...section(sc),
        token: undefined,
        cert: path.join(dir, 'cert.pem'),
        key: path.join(dir, 'key.pem'),
        ca: path.join(dir, 'cert.pem'),
      },
    })
    assert.match((await send(s.port)).dot as string, /^250/)
    assert.equal(sc.hooks.length, 2)
  })

  it('refuses plain HTTP to a non-loopback scanner and a registration on another origin', async () => {
    const s = await server({
      'mtahooks.far': { registration: 'http://192.0.2.1/v1/registrations', token: 't', on_failure: 'tempfail' },
    })
    assert.match((await send(s.port)).dot as string, /^451 4\.3\.0/)
    assert.match(s.log.text(), /needs https/)
  })
})

describe('MTA Hooks chains, grants and actions', () => {
  /** A scanner answering every request with `patch(request)`. */
  const scripted = (patch: (r: HookRequest) => ScanResult, extra: ReferenceScannerOptions = {}) =>
    scanner({ ...extra, scan: (r) => patch(r) })

  it("runs scanners in order; the second sees the first one's edits; a terminal action ends the chain", async () => {
    const first = await scripted((r) =>
      r.stage === 'data'
        ? [
            { op: 'add', path: '/message/headers/-', value: { name: 'X-First', value: ' 1' } },
            { op: 'add', path: '/ext/org.example.first', value: { score: 1 } },
          ]
        : [],
    )
    const seen: HookRequest[] = []
    const second = await scripted((r) => {
      seen.push(r)
      return r.stage === 'data' ? [{ op: 'replace', path: '/action', value: 'reject' }] : []
    })
    const third = await scripted(() => [])
    const s = await server({
      'mtahooks.one': section(first, { grant: ['/message/headers', '/ext/org.example.first'] }),
      'mtahooks.two': section(second, { properties: '/message/headers,/ext' }),
      'mtahooks.three': section(third),
    })
    const r = await send(s.port)
    assert.match(r.dot as string, /^550 /)
    const data = seen.find((x) => x.stage === 'data')
    assert.ok(data?.message?.headers.some((h) => h.name === 'X-First'))
    assert.deepEqual(data?.ext?.['org.example.first'], { score: 1 })
    assert.equal(third.hooks.filter((h) => h.request.stage === 'data').length, 0)
  })

  it('refuses a patch beyond its grants, or that lowers the action without relax', async () => {
    const cases: [string, ScanResult, Record<string, unknown>, RegExp][] = [
      [
        'ungranted path',
        [{ op: 'add', path: '/message/headers/0', value: { name: 'X', value: ' y' } }],
        { grant: ['/action'] },
        /is not granted/,
      ],
      [
        'value not allowed',
        [{ op: 'replace', path: '/action', value: 'discard' }],
        { grant: ['/action values=reject|quarantine'] },
        /not an allowed value/,
      ],
      ['immutable', [{ op: 'replace', path: '/stage', value: 'mail' }], {}, /cannot change/],
      [
        'test on unsent',
        [{ op: 'test', path: '/senderAuth', value: null }],
        { properties: '/envelope' },
        /was not sent/,
      ],
      ['failed test', [{ op: 'test', path: '/action', value: 'reject' }], {}, /test failed/],
      [
        'malformed header',
        [{ op: 'add', path: '/message/headers/0', value: { name: 'X', value: ' a\r\nB: c' } }],
        {},
        /malformed/,
      ],
    ]
    for (const [what, patch, extra, why] of cases) {
      const sc = await scripted((r) => (r.stage === 'data' ? patch : []))
      const s = await server({ 'mtahooks.p': section(sc, extra) })
      assert.match((await send(s.port)).dot as string, /^250/, what)
      assert.match(s.log.text(), why, what)
      const strict = await server({ 'mtahooks.p': section(sc, { ...extra, on_failure: 'tempfail' }) })
      assert.match((await send(strict.port)).dot as string, /^451 4\.3\.0/, what)
    }
  })

  it('keeps a quarantine stricter-only; relax lets a later scanner accept', async () => {
    const hold = await scripted((r) =>
      r.stage === 'mail' ? [{ op: 'replace', path: '/action', value: 'quarantine' }] : [],
    )
    const lenient = await scripted((r) =>
      r.stage === 'data' ? [{ op: 'replace', path: '/action', value: 'accept' }] : [],
    )
    const strict = await server({ 'mtahooks.a': section(hold, { stages: 'mail' }), 'mtahooks.b': section(lenient) })
    assert.match((await send(strict.port)).dot as string, /^250/)
    assert.equal(strict.queue.items.size, 0)
    assert.match(strict.log.text(), /needs relax/)
    const relaxed = await server({
      'mtahooks.a': section(hold, { stages: 'mail' }),
      'mtahooks.b': section(lenient, { grant: ['/action relax'] }),
    })
    assert.match((await send(relaxed.port)).dot as string, /^250/)
    assert.equal(relaxed.queue.items.size, 1)
  })

  it('discards recipients and messages, adds recipients and changes the sender', async () => {
    const sc = await scripted((r) => {
      if (r.stage === 'rcpt' && r.envelope?.to.at(-1)?.address === 'c@example.com')
        return [{ op: 'replace', path: '/action', value: 'discard' }]
      if (r.stage === 'data')
        return [
          {
            op: 'add',
            path: '/envelope/to/-',
            value: {
              address: 'archive@example.com',
              parameters: {},
              status: 'accepted',
              response: null,
              decidedBy: 'mta',
              expansion: null,
            },
          },
          { op: 'replace', path: '/envelope/from/address', value: 'bounce@x.test' },
        ]
      return []
    })
    const s = await server({ 'mtahooks.p': section(sc, { grant: ['/action', '/envelope'] }) })
    assert.match((await send(s.port, { rcpts: ['b@example.com', 'c@example.com'] })).dot as string, /^250/)
    const rcpts = [...s.queue.items.values()].flatMap((x) => x.item.rcpts.map((r) => String(r.address))).sort()
    assert.deepEqual(rcpts, ['<archive@example.com>', '<b@example.com>'])
    assert.equal(String([...s.queue.items.values()][0]?.item.mailFrom), '<bounce@x.test>')
    for (const stage of ['mail', 'data']) {
      const d = await scripted((r) => (r.stage === stage ? [{ op: 'replace', path: '/action', value: 'discard' }] : []))
      const s2 = await server({ 'mtahooks.p': section(d, { stages: 'mail,data' }) })
      assert.match((await send(s2.port)).dot as string, /^250/)
      assert.equal(s2.queue.items.size, 0, stage)
    }
    const all = await scripted((r) =>
      r.stage === 'rcpt' ? [{ op: 'replace', path: '/action', value: 'discard' }] : [],
    )
    const s3 = await server({ 'mtahooks.p': section(all) })
    assert.match((await send(s3.port)).dot as string, /^250/)
    assert.equal(s3.queue.items.size, 0)
  })

  it('maps reject, tempfail and disconnect replies, at connect too, and delays', async () => {
    const cases: [string, readonly unknown[], string, RegExp][] = [
      [
        'connect',
        [
          { op: 'replace', path: '/action', value: 'reject' },
          { op: 'replace', path: '/response', value: { code: 554, enhancedCode: '5.7.1', message: 'go away' } },
        ],
        'greeting',
        /^554 go away/,
      ],
      ['connect', [{ op: 'replace', path: '/action', value: 'reject' }], 'greeting', /^554 Service unavailable/],
      ['ehlo', [{ op: 'replace', path: '/action', value: 'disconnect' }], 'ehlo', /^421 Closing connection/],
      [
        'mail',
        [
          { op: 'replace', path: '/action', value: 'reject' },
          { op: 'replace', path: '/response', value: { code: 450, enhancedCode: '5.1.1', message: 'later' } },
        ],
        'mail',
        /^450 4\.7\.1 later/,
      ],
      [
        'mail',
        [
          { op: 'replace', path: '/action', value: 'reject' },
          { op: 'replace', path: '/response', value: { code: 250, message: 'odd' } },
        ],
        'mail',
        /^550 5\.7\.1 Rejected/,
      ],
      [
        'rcpt',
        [
          { op: 'replace', path: '/action', value: 'disconnect' },
          { op: 'replace', path: '/response', value: { code: 421, enhancedCode: '4.7.0', message: 'bye' } },
        ],
        'rcpt',
        /^421 4\.7\.0 bye/,
      ],
      ['data', [{ op: 'replace', path: '/action', value: 'quarantine' }], 'dot', /^250/],
      ['connect', [{ op: 'add', path: '/response/delayMs', value: 50 }], 'greeting', /^220/],
    ]
    for (const [stage, patch, where, want] of cases) {
      const sc = await scripted((r) => (r.stage === stage ? (patch as ScanResult) : []))
      const s = await server({ 'mtahooks.p': section(sc, { stages: stage, grant: ['/action', '/response'] }) })
      const r = await send(s.port)
      assert.match(r[where] ?? '', want, `${stage} ${JSON.stringify(patch)}`)
    }
  })

  it('ends a scanner delay when the hook signal aborts', async () => {
    const sc = await scripted((r) =>
      r.stage === 'mail' ? [{ op: 'add', path: '/response/delayMs', value: 20_000 }] : [],
    )
    const parsed = await externalConfigSchema['~standard'].validate({
      'mtahooks.p': section(sc, { stages: 'mail', grant: ['/response'] }),
    })
    const k = kit({}, [])
    const session = k.session({ ip: '192.0.2.9', helo: 'client.test' })
    const txn = k.transaction(session)
    Object.assign(txn, { mailFrom: envelopeAddress('a@x.test') })
    const ac = new AbortController()
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined }
    const ctx = {
      config: (parsed as { value: unknown }).value,
      services: {},
      session,
      txn,
      log,
      results: { add: () => undefined },
      signal: ac.signal,
    }
    const hook = (mtaHooksPlugin.hooks as { mail: (c: unknown) => Promise<unknown> }).mail(ctx)
    await waitFor(() => sc.hooks.length > 0, 'the mail stage to reach the scanner')
    ac.abort()
    // a hang guard below the scanner's 20 s delay, not a speed limit
    await bounded(hook, 'the mail hook to end', 15_000)
    for (const s of scannersOf(ctx as never).values()) await s.close()
  })

  it('applies onFailure to timeouts, errors, rate limits and failed registrations; re-registers after 404', async () => {
    const hang = await scripted(() => 'hang')
    const broken = await scripted(() => ({ status: 500, code: 'INTERNAL_ERROR' }))
    const limited = await scripted(() => ({ status: 429, code: 'RATE_LIMITED', retryAfter: 60 }))
    for (const sc of [hang, broken, limited]) {
      const s = await server({ 'mtahooks.p': section(sc, { timeout_ms: 200, on_failure: 'tempfail' }) })
      assert.match((await send(s.port)).rcpt as string, /^451 4\.3\.0/)
    }
    const atConnect = await server({ 'mtahooks.p': section(broken, { stages: 'connect', on_failure: 'tempfail' }) })
    assert.match((await send(atConnect.port)).greeting as string, /^421 /)
    const wrong = await scanner()
    const s = await server({ 'mtahooks.p': section(wrong, { token: 'wrong', on_failure: 'tempfail' }) })
    assert.match((await send(s.port)).rcpt as string, /^451 4\.3\.0/)
    assert.match(s.log.text(), /registration failed: registration: HTTP 401 INVALID_CREDENTIALS/)
    const forgetful = await scanner()
    const s2 = await server({ 'mtahooks.p': section(forgetful) })
    await send(s2.port)
    for (const id of [...forgetful.registrations.keys()]) forgetful.forget(id)
    assert.match((await send(s2.port)).dot as string, /^250/)
    assert.equal(forgetful.registrations.size, 1)
  })

  it('takes a narrowed registration and refuses a widened one', async () => {
    const narrow = await scanner({
      confirm: (req) => ({
        ...req,
        subscriptions: req.subscriptions.map((sub) => ({ ...sub, properties: ['/envelope'] })),
      }),
    })
    const s = await server({ 'mtahooks.p': section(narrow) })
    await send(s.port)
    assert.equal(narrow.hooks.at(-1)?.request.message, undefined)
    const wide = await scanner({
      confirm: (req) => ({
        ...req,
        subscriptions: req.subscriptions.map((sub) => ({ ...sub, grants: [...sub.grants, { path: '/session' }] })),
      }),
    })
    const s2 = await server({ 'mtahooks.p': section(wide, { on_failure: 'tempfail' }) })
    assert.match((await send(s2.port)).rcpt as string, /^451 4\.3\.0/)
    assert.match(s2.log.text(), /widened the grants/)
  })

  it('registers again before the registration expires', async () => {
    const sc = await scanner({ expiresInMs: 1200 })
    const s = await server({ 'mtahooks.p': section(sc) })
    await send(s.port)
    await waitFor(() => sc.deleted.length === 1, 'the old registration deleted after the renewal')
    assert.equal(sc.registrations.size, 1)
    assert.match((await send(s.port)).dot as string, /^250/)
  })

  it('removes and edits header fields, writes findings, and passes session data to the transaction', async () => {
    const seen: HookRequest[] = []
    const first = await scripted((r) => {
      if (r.stage === 'connect') return [{ op: 'add', path: '/ext/org.example.session', value: { seen: true } }]
      if (r.stage !== 'data') return []
      const i = (r.message?.headers ?? []).findIndex((h) => h.name === 'Subject')
      const dup = (r.message?.headers ?? []).findIndex((h) => h.name === 'X-Dup')
      return [
        { op: 'remove', path: `/message/headers/${i}` },
        { op: 'remove', path: `/message/headers/${dup - 1}` },
        { op: 'add', path: '/message/headers/-', value: { name: 'Subject', value: ' [tagged] hi' } },
        { op: 'add', path: '/ext/com.harakamail/findings/one', value: { score: 3 } },
        { op: 'replace', path: '/envelope/from/address', value: null },
      ]
    })
    const second = await scripted((r) => {
      seen.push(r)
      return []
    })
    const s = await server({
      'mtahooks.one': section(first, {
        stages: 'connect,ehlo,data',
        properties: '/message/headers',
        grant: ['/message/headers', '/ext/com.harakamail/findings/one', '/ext/org.example.session', '/envelope/from'],
      }),
      'mtahooks.two': section(second, { stages: 'ehlo,data', properties: '/ext,/message/headers' }),
    })
    const c = await Client.connect(s.port)
    await c.read()
    await ask(c, 'HELO client.test')
    await ask(c, 'MAIL FROM:<a@x.test>')
    await ask(c, 'RCPT TO:<b@example.com>')
    await ask(c, 'DATA')
    assert.match(await ask(c, `${MSG('hello', 'X-Dup: same\r\nX-Other: o\r\nX-Dup: same\r\n')}.`), /^250/)
    c.close()
    const data = seen.find((r) => r.stage === 'data')
    assert.deepEqual(data?.ext?.['org.example.session'], { seen: true })
    assert.deepEqual((data?.ext?.['com.harakamail']?.findings as Record<string, unknown>)?.one, { score: 3 })
    assert.equal(seen.find((r) => r.stage === 'ehlo')?.stage, 'ehlo')
    const [q] = [...s.queue.items.values()]
    const text = q?.body.toString() ?? ''
    assert.match(text, /Subject: \[tagged\] hi\r\n\r\n/)
    assert.doesNotMatch(text, /Subject: hi/)
    assert.match(text, /From: <a@x\.test>\r\nTo: <b@example\.com>\r\nX-Other: o\r\nX-Dup: same\r\nSubject/)
    assert.equal(String(q?.item.mailFrom), '<>')
  })

  it('applies a filter, discards a recipient at data, and uses default texts', async () => {
    const sc = await scripted((r) => {
      if (r.stage === 'rcpt')
        return [
          { op: 'replace', path: '/action', value: 'reject' },
          { op: 'replace', path: '/response', value: { code: 451, enhancedCode: '4.2.0', message: '' } },
        ]
      if (r.stage === 'data') return [{ op: 'replace', path: '/envelope/to/0/status', value: 'discarded' }]
      return []
    })
    const s = await server({
      'mtahooks.p': section(sc, {
        filter: '{"envelopeTo": "*@limited.test"}',
        grant: ['/action', '/response', '/envelope'],
      }),
    })
    const r = await send(s.port, { rcpts: ['x@limited.test', 'b@example.com'] })
    assert.match(r.rcpt as string, /^451 4\.2\.0 Try again later\|250/)
    assert.match(r.dot as string, /^250/)
    assert.equal(sc.hooks.filter((h) => h.request.stage === 'rcpt').length, 1)
    assert.equal(s.queue.items.size, 1)
    const bye = await scripted(() => [
      { op: 'replace', path: '/action', value: 'disconnect' },
      { op: 'replace', path: '/response', value: { code: 421, message: '' } },
    ])
    const s2 = await server({ 'mtahooks.p': section(bye, { stages: 'mail' }) })
    assert.match((await send(s2.port)).mail as string, /^421 4\.7\.0 Closing connection/)
    const no = await scripted(() => [
      { op: 'replace', path: '/action', value: 'reject' },
      { op: 'replace', path: '/response', value: { code: 553, message: '' } },
    ])
    const s3 = await server({ 'mtahooks.p': section(no, { stages: 'mail' }) })
    assert.match((await send(s3.port)).mail as string, /^553 5\.7\.1 Rejected/)
  })

  it('runs a scanner itself under the permission model and talks NDJSON to it', async () => {
    const root = path.resolve(import.meta.dirname, '../../../../..')
    const s = await server({
      'mtahooks.child': {
        command: `node ${path.join(root, 'conformance/external/reference-scanner.ts')}`,
        allow_fs_read: root,
        stages: 'data',
        properties: '/rawMessage',
        grant: ['/action', '/response', '/message/headers', '/ext/org.example.reference'],
        timeout_ms: 2000,
      },
    })
    assert.match((await send(s.port, { body: GTUBE })).dot as string, /^550 5\.7\.1 Spam detected/)
    assert.match((await send(s.port)).dot as string, /^250/)
    assert.match([...s.queue.items.values()][0]?.body.toString() ?? '', /^X-Reference-Scanner: clean/)
    assert.match(s.log.text(), /mtahooks child: \[boot\] MTA Hooks reference scanner on unix:/)
  })

  it('restarts a scanner that exits, as `restart` says', async () => {
    const s = await server({
      'mtahooks.crash': { command: 'node -e process.exit(1)', restart: 'on-failure' },
      'mtahooks.once': { command: 'node -e process.exit(0)', restart: 'on-failure' },
      'mtahooks.missing': { command: '/nonexistent/scanner', restart: 'never' },
    })
    const exits = (label: string) =>
      s.log.records.filter((r) => new RegExp(`^mtahooks ${label}: scanner \\d+ exited`).test(r.msg)).length
    await waitFor(
      () => exits('crash') >= 2 && exits('once') >= 1,
      'the crashed scanner restarted, and the other exited',
    )
    assert.match(s.log.text(), /mtahooks missing: cannot start \/nonexistent\/scanner/)
  })

  it('replaces the whole message through rawMessage', async () => {
    const replacement = Buffer.from(
      'From: <a@x.test>\r\nSubject: rewritten\r\nX-Folded: a\r\n b\r\n\r\nnew body\r\n',
    ).toString('base64')
    const sc = await scripted((r) =>
      r.stage === 'data' ? [{ op: 'replace', path: '/rawMessage', value: replacement }] : [],
    )
    const s = await server({ 'mtahooks.p': section(sc, { grant: ['/rawMessage'] }) })
    assert.match((await send(s.port)).dot as string, /^250/)
    const text = [...s.queue.items.values()][0]?.body.toString() ?? ''
    assert.equal(text, 'From: <a@x.test>\r\nSubject: rewritten\r\nX-Folded: a\r\n b\r\n\r\nnew body\r\n')
  })
})
