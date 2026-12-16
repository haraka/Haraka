import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import type { HookRequest, Registration, RegistrationRequest, Subscription } from '#core'
import { bounded, waitFor } from '@haraka/testing'
import { startReferenceScanner } from '../../../../../conformance/external/reference-scanner.ts'
import { externalConfigSchema } from '../../src/external/config.ts'
import { applyHeaders, scannersOf } from '../../src/external/mtahooks/plugin.ts'
import { Headers } from '../../src/smtp/headers.ts'
import { matches } from '../../src/external/mtahooks/filter.ts'
import { applyPatch, parsePointer } from '../../src/external/mtahooks/patch.ts'
import { permissionArgs, shouldRestart, spawnScanner } from '../../src/external/mtahooks/runner.ts'
import { checkConfirmed, Scanner } from '../../src/external/mtahooks/scanner.ts'
import { buildState, project } from '../../src/external/mtahooks/state.ts'
import { httpTransport, ndjsonTransport } from '../../src/external/mtahooks/transport.ts'
import { changedLocations, grantFor, invalidPatch, unsentRead, wildcard } from '../../src/external/mtahooks/validate.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-milter-hookunits-'))
const cleanup: (() => unknown)[] = []
after(async () => {
  for (const c of cleanup.reverse()) await c()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('JSON Patch (RFC 6902)', () => {
  const doc = { a: { b: 'c' }, list: [1, 2, 3], 'x/y': { '~z': 1 } }
  it('applies every operation to a copy', () => {
    const out = applyPatch(doc, [
      { op: 'add', path: '/a/d', value: 'e' },
      { op: 'add', path: '/list/-', value: 4 },
      { op: 'add', path: '/list/0', value: 0 },
      { op: 'remove', path: '/list/1' },
      { op: 'replace', path: '/a/b', value: 'C' },
      { op: 'move', from: '/a/d', path: '/moved' },
      { op: 'copy', from: '/list', path: '/copy' },
      { op: 'test', path: '/x~1y/~0z', value: 1 },
      { op: 'remove', path: '/x~1y' },
    ])
    assert.deepEqual(out, { a: { b: 'C' }, list: [0, 2, 3, 4], moved: 'e', copy: [0, 2, 3, 4] })
    assert.deepEqual(doc.list, [1, 2, 3])
    assert.deepEqual(applyPatch(doc, [{ op: 'add', path: '', value: [] }]), [])
    assert.deepEqual(parsePointer(''), [])
  })

  it('refuses what RFC 6902 refuses', () => {
    const bad: [unknown, RegExp][] = [
      [{}, /an array/],
      [[null], /bad operation/],
      [[{ op: 'add', path: 'a', value: 1 }], /bad JSON pointer/],
      [[{ op: 'add', path: '/list/x', value: 1 }], /bad array index/],
      [[{ op: 'add', path: '/list/9', value: 1 }], /out of range/],
      [[{ op: 'replace', path: '/list/3', value: 1 }], /out of range/],
      [[{ op: 'add', path: '/nope/x', value: 1 }], /path not found/],
      [[{ op: 'add', path: '/a/b/c', value: 1 }], /path not found/],
      [[{ op: 'add', path: '/list/1/x', value: 1 }], /path not found/],
      [[{ op: 'remove', path: '' }], /whole document/],
      [[{ op: 'remove', path: '/a/zz' }], /path not found/],
      [[{ op: 'replace', path: '/zz', value: 1 }], /path not found/],
      [[{ op: 'move', from: '/a', path: '/a/b' }], /into itself/],
      [[{ op: 'test', path: '/a/b', value: 'x' }], /test failed/],
      [[{ op: 'frob', path: '/a' }], /unknown operation/],
      [[{ op: 'add', path: '/__proto__/polluted', value: true }], /forbidden|prototype/i],
      [[{ op: 'add', path: '/a/__proto__', value: {} }], /forbidden|prototype/i],
      [[{ op: 'add', path: '/a/constructor', value: {} }], /forbidden|prototype/i],
      [[{ op: 'add', path: '/a/prototype', value: {} }], /forbidden|prototype/i],
    ]
    for (const [ops, want] of bad) assert.throws(() => applyPatch(doc, ops as never), want, JSON.stringify(ops))
  })
})

const sub = (over: Partial<Subscription> = {}): Subscription => ({
  stages: ['data'],
  properties: ['/envelope', '/message'],
  grants: [{ path: '/action' }, { path: '/response' }, { path: '/message/headers' }, { path: '/envelope' }],
  ...over,
})

const base = (stage = 'data'): HookRequest =>
  ({
    stage,
    action: 'accept',
    decidedBy: 'mta',
    response: { code: 250, enhancedCode: '2.0.0', message: 'ok', delayMs: null },
    timestamp: '2026-11-30T00:00:00Z',
    timeoutMs: 1000,
    traceId: 't1',
    envelope: {
      from: { address: 'a@x.test', parameters: {} },
      to: [
        { address: 'b@x.test', parameters: {}, status: 'accepted', response: null, decidedBy: 'mta', expansion: null },
      ],
    },
    message: { size: 10, headers: [{ name: 'Subject', value: ' hi' }] },
    ext: { 'com.harakamail': { findings: {} }, 'org.example.a': { n: 1 } },
  }) as unknown as HookRequest

const b64 = (s: string) => Buffer.from(s).toString('base64')

describe('patch validation (§6.2)', () => {
  const check = (ops: unknown[], s = sub(), stage = 'data', label = 'spam') => {
    const before = base(stage)
    return invalidPatch(before, applyPatch(before, ops as never), s, label)
  }

  it('accepts granted, well-formed changes', () => {
    assert.equal(check([{ op: 'replace', path: '/action', value: 'reject' }]), null)
    const lf = {
      ...base(),
      message: { size: 1, headers: [{ name: 'X-Lf', value: ' a\n\tb' }] },
    } as unknown as HookRequest
    assert.equal(
      invalidPatch(lf, applyPatch(lf, [{ op: 'replace', path: '/action', value: 'reject' }]), sub(), 'spam'),
      null,
    )
    assert.equal(check([{ op: 'add', path: '/message/headers/0', value: { name: 'X', value: ' a\r\n b' } }]), null)
    assert.equal(
      check(
        [{ op: 'add', path: '/ext/com.harakamail/findings/spam', value: { score: 1 } }],
        sub({ grants: [{ path: '/ext' }] }),
      ),
      null,
    )
  })

  it('names what makes a patch invalid', () => {
    const cases: [unknown[], Partial<Subscription>, string, RegExp][] = [
      [[{ op: 'replace', path: '/traceId', value: 'x' }], { grants: [{ path: '/traceId' }] }, 'data', /cannot change/],
      [[{ op: 'replace', path: '/envelope/to/0/decidedBy', value: 'x' }], {}, 'data', /cannot change/],
      [
        [{ op: 'replace', path: '/message/size', value: 1 }],
        { grants: [{ path: '/message' }] },
        'data',
        /cannot be changed by a scanner/,
      ],
      [
        [{ op: 'replace', path: '/action', value: 'quarantine' }],
        { grants: [{ path: '/action', values: ['reject'] }] },
        'data',
        /not an allowed value/,
      ],
      [
        [{ op: 'add', path: '/ext/org.example.a/big', value: 'x'.repeat(50) }],
        { grants: [{ path: '/ext/org.example.a', max: 20 }] },
        'data',
        /exceeds 20/,
      ],
      [
        [{ op: 'add', path: '/response/delayMs', value: 9000 }],
        { grants: [{ path: '/response/delayMs', max: 5000 }] },
        'data',
        /exceeds 5000/,
      ],
      [
        [{ op: 'add', path: '/ext/com.harakamail/findings/other', value: {} }],
        { grants: [{ path: '/ext' }] },
        'data',
        /writes only/,
      ],
      [[{ op: 'replace', path: '/action', value: 'quarantine' }], {}, 'connect', /not permitted at connect/],
      [[{ op: 'replace', path: '/response', value: { code: 'x', message: '' } }], {}, 'data', /response is malformed/],
      [[{ op: 'replace', path: '/response/message', value: 'a\r\nb' }], {}, 'data', /response is malformed/],
      [[{ op: 'replace', path: '/response/enhancedCode', value: '9.9' }], {}, 'data', /response is malformed/],
      [[{ op: 'replace', path: '/response/delayMs', value: 1.5 }], {}, 'data', /response is malformed/],
      [[{ op: 'remove', path: '/envelope/to/0' }], {}, 'data', /cannot be removed/],
      [[{ op: 'replace', path: '/envelope/to/0/address', value: 'nope' }], {}, 'data', /not an address/],
      [
        [{ op: 'add', path: '/envelope/to/-', value: { address: 'c@x.test', status: 'accepted' } }],
        {},
        'rcpt',
        /cannot be added at rcpt/,
      ],
      [
        [{ op: 'add', path: '/envelope/to/-', value: { address: 'c@x.test', status: 'failed' } }],
        {},
        'data',
        /cannot be added at data/,
      ],
      [[{ op: 'replace', path: '/envelope/to/0/status', value: 'failed' }], {}, 'data', /accepted → failed/],
      [
        [{ op: 'replace', path: '/envelope/to/0/address', value: 'c@x.test' }],
        {},
        'mail',
        /cannot be rewritten at mail/,
      ],
      [
        [{ op: 'replace', path: '/envelope/from/address', value: 'bad' }],
        {},
        'data',
        /envelope\/from is not an address/,
      ],
      [
        [{ op: 'replace', path: '/envelope/from/address', value: 'a@b..test' }],
        {},
        'data',
        /envelope\/from is not an address/,
      ],
      [
        [{ op: 'replace', path: '/envelope/to/0/address', value: 'c@-x.test' }],
        {},
        'data',
        /recipient 0 is not an address/,
      ],
      [[{ op: 'add', path: '/message/headers/0', value: { name: 'Bad Name', value: ' x' } }], {}, 'data', /malformed/],
      [
        [{ op: 'add', path: '/rawMessage', value: 'not base64!' }],
        { grants: [{ path: '/rawMessage' }] },
        'data',
        /rawMessage is not base64/,
      ],
      [
        [{ op: 'add', path: '/rawMessage', value: b64('no separator') }],
        { grants: [{ path: '/rawMessage' }] },
        'data',
        /no header block/,
      ],
      [
        [{ op: 'add', path: '/rawMessage', value: b64('Bad Name: x\r\n\r\nb') }],
        { grants: [{ path: '/rawMessage' }] },
        'data',
        /malformed header field/,
      ],
      [
        [
          { op: 'add', path: '/rawMessage', value: b64('A: b\r\n\r\nc') },
          { op: 'add', path: '/message/headers/0', value: { name: 'X', value: ' y' } },
        ],
        { grants: [{ path: '/rawMessage' }, { path: '/message/headers' }] },
        'data',
        /not both/,
      ],
    ]
    for (const [ops, over, stage, want] of cases)
      assert.match(check(ops, sub(over), stage) ?? 'valid', want, JSON.stringify(ops))
  })

  it('finds the most specific grant and matches wildcards', () => {
    const grants = [{ path: '/envelope' }, { path: '/envelope/to/*/route' }, { path: '/envelope/to/0/route', max: 1 }]
    assert.equal(grantFor(grants, ['envelope', 'to', '0', 'route', 'name'])?.max, 1)
    assert.equal(grantFor(grants, ['envelope', 'to', '1', 'route'])?.path, '/envelope/to/*/route')
    assert.equal(grantFor([{ path: '/a/*' }, { path: '/a/b' }], ['a', 'b'])?.path, '/a/b')
    assert.equal(grantFor([{ path: '/a/b' }, { path: '/a/*' }], ['a', 'b'])?.path, '/a/b')
    assert.equal(grantFor(grants, ['action']), undefined)
    assert.ok(wildcard('vpn-*', 'vpn-partner'))
    assert.ok(!wildcard('a.b', 'aXb'))
    assert.ok(wildcard('*', '') && wildcard('a*b*c', 'aXbYbc') && wildcard('a**', 'a') && wildcard('x', 'x'))
    assert.ok(!wildcard('a*a', 'a') && !wildcard('*b', 'ba') && !wildcard('a*b*c', 'acb') && !wildcard('x', 'y'))
    assert.ok(wildcard('*.example', 'line\nbreak.example'))
    // exponential before (a regex of `.*` runs): now one pass of indexOf
    assert.ok(!wildcard(`${'*a'.repeat(30)}*b`, 'a'.repeat(100_000)))
    assert.deepEqual(changedLocations({ a: new Uint8Array([1]) }, { a: new Uint8Array([2]) }), [['a']])
    assert.deepEqual(changedLocations([1, { x: 1 }], [1, { x: 2 }, 3]), [['1', 'x'], ['2']])
    assert.equal(
      unsentRead([{ op: 'copy', from: '/session', path: '/ext/x' }], sub()),
      'copy reads /session, which was not sent',
    )
    assert.equal(unsentRead([{ op: 'test', path: '/action', value: 'accept' }], sub()), null)
  })
})

describe('filters (§4.1.1)', () => {
  const state = {
    ...base(),
    rawMessage: Buffer.from('Subject: hi\r\n\r\nthe body text\r\n').toString('base64'),
    session: { client: { ip: '192.0.2.7' }, server: { port: 25 }, tls: null, auth: { login: 'alice@x.test' } },
    message: {
      size: 500,
      headers: [
        { name: 'From', value: ' Alice <a@x.test>' },
        { name: 'To', value: ' b@x.test' },
        { name: 'Subject', value: ' Hello there' },
        { name: 'X-Flag', value: ' on' },
      ],
    },
  } as unknown as HookRequest
  it('evaluates conditions and operators', () => {
    const yes = [
      null,
      { from: 'alice' },
      { to: 'b@x' },
      { subject: 'hello' },
      { body: 'body text' },
      { text: 'there' },
      { header: ['x-flag'] },
      { header: ['X-Flag', 'on'] },
      { minSize: 100, maxSize: 1000 },
      { envelopeFrom: 'a@X.TEST' },
      { envelopeFrom: '*@x.test' },
      { envelopeTo: 'b@*' },
      { clientIp: '192.0.2.0/24' },
      { clientIp: '192.0.2.7' },
      { serverPort: 25 },
      { tls: false },
      { authenticated: true },
      { authLogin: 'alice@*' },
      { operator: 'AND', conditions: [{ from: 'alice' }, { tls: false }] },
      { operator: 'OR', conditions: [{ from: 'nobody' }, { tls: false }] },
      { operator: 'NOT', conditions: [{ from: 'nobody' }] },
    ]
    for (const f of yes) assert.equal(matches(f as never, state), true, JSON.stringify(f))
    const no = [
      { cc: 'x' },
      { bcc: 'x' },
      { hasAttachment: true },
      { envelopeFrom: 'A@x.test' },
      { envelopeFrom: 'x' },
      { clientIp: '198.51.100.0/24' },
      { clientIp: 'not-an-ip/99' },
      { minSize: 1000 },
      { operator: 'AND', conditions: [{ from: 'alice' }, { tls: true }] },
    ]
    for (const f of no) assert.equal(matches(f as never, state), false, JSON.stringify(f))
    const early = { stage: 'connect' } as HookRequest
    for (const f of [
      { subject: 'x' },
      { body: 'x' },
      { text: 'x' },
      { header: ['x'] },
      { maxSize: 5 },
      { clientIp: '0.0.0.0/0' },
      { tls: false },
      { authLogin: '*' },
      { envelopeTo: '*' },
    ])
      assert.equal(matches(f as never, early), false, JSON.stringify(f))
    assert.equal(matches({ operator: 'NOT', conditions: [{ subject: 'x' }] }, early), true)
  })
})

describe('request projection (§5.2)', () => {
  it('sends the always-sent properties and what the paths cover, with wildcards', () => {
    const s = base()
    const p = project(s, ['/envelope/to/*/address', '/ext/org.example.a', '/nothing/here'])
    assert.deepEqual(Object.keys(p).sort(), [
      'action',
      'decidedBy',
      'envelope',
      'ext',
      'response',
      'stage',
      'timeoutMs',
      'timestamp',
    ])
    assert.deepEqual(p.envelope, { to: [{ address: 'b@x.test' }] })
    assert.deepEqual(p.ext, { 'org.example.a': { n: 1 } })
    const two = {
      ...s,
      envelope: { ...s.envelope, to: [...(s.envelope?.to ?? []), { address: 'c@x.test', status: 'accepted' }] },
    } as HookRequest
    assert.deepEqual(project(two, ['/envelope/to/1/address', '/envelope/to/0/status']).envelope, {
      to: [{ status: 'accepted' }, { address: 'c@x.test' }],
    })
  })
})

describe('external.ini [mtahooks.*]', () => {
  const validate = (v: unknown) => externalConfigSchema['~standard'].validate(v)
  it('builds the registration spec', async () => {
    const r = (await validate({
      'mtahooks.spam': {
        discovery: 'https://s.test/.well-known/mta-hooks',
        token: 't',
        grant: '/ext/org.example.spam values=a|b* max=10 relax',
        filter: '{"authenticated": false}',
        name: 'mx1.test',
      },
      'mtahooks.av': { socket: 'unix:/run/av.sock', stages: 'mail,data' },
      'mtahooks.c': { registration: 'https://s.test/r', cert: '/c.pem', key: '/k.pem', ca: '/ca.pem' },
      'mtahooks.d': { command: 'node  scanner.js --x', allow_fs_read: '/opt/s', restart: 'always' },
    })) as unknown as {
      value: {
        mtahooks: { label: string; transport: unknown; subscriptions: Subscription[]; mtaName: string | null }[]
      }
    }
    const [spam, av, c, d] = r.value.mtahooks
    assert.deepEqual(d?.transport, {
      type: 'spawn',
      command: ['node', 'scanner.js', '--x'],
      allow: { fsRead: ['/opt/s'], fsWrite: [] },
      restart: 'always',
    })
    assert.equal(spam?.mtaName, 'mx1.test')
    assert.deepEqual(spam?.subscriptions[0]?.grants, [
      { path: '/ext/org.example.spam', values: ['a', 'b*'], max: 10, relax: true },
    ])
    assert.deepEqual(spam?.subscriptions[0]?.filter, { authenticated: false })
    assert.deepEqual(spam?.subscriptions[0]?.properties, ['/session', '/envelope', '/message', '/senderAuth'])
    assert.equal(spam?.subscriptions[0]?.onFailure, 'continue')
    assert.deepEqual(av?.transport, { type: 'unix', path: '/run/av.sock' })
    assert.deepEqual(c?.transport, {
      type: 'http',
      registration: 'https://s.test/r',
      auth: { type: 'client-cert', cert: '/c.pem', key: '/k.pem' },
      allowOrigins: [],
      ca: ['/ca.pem'],
    })
  })

  it('reports bad sections', async () => {
    const r = (await validate({
      'mtahooks.a': { socket: 'unix:/a', registration: 'https://x/r' },
      'mtahooks.b': {},
      'mtahooks.c': { registration: 'https://x/r' },
      'mtahooks.mta': { socket: 'unix:/a' },
      'mtahooks.e': { socket: 'unix:/a', stages: 'route' },
      'mtahooks.f': { socket: 'unix:/a', grant: ['action'] },
      'mtahooks.g': { socket: 'unix:/a', grant: ['/action max=x'] },
      'mtahooks.h': { socket: 'unix:/a', timeout_ms: 'x' },
      'mtahooks.i': { command: 'node s.js', socket: 'unix:/a' },
    })) as { issues: { message: string }[] }
    assert.deepEqual(
      r.issues.map((i) => i.message),
      [
        '[mtahooks.a] socket excludes discovery and registration',
        '[mtahooks.b] needs one of discovery, registration, socket or command',
        '[mtahooks.c] an HTTP scanner needs token, or cert and key (draft §4.3)',
        '[mtahooks.mta] the label must be 1-64 of A-Z a-z 0-9 - _ : and not mta',
        '[mtahooks.e] unsupported stages route',
        "[mtahooks.f] grant 'action': a grant starts with a property path",
        "[mtahooks.g] grant '/action max=x': unknown option 'max=x'",
        r.issues[7]?.message as string,
        '[mtahooks.i] command excludes socket, discovery and registration',
      ],
    )
    assert.match(r.issues[7]?.message ?? '', /^\[mtahooks\.h\]/)
  })
})

describe('registration confirmation (§4.2)', () => {
  const req = { serialization: 'application/json', subscriptions: [sub()] } as unknown as RegistrationRequest
  const reg = (over: Partial<Registration>) =>
    ({ id: 'r', expiresAt: null, hookEndpoint: '/h', ...req, ...over }) as Registration
  it('accepts narrowing and refuses any other change', () => {
    assert.equal(checkConfirmed(req, reg({ subscriptions: [sub({ properties: ['/envelope'], grants: [] })] })), null)
    assert.equal(checkConfirmed(req, reg({ serialization: 'application/cbor' })), 'changed the serialization')
    assert.equal(checkConfirmed(req, reg({ subscriptions: [] })), 'changed the subscriptions')
    assert.equal(checkConfirmed(req, reg({ subscriptions: [sub({ stages: ['rcpt'] })] })), 'changed subscription 0')
    assert.equal(
      checkConfirmed(req, reg({ subscriptions: [sub({ properties: ['/session'] })] })),
      'widened the properties of subscription 0',
    )
  })
})

describe('transports', () => {
  it('reports discovery, registration and hook errors over HTTP', async () => {
    let mode = ''
    const server = http.createServer((req, res) => {
      if (req.url === '/.well-known/mta-hooks') {
        if (mode === 'down') return void res.writeHead(503).end()
        res.writeHead(200, { 'content-type': 'application/json' })
        return void res.end(
          JSON.stringify({
            version: mode === 'v2' ? '2.0' : '1.0',
            registration: mode === 'far' ? 'https://elsewhere.test/r' : '/r',
          }),
        )
      }
      if (req.url === '/r') {
        if (mode === 'refuse') return void res.writeHead(403, { 'content-type': 'text/plain' }).end('no')
        res.writeHead(201, { 'content-type': 'application/json' })
        return void res.end(
          JSON.stringify({
            id: 'r1',
            expiresAt: null,
            hookEndpoint: '/h',
            serialization: 'application/json',
            subscriptions: [],
          }),
        )
      }
      if (mode === 'big') return void res.writeHead(200).end(Buffer.alloc((16 << 20) + 10))
      if (mode === 'empty') return void res.writeHead(200).end('')
      res.writeHead(429, { 'retry-after': new Date(Date.now() + 5000).toUTCString() }).end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    cleanup.push(() => server.close())
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
    const t = httpTransport(
      { type: 'http', discovery: `${url}/.well-known/mta-hooks`, auth: { type: 'bearer', token: 'x' } },
      { userAgent: 'test' },
    )
    cleanup.push(() => t.close())
    const request = { timeoutMs: 1000, subscriptions: [] } as unknown as RegistrationRequest
    for (const [m, want] of [
      ['down', /HTTP 503/],
      ['v2', /unsupported version 2.0/],
      ['far', /another origin/],
      ['refuse', /registration: HTTP 403$/],
    ] as const) {
      mode = m
      await assert.rejects(t.register(request), want, m)
    }
    mode = ''
    const reg = await t.register(request)
    assert.equal(reg.url, `${url}/r/r1`)
    const ids = { requestId: 'q', context: 'c' }
    const limited = await t.hook(reg, ids, {} as HookRequest, 1000)
    assert.equal(limited.status, 429)
    assert.ok(((limited as { retryAfterMs: number }).retryAfterMs ?? 0) > 0)
    mode = 'empty'
    assert.deepEqual(await t.hook(reg, ids, {} as HookRequest, 1000), { status: 200, patch: [] })
    mode = 'big'
    await assert.rejects(t.hook(reg, ids, {} as HookRequest, 5000), /too large/)
  })

  it('rejects a hook whose response the scanner cuts off, at once', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-length': '100' })
      res.write('[')
      setTimeout(() => res.socket?.destroy(), 20)
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    cleanup.push(() => server.close())
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
    const t = httpTransport(
      { type: 'http', registration: `${url}/r`, auth: { type: 'bearer', token: 'x' } },
      { userAgent: 'test' },
    )
    cleanup.push(() => t.close())
    const reg = { registration: { id: 'r' } as Registration, url: `${url}/r`, hookEndpoint: `${url}/h` }
    const hook = t.hook(reg, { requestId: 'q', context: 'c' }, {} as HookRequest, 60_000)
    await assert.rejects(hook, /cut off/)
  })

  it('NDJSON: errors, timeouts, a dead socket and a broken line', async () => {
    const sock = path.join(dir, 'nd.sock')
    let mode = ''
    const server = net.createServer((s) => {
      s.setEncoding('utf8')
      s.on('data', (d: string) => {
        for (const line of d.split('\n').filter(Boolean)) {
          const { id, type } = JSON.parse(line)
          if (mode === 'garbage') return void s.write('not json\n')
          if (mode === 'hang') continue
          if (type === 'register')
            s.write(`\n${JSON.stringify({ id, status: 409, problem: { code: 'REGISTRATION_LIMIT_REACHED' } })}\n`)
          else s.write(`${JSON.stringify({ id, status: 200 })}\n`)
        }
      })
    })
    await new Promise<void>((r) => server.listen(sock, r))
    cleanup.push(() => server.close())
    const t = ndjsonTransport(sock)
    await assert.rejects(t.register({ timeoutMs: 100 } as RegistrationRequest), /status 409 REGISTRATION_LIMIT_REACHED/)
    const reg = { registration: { id: 'r' } as Registration, url: 'r', hookEndpoint: '' }
    assert.deepEqual(await t.hook(reg, { requestId: 'a', context: 'b' }, {} as HookRequest, 500), {
      status: 200,
      patch: [],
    })
    mode = 'hang'
    await assert.rejects(t.hook(reg, { requestId: 'a', context: 'b' }, {} as HookRequest, 50), /timed out/)
    await assert.rejects(
      t.hook(reg, { requestId: 'a', context: 'b' }, {} as HookRequest, 5000, AbortSignal.timeout(20)),
      /timeout/i,
    )
    mode = 'garbage'
    await assert.rejects(t.hook(reg, { requestId: 'a', context: 'b' }, {} as HookRequest, 500), /not JSON/)
    t.close()
    const dead = ndjsonTransport(path.join(dir, 'missing.sock'))
    await assert.rejects(dead.hook(reg, { requestId: 'a', context: 'b' }, {} as HookRequest, 500), /ENOENT/)
  })
})

describe('request state (§5.3–5.6)', () => {
  it('describes TLS, AUTH, PROXY, the null sender and the checks', async () => {
    const txn = {
      id: 'S.1',
      relaying: true,
      decisions: [],
      mailFrom: { isNull: () => true, address: '' },
      mailParams: { SMTPUTF8: true, SIZE: '9' },
      rcpts: [],
      results: { get: (c: string) => (c === 'spf' ? { mfrom: 'pass' } : c === 'dkim' ? { result: 1 } : undefined) },
      headers: { fields: () => [], decoded: () => [], has: () => true, first: () => '<id@x>' },
      body: { size: 3, bytes: async () => Buffer.from('abc') },
    }
    const ctx = {
      signal: new AbortController().signal,
      txn,
      session: {
        id: 'S',
        traceId: 'T',
        startedAt: 0,
        relaying: false,
        decisions: [],
        transactionCount: 1,
        errors: 0,
        hello: { verb: 'EHLO', host: 'c.test' },
        remote: { ip: '192.0.2.1', port: 1, host: 'c.test' },
        local: { host: 'mx.test', ip: '127.0.0.1', port: 25 },
        proxy: { version: 2, proxyIp: '10.0.0.1', proxyPort: 9 },
        tls: {
          version: 'TLSv1.3',
          cipher: 'TLS_AES',
          verified: false,
          verifyError: 'x',
          peerChain: [Buffer.from('der')],
        },
        auth: { username: 'alice', mechanism: 'PLAIN' },
      },
    }
    const s = await buildState(ctx as never, { stage: 'data', timeoutMs: 1, action: 'accept', ext: {}, raw: true })
    assert.deepEqual(s.session?.client?.proxy, {
      protocol: 'proxy-v2',
      ip: '10.0.0.1',
      port: 9,
      overridden: ['/session/client/ip', '/session/client/port'],
    })
    assert.deepEqual(s.session?.tls, {
      version: 'TLSv1.3',
      cipher: 'TLS_AES',
      peerCertificate: { chain: ['ZGVy'], verification: 'validation-failure' },
    })
    assert.deepEqual(s.session?.auth, { login: 'alice', method: 'PLAIN' })
    assert.deepEqual(s.envelope?.from, { address: null, parameters: { SMTPUTF8: null, SIZE: '9' } })
    assert.deepEqual(s.message?.messageId, ['id@x'])
    assert.equal(s.message?.subject, null)
    assert.equal(s.rawMessage, 'YWJj')
    assert.deepEqual(s.senderAuth, {
      iprev: null,
      spfHelo: null,
      spfMailFrom: 'pass',
      dkim: null,
      dkim2: null,
      dmarc: null,
    })
    Object.assign(ctx.session, {
      proxy: { version: 1, proxyIp: 'a', proxyPort: 1 },
      tls: { version: 'TLSv1', cipher: 'c', verified: true },
      auth: null,
    })
    const s2 = await buildState(ctx as never, { stage: 'mail', timeoutMs: 1, action: 'accept', ext: {}, raw: false })
    assert.equal(s2.session?.client?.proxy?.protocol, 'proxy-v1')
    assert.deepEqual(s2.session?.tls, { version: null, cipher: 'c', peerCertificate: null })
    assert.equal(s2.message, undefined)
    Object.assign(ctx.session, {
      tls: { version: 'TLSv1.2', cipher: 'c', verified: true, peerChain: [Buffer.from('x')] },
    })
    const s3 = await buildState(ctx as never, { stage: 'data', timeoutMs: 1, action: 'accept', ext: {}, raw: false })
    assert.equal(s3.session?.tls?.peerCertificate?.verification, 'pass')
    Object.assign(ctx.session, {
      tls: { version: 'TLSv1.2', cipher: 'c', verified: false, verifyError: null, peerChain: [Buffer.from('x')] },
    })
    const s4 = await buildState(ctx as never, { stage: 'data', timeoutMs: 1, action: 'accept', ext: {}, raw: false })
    assert.equal(s4.session?.tls?.peerCertificate?.verification, 'none')
    assert.equal(s4.rawMessage, null)
  })
})

describe('scanner registration and calls', () => {
  const spec = {
    label: 'unit',
    transport: { type: 'unix', path: '/x' },
    serialization: 'application/json',
    timeoutMs: 50,
    subscriptions: [sub()],
    mtaName: null,
  } as never
  const log = { info: () => undefined, error: () => undefined } as never
  const registered = {
    registration: {
      id: 'r',
      expiresAt: null,
      hookEndpoint: '',
      serialization: 'application/json',
      subscriptions: [sub()],
    },
    url: 'r',
    hookEndpoint: '',
  }

  it('runs out of time, pauses after 429, and refuses once closed', async () => {
    let calls = 0
    const slow = {
      register: async () => {
        await new Promise((r) => setTimeout(r, 80))
        return registered
      },
      deregister: async () => undefined,
      hook: async () => {
        calls++
        return { status: 429, problem: null, retryAfterMs: null }
      },
      close: () => undefined,
    }
    const s = new Scanner(spec, 'mx', log, slow as never)
    await assert.rejects(s.invoke(base(), sub(), { requestId: 'a', context: 'b' }), /no time left/)
    await assert.rejects(s.invoke(base(), sub(), { requestId: 'a', context: 'b' }), /HTTP 429/)
    await assert.rejects(s.invoke(base(), sub(), { requestId: 'a', context: 'b' }), /rate limited/)
    assert.equal(calls, 1)
    await s.close()
    await assert.rejects(s.registered(), /closed/)
  })

  it('renews before expiry; a registration replaced meanwhile is left alone', async () => {
    let n = 0
    const deleted: string[] = []
    const t = {
      register: async () => ({
        ...registered,
        registration: {
          ...registered.registration,
          id: `r${++n}`,
          expiresAt: new Date(Date.now() + 100).toISOString(),
        },
      }),
      deregister: async (r: { registration: { id: string } }) => void deleted.push(r.registration.id),
      hook: async () => ({ status: 404, problem: null, retryAfterMs: null }),
      close: () => undefined,
    }
    const s = new Scanner(spec, 'mx', log, t as never)
    await s.registered()
    await assert.rejects(s.invoke(base(), sub(), { requestId: 'a', context: 'b' }), /HTTP 404/)
    assert.equal(n, 2)
    await waitFor(() => n >= 3, 'the renewal')
    await s.close()
  })
})

describe('the reference scanner', () => {
  it('answers protocol errors as Problem Details, over HTTP and NDJSON', async () => {
    const s = await startReferenceScanner({
      scan: (r) =>
        r.stage === 'mail' ? 'hang' : r.stage === 'rcpt' ? { status: 422, code: 'UNSUPPORTED_PROPERTY' } : [],
    })
    cleanup.push(s.close)
    const auth = { authorization: `Bearer ${s.token}` }
    const anon = await fetch(s.registrationUrl, { method: 'POST' })
    assert.equal(anon.status, 401)
    assert.equal(((await anon.json()) as { code: string }).code, 'AUTHENTICATION_REQUIRED')
    const created = await fetch(s.registrationUrl, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ serialization: 'application/json', subscriptions: [] }),
    })
    const reg = (await created.json()) as Registration
    assert.equal((await fetch(`${s.url}${created.headers.get('location')}`, { headers: auth })).status, 200)
    assert.equal((await fetch(`${s.url}/v1/registrations/nope`, { headers: auth })).status, 404)
    const hook = (headers: Record<string, string>, body = '{"stage":"data"}') =>
      fetch(`${s.url}${reg.hookEndpoint}`, { method: 'POST', headers: { ...auth, ...headers }, body })
    assert.equal((await hook({ 'mta-hooks-registration': reg.id })).status, 400)
    assert.equal((await hook({ 'mta-hooks-registration': 'other', 'mta-hooks-request-id': '1' })).status, 403)
    assert.equal(
      (
        await hook(
          { 'mta-hooks-registration': reg.id, 'mta-hooks-request-id': '1' },
          '{"stage":"rcpt","envelope":{"to":[]}}',
        )
      ).status,
      422,
    )
    assert.equal((await fetch(`${s.url}/elsewhere`, { headers: auth })).status, 404)
    const nd = await startReferenceScanner({
      path: path.join(dir, 'ref.sock'),
      scan: (r) => (r.stage === 'mail' ? 'hang' : { status: 503, code: 'UNAVAILABLE' }),
    })
    cleanup.push(nd.close)
    const t = ndjsonTransport(path.join(dir, 'ref.sock'))
    cleanup.push(() => t.close())
    const r = await t.register({ timeoutMs: 100, serialization: 'application/json', subscriptions: [] } as never)
    assert.deepEqual(await t.hook(r, { requestId: '1', context: 'c' }, { stage: 'data' } as HookRequest, 500), {
      status: 503,
      problem: { type: 'about:blank', status: 503, title: 'Service Unavailable', code: 'UNAVAILABLE' },
      retryAfterMs: null,
    })
    await assert.rejects(t.hook(r, { requestId: '2', context: 'c' }, { stage: 'mail' } as HookRequest, 30), /timed out/)
    await t.deregister(r)
    assert.deepEqual(nd.deleted, [r.registration.id])
  })
})

describe('scanner runner', () => {
  it('adds the permission flags to a Node scanner only', () => {
    const spec = {
      type: 'spawn',
      command: ['node', 'x.js', '--flag'],
      allow: { fsRead: ['/r'], fsWrite: ['/w'] },
      restart: 'never',
    } as const
    assert.deepEqual(permissionArgs(spec, '/sock', new Set()), [
      'node',
      '--permission',
      '--allow-fs-read=/sock',
      '--allow-fs-read=/r',
      '--allow-fs-write=/sock',
      '--allow-fs-write=/w',
      'x.js',
      '--flag',
    ])
    assert.deepEqual(permissionArgs(spec, '/sock', new Set(['--allow-net'])).slice(-3), [
      '--allow-net',
      'x.js',
      '--flag',
    ])
    assert.deepEqual(permissionArgs(spec, '/sock', new Set(['--allow-net', '--allow-env'])).slice(-4), [
      '--allow-net',
      '--allow-env=HARAKA_MTAHOOKS_SOCKET',
      'x.js',
      '--flag',
    ])
    assert.deepEqual(
      permissionArgs({ ...spec, command: ['/usr/bin/scanner', '-v'], allow: undefined } as never, '/s'),
      ['/usr/bin/scanner', '-v'],
    )
    assert.deepEqual(permissionArgs({ ...spec, allow: undefined } as never, '/s', new Set()).slice(0, 4), [
      'node',
      '--permission',
      '--allow-fs-read=/s',
      '--allow-fs-write=/s',
    ])
  })

  it('restarts by policy', () => {
    assert.deepEqual(
      [
        shouldRestart('never', 1),
        shouldRestart('on-failure', 0),
        shouldRestart('on-failure', 1),
        shouldRestart('on-failure', null),
        shouldRestart('always', 0),
      ],
      [false, false, true, true, true],
    )
  })

  it("gives the scanner its socket and the basic environment, none of the server's secrets", async () => {
    process.env.HARAKA_TEST_SECRET = 'hunter2'
    cleanup.push(() => delete process.env.HARAKA_TEST_SECRET)
    const lines: string[] = []
    const log = { info: (l: string) => lines.push(l), warn: () => undefined, error: () => undefined } as never
    const r = spawnScanner(
      {
        type: 'spawn',
        command: ['node', '-e', 'console.log(Object.keys(process.env).sort().join(","))'],
        restart: 'never',
      },
      'env',
      log,
    )
    await waitFor(() => lines.length > 0, 'the scanner to print its environment')
    await r.stop()
    const names = (lines[0] as string).replace(/^mtahooks env: /, '').split(',')
    assert.ok(names.includes('HARAKA_MTAHOOKS_SOCKET'))
    assert.ok(names.includes('PATH'))
    assert.ok(!names.includes('HARAKA_TEST_SECRET'))
  })

  it('times out waiting for a socket that never appears', async () => {
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as never
    const r = spawnScanner(
      { type: 'spawn', command: ['node', '-e', 'setTimeout(() => {}, 5000)'], restart: 'never' },
      'idle',
      log,
    )
    await assert.rejects(r.ready(100), /not ready after 100 ms/)
    await r.stop()
  })

  it('aborts ready() immediately when stop() or an AbortSignal fires', async () => {
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as never
    const r = spawnScanner(
      { type: 'spawn', command: ['node', '-e', 'setTimeout(() => {}, 5000)'], restart: 'never' },
      'stop-fast',
      log,
    )
    const ac = new AbortController()
    const abortedReady = r.ready(10_000, ac.signal)
    ac.abort()
    await assert.rejects(abortedReady, /scanner stopped/)
    const waiting = assert.rejects(r.ready(10 * 60_000), /scanner stopped/)
    await bounded(Promise.all([r.stop(), waiting]), 'stop() to wake ready() before its timeout')
  })

  it('ndjsonTransport rejects oversized response lines without buffering unboundedly', async () => {
    const sock = path.join(dir, 'ndjson-big.sock')
    const srv = net.createServer((s) => {
      s.once('data', () => {
        s.write('a'.repeat(17 * 1024 * 1024))
      })
      s.on('error', () => undefined)
    })
    await new Promise<void>((r) => srv.listen(sock, r))
    cleanup.push(() => new Promise<void>((r) => srv.close(() => r())))
    const t = ndjsonTransport(sock)
    cleanup.push(() => t.close())
    await assert.rejects(
      t.register({ name: 'x', version: '1.0', timeoutMs: 1000, subscriptions: [] } as unknown as RegistrationRequest),
      /too large/i,
    )
  })
})

describe('filters on a large message', () => {
  it('decode the raw message at most once per request, and only for a body or text condition', (t) => {
    const raw = Buffer.alloc(1 << 20, 'a')
    raw.write('Subject: x\r\n\r\nneedle')
    const state = {
      stage: 'data',
      rawMessage: raw.toString('base64'),
      envelope: { from: { address: 'a@x.test' }, to: [] },
      message: { headers: [{ name: 'Subject', value: ' x' }], size: raw.length },
    } as unknown as HookRequest
    const from = t.mock.method(Buffer, 'from')
    const decodes = () => from.mock.calls.filter((c) => (c.arguments as unknown[])[1] === 'base64').length
    const senders = Array.from({ length: 50 }, (_, i) => ({ envelopeFrom: `n${i}@x.test` }))
    assert.equal(matches({ operator: 'OR', conditions: senders } as never, state), false)
    assert.equal(decodes(), 0)
    assert.equal(
      matches({ operator: 'OR', conditions: [...senders, { body: 'needle' }, { text: 'needle' }] } as never, state),
      true,
    )
    assert.equal(decodes(), 1)
  })
})

describe('header lists of a large message', () => {
  type Field = { readonly name: string; readonly value: string }
  const list = (n: number): Field[] => Array.from({ length: n }, (_, i) => ({ name: `X-H${i}`, value: ` v${i}` }))
  const top = { name: 'X-Top', value: ' t' }
  const end = { name: 'X-End', value: ' e' }

  /** The fastest of three runs: the one a loaded machine disturbed least. */
  const fastest = (run: () => void) => {
    let best = Number.POSITIVE_INFINITY
    for (let i = 0; i < 3; i++) {
      const started = performance.now()
      run()
      best = Math.min(best, performance.now() - started)
    }
    return best
  }
  /** How much longer 8n takes than n: about 8 when linear, about 64 when quadratic. */
  const growth = (run: (n: number) => void, n: number) => fastest(() => run(8 * n)) / fastest(() => run(n))

  function diff(before: readonly Field[], after: readonly Field[]) {
    const changes: string[] = []
    const h = new Headers(
      before.map((f) => ({ name: f.name, raw: f.value })),
      (c) => changes.push(`${c.op} ${c.field.name}`),
    )
    applyHeaders(h, before, after)
    return { changes, fields: h.fields().map((f) => ({ name: f.name, value: f.raw })) }
  }

  const cases = (n: number): [Field[], Field[], string[]][] => {
    const before = list(n).with(6, { name: 'X-H5', value: ' v5' })
    const mid = n / 2
    return [
      [before, before, []],
      [before, [top, ...before], ['add X-Top']],
      [before, before.with(mid, { name: `X-H${mid}`, value: ' new' }), [`remove X-H${mid}`, `add X-H${mid}`]],
      [before, [top, ...before, end], ['add X-Top', 'add X-End']],
      [before, [...before.slice(1), end], ['remove X-H0', 'add X-End']],
      [before, [top, ...before.slice(0, -1)], [`remove X-H${n - 1}`, 'add X-Top']],
    ]
  }

  it('turns a patched header list into the edits that changed, in linear time', () => {
    for (const [before, after, changes] of cases(20_000)) {
      const out = diff(before, after)
      assert.deepEqual(out.fields, after)
      assert.deepEqual(out.changes, changes)
    }
    const ratio = growth((n) => {
      for (const [before, after] of cases(n)) diff(before, after)
    }, 2500)
    assert.ok(ratio < 24, `8× the fields took ${ratio.toFixed(1)}× as long`)
    const small = list(3)
    const reordered = [small[2], top, small[0]] as Field[]
    assert.deepEqual(diff(small, reordered).fields, reordered)
  })

  it('applies many edits in one pass: a stripped or a rewritten flood', () => {
    const strip = (n: number): [Field[], Field[]] => {
      const before = list(n)
      return [before, before.filter((_, i) => i % 2 === 0)]
    }
    const rewrite = (n: number): [Field[], Field[]] => {
      const before = list(n)
      return [before, before.map((f) => ({ ...f, value: `${f.value} x` }))]
    }
    for (const [make, removed, added] of [
      [strip, 10_000, 0],
      [rewrite, 20_000, 20_000],
    ] as const) {
      const [before, after] = make(20_000)
      const out = diff(before, after)
      assert.deepEqual(out.fields, after)
      assert.equal(out.changes.filter((c) => c.startsWith('remove')).length, removed)
      assert.equal(out.changes.filter((c) => c.startsWith('add')).length, added)
      const ratio = growth((n) => diff(...make(n)), 1000)
      assert.ok(ratio < 24, `8× the fields took ${ratio.toFixed(1)}× as long`)
    }
  })

  it('checks a patched header list against the one sent, in linear time', () => {
    const s = {
      stages: ['data'],
      filter: null,
      properties: ['/message'],
      grants: [{ path: '/message/headers' }],
      onFailure: 'continue',
    } as unknown as Subscription
    const patched = (n: number, field: unknown) => {
      const headers = list(n)
      const before = {
        stage: 'data',
        action: 'accept',
        response: { code: 250, enhancedCode: '2.0.0', message: 'OK', delayMs: null },
        message: { size: 1, headers },
      } as unknown as HookRequest
      return invalidPatch(before, { ...before, message: { size: 1, headers: [...headers, field] } } as never, s, 'scan')
    }
    assert.equal(patched(20_000, { name: 'X-New', value: ' y' }), null)
    assert.match(patched(20_000, { name: 'Bad Name', value: ' y' }) ?? '', /malformed/)
    assert.match(patched(20_000, { name: ['X-H0'], value: ' v0' }) ?? '', /malformed/)
    const ratio = growth((n) => patched(n, { name: 'X-New', value: ' y' }), 2500)
    assert.ok(ratio < 24, `8× the fields took ${ratio.toFixed(1)}× as long`)
  })
})

describe('scanners of a server', () => {
  it('keep an unchanged scanner across a config swap, close a replaced one, and stay per server', async () => {
    const spec = (label: string, sock: string) => ({
      label,
      transport: { type: 'unix', path: path.join(dir, sock) },
      serialization: 'application/json',
      timeoutMs: 1000,
      subscriptions: [{ stages: ['data'], filter: null, properties: [], grants: [], onFailure: 'continue' }],
      mtaName: null,
    })
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined }
    const ctx = (config: unknown, services: object) =>
      ({ config, services, log, session: { local: { host: 'mx.test' } } }) as never
    const services = {}
    const one = { milters: [], policies: [], mtahooks: [spec('a', 'a.sock'), spec('b', 'b.sock')] }
    const first = scannersOf(ctx(one, services))
    assert.equal(scannersOf(ctx(one, services)), first)
    const two = { ...one, mtahooks: [spec('a', 'a.sock'), spec('b', 'other.sock')] }
    const second = scannersOf(ctx(two, services))
    assert.equal(second.get('a'), first.get('a'))
    assert.notEqual(second.get('b'), first.get('b'))
    await assert.rejects((first.get('b') as Scanner).registered(), /closed/)
    assert.equal(second.get('b')?.me, 'mx.test')
    const elsewhere = scannersOf(ctx(one, {}))
    assert.notEqual(elsewhere.get('a'), first.get('a'))
    for (const s of [...second.values(), ...elsewhere.values()]) await s.close()
  })
})
