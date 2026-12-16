import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import diagnostics_channel from 'node:diagnostics_channel'
import { after, before, describe, test } from 'node:test'
import {
  certificateLogin,
  cramMd5Mechanism,
  externalMechanism,
  createSaslService,
  migrate,
  openSqliteDb,
  SqlDirectory,
  type DirectoryBackend,
  decodeSaslName,
  loginMechanism,
  oauthBearerMechanism,
  parseClientFinal,
  parseClientFirst,
  parseGs2,
  plainMechanism,
  scramMechanism,
  scramSecrets,
  type TokenVerifier,
  tlsServerEndPoint,
  verifyProof,
  xoauth2Mechanism,
} from '#auth'
import type { PrincipalId } from 'haraka/core'
import { createBanService, createMemoryKv } from 'haraka/ban'
import { Authenticator } from 'haraka/sasl'
import {
  authenticator,
  ctx,
  drive,
  type Fixture,
  fixture,
  scramClient,
  text,
  testLog,
  tlsInfo,
  view,
} from './support.ts'

let f: Fixture
before(async () => {
  f = await fixture()
})
after(() => f.close())

const secret = Buffer.alloc(32, 1)
const last = <T>(xs: T[]) => xs.at(-1) as T

describe('PLAIN (RFC 4616)', () => {
  test('initial response logs in; identity carries principal, account, domain', async () => {
    const { auth, successes, records } = authenticator(f.dir)
    const [step] = await drive(plainMechanism(auth).start(ctx()), '\0alice\0pencil')
    assert.equal(step?.type, 'success')
    assert.deepEqual(step?.type === 'success' && step.identity, {
      principal: f.alice.id,
      account: f.alice.account,
      username: 'alice',
      authzid: null,
      mechanism: 'PLAIN',
      credential: 'password',
      tenant: null,
      domain: 'example.com',
    })
    assert.deepEqual(
      successes.map((s) => s.username),
      ['alice'],
    )
    assert.ok(records.every((r) => r.conn_id === 'S1'))
  })

  test('no initial response: empty challenge first', async () => {
    const { auth } = authenticator(f.dir)
    const steps = await drive(plainMechanism(auth).start(ctx()), null, ['\0alice\0pencil'])
    assert.deepEqual(steps[0], { type: 'challenge', data: new Uint8Array() })
    assert.equal(steps[1]?.type, 'success')
  })

  test('wrong password, unknown and disabled users fail and are reported', async () => {
    const { auth, failures } = authenticator(f.dir)
    const m = plainMechanism(auth)
    const reasons = []
    for (const r of ['\0alice\0wrong', '\0nobody\0x', '\0bob\0builder1', 'alice\0alice', '\0\0x', '\0alice\0']) {
      const [step] = await drive(m.start(ctx()), r)
      reasons.push(step?.type === 'failure' && step.reason)
    }
    assert.deepEqual(reasons, ['bad-credentials', 'unknown-user', 'disabled', 'malformed', 'malformed', 'malformed'])
    assert.deepEqual(failures.map((e) => [e.username, e.reason, e.ip, e.protocol]).slice(0, 3), [
      ['alice', 'bad-credentials', '192.0.2.1', 'imap'],
      ['nobody', 'unknown-user', '192.0.2.1', 'imap'],
      ['bob', 'disabled', '192.0.2.1', 'imap'],
    ])
    const [bad] = await drive(m.start(ctx()), null)
    assert.equal(bad?.type, 'challenge')
  })

  test('invalid UTF-8 is malformed', async () => {
    const { auth } = authenticator(f.dir)
    const step = await plainMechanism(auth)
      .start(ctx())
      .step(new Uint8Array([0, 0xff, 0, 0x41]))
    assert.deepEqual(step, { type: 'failure', reason: 'malformed' })
  })

  test('authzid: same principal is allowed and kept, another is refused', async () => {
    const { auth } = authenticator(f.dir)
    const [ok] = await drive(plainMechanism(auth).start(ctx()), 'alice@example.com\0alice\0pencil')
    assert.equal(ok?.type === 'success' && ok.identity.authzid, 'alice@example.com')
    const [no] = await drive(plainMechanism(auth).start(ctx()), 'bob\0alice\0pencil')
    assert.deepEqual(no, { type: 'failure', reason: 'bad-credentials' })
  })

  test('a blocked IP gets too-many-attempts before the password is checked; not counted again', async () => {
    const { auth, failures, blocked } = authenticator(f.dir)
    blocked.add('192.0.2.1')
    const [step] = await drive(plainMechanism(auth).start(ctx()), '\0alice\0pencil')
    assert.deepEqual(step, { type: 'failure', reason: 'too-many-attempts' })
    assert.equal(failures.length, 0)
  })

  test('an account attacked from one IP: that source is refused, the owner signs in from another after a delay', async () => {
    const { log } = testLog()
    const kv = createMemoryKv()
    const ban = createBanService({ kv, log, config: { main: { account_max_delay: 50 } } })
    const auth = new Authenticator({ directory: f.dir, log, throttle: ban })
    const login = (remoteIp: string) => drive(plainMechanism(auth).start(ctx({ remoteIp })), '\0alice\0pencil')
    const attack = { ip: '203.0.113.66', username: 'alice', protocol: 'imap', reason: 'bad-credentials', at: 0 }
    for (let i = 0; i < 1000; i++) await ban.record(attack)
    assert.deepEqual(last(await login('203.0.113.66')), { type: 'failure', reason: 'too-many-attempts' })
    const started = performance.now()
    assert.equal(last(await login('198.51.100.1'))?.type, 'success')
    assert.ok(performance.now() - started >= 49)
    kv.close()
  })

  test('after the last step, abort, or an aborted signal, the exchange only fails', async () => {
    const { auth } = authenticator(f.dir)
    const ex = plainMechanism(auth).start(ctx())
    await ex.step(new TextEncoder().encode('\0alice\0pencil'))
    assert.deepEqual(await ex.step(null), { type: 'failure', reason: 'malformed' })
    const aborted = plainMechanism(auth).start(ctx())
    await aborted.step(null)
    aborted.abort()
    assert.deepEqual(await aborted.step(null), { type: 'failure', reason: 'malformed' })
    plainMechanism(auth).start(ctx()).abort()
    const ac = new AbortController()
    ac.abort()
    assert.deepEqual(await plainMechanism(auth).start(ctx()).step(null, ac.signal), {
      type: 'failure',
      reason: 'aborted',
    })
  })

  test('a failing directory is temporary, logged, and not reported as a failure', async () => {
    const broken = Object.create(f.dir, {
      lookup: { value: async () => Promise.reject(new Error('db down')) },
    }) as DirectoryBackend
    const { auth, failures, records } = authenticator(broken as never)
    const [step] = await drive(plainMechanism(auth).start(ctx()), '\0alice\0pencil')
    assert.equal(step?.type === 'failure' && step.reason, 'temporary')
    assert.equal(failures.length, 0)
    assert.ok(records.some((r) => r.level === 'error' && r.msg.includes('backend error')))
    const result = await auth.password(ctx(), 'PLAIN', 'alice', 'x', null)
    assert.equal(!result.ok && result.error?.code, 'AUTH_BACKEND')
    const aborting = Object.create(f.dir, {
      lookup: { value: async () => Promise.reject(Object.assign(new Error('x'), { code: 'ABORT_TIMEOUT' })) },
    }) as DirectoryBackend
    const a2 = authenticator(aborting as never).auth
    assert.deepEqual(await a2.password(ctx(), 'PLAIN', 'alice', 'x', null), { ok: false, reason: 'aborted' })
  })
})

describe('LOGIN', () => {
  test('two prompts, or the username as initial response', async () => {
    const { auth } = authenticator(f.dir)
    const steps = await drive(loginMechanism(auth).start(ctx()), null, ['alice', 'pencil'])
    assert.deepEqual(
      steps.map((s) => (s.type === 'challenge' ? text(s.data) : s.type)),
      ['Username:', 'Password:', 'success'],
    )
    const short = await drive(loginMechanism(auth).start(ctx()), 'alice', ['pencil'])
    assert.deepEqual(
      short.map((s) => (s.type === 'challenge' ? text(s.data) : s.type)),
      ['Password:', 'success'],
    )
    const bad = await drive(loginMechanism(auth).start(ctx()), 'alice', [''])
    assert.deepEqual(last(bad), { type: 'failure', reason: 'malformed' })
  })
})

describe('app passwords and TOTP', () => {
  test('a scoped app password works only for its protocols; TOTP blocks the plain password', async () => {
    const { auth } = authenticator(f.dir)
    const { secret: smtpOnly } = await f.dir.admin.createAppPassword(f.alice.id, 'mailer', ['smtp'])
    const viaImap = await auth.password(ctx(), 'PLAIN', 'alice', smtpOnly, null)
    assert.equal(viaImap.ok, false)
    const viaSmtp = await auth.password(ctx({ protocol: 'smtp', service: 'smtp' }), 'PLAIN', 'alice', smtpOnly, null)
    assert.equal(viaSmtp.ok && viaSmtp.identity.credential, 'app-password')
    const noApp = await auth.password(ctx({ protocol: 'smtp', service: 'smtp' }), 'PLAIN', 'alice', smtpOnly, null, {
      appPasswords: false,
    })
    assert.equal(noApp.ok, false)
    await f.dir.admin.setTotp(f.alice.id, 'JBSWY3DPEHPK3PXP')
    try {
      assert.equal((await auth.password(ctx(), 'PLAIN', 'alice', 'pencil', null)).ok, false)
      assert.equal((await auth.password(ctx(), 'PLAIN', 'alice', 'pencil', null, { secondFactor: true })).ok, true)
      assert.equal(
        (await auth.password(ctx({ protocol: 'smtp', service: 'smtp' }), 'PLAIN', 'alice', smtpOnly, null)).ok,
        true,
      )
      assert.equal(typeof (await auth.scram('alice')), 'string')
      const relaxed = authenticator(f.dir, { policy: { totpBlocksPasswords: false } }).auth
      assert.equal((await relaxed.password(ctx(), 'PLAIN', 'alice', 'pencil', null)).ok, true)
    } finally {
      await f.dir.admin.setTotp(f.alice.id, null)
    }
  })
})

describe('SCRAM-SHA-256 (RFC 5802, RFC 7677)', () => {
  test('RFC 7677 §3 example verifies', async () => {
    const secrets = await scramSecrets('pencil', 4096, Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64'))
    const authMessage =
      'n=user,r=rOprNGfwEbeRWgbNEkqO,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0'
    const signature = verifyProof(
      secrets,
      authMessage,
      Buffer.from('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=', 'base64'),
    )
    assert.equal(signature?.toString('base64'), '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=')
    assert.equal(verifyProof(secrets, authMessage, Buffer.alloc(32)), null)
    assert.equal(verifyProof(secrets, authMessage, Buffer.alloc(3)), null)
  })

  const run = async (
    opts: {
      user?: string
      password?: string
      gs2?: string
      binding?: Uint8Array
      plus?: boolean
      c?: ReturnType<typeof ctx>
      tamper?: Parameters<ReturnType<typeof scramClient>['final']>[1]
    } = {},
  ) => {
    const { auth, failures } = authenticator(f.dir)
    const client = scramClient(opts.user ?? 'alice', opts.password ?? 'pencil', opts.gs2, opts.binding)
    const ex = scramMechanism(auth, { serverSecret: secret }, opts.plus).start(opts.c ?? ctx())
    const first = await ex.step(new TextEncoder().encode(client.first))
    if (first.type !== 'challenge') return { first, failures }
    const serverFirst = text(first.data)
    const { message, expected } = client.final(serverFirst, opts.tamper)
    const final = await ex.step(new TextEncoder().encode(message))
    return { first, serverFirst, final, expected, failures }
  }

  test('a full exchange succeeds and the server signature matches', async () => {
    const r = await run({ c: ctx({ tls: null }) })
    assert.equal(r.final?.type, 'success')
    assert.equal(r.final?.type === 'success' && text(r.final.data), r.expected)
  })

  test('wrong password: e=invalid-proof, reported', async () => {
    const r = await run({ password: 'wrong' })
    assert.deepEqual(r.final?.type === 'failure' && [r.final.reason, text(r.final.data)], [
      'bad-credentials',
      'e=invalid-proof',
    ])
    assert.equal(r.failures.length, 1)
  })

  test('unknown user: the same decoy salt every time, then invalid-proof', async () => {
    const a = await run({ user: 'ghost' })
    const b = await run({ user: 'ghost' })
    const salt = (s?: string) => s?.split(',').find((p) => p.startsWith('s='))
    assert.equal(salt(a.serverFirst), salt(b.serverFirst))
    assert.notEqual(salt(a.serverFirst), salt((await run({ user: 'ghost2' })).serverFirst))
    assert.equal(a.final?.type === 'failure' && a.final.reason, 'unknown-user')
  })

  test('disabled user and authzid rules', async () => {
    assert.equal((await run({ user: 'bob', password: 'builder1' })).final?.type, 'failure')
    const ok = await run({ gs2: 'n,a=alice@example.com,' })
    assert.equal(ok.final?.type === 'success' && ok.final.identity.authzid, 'alice@example.com')
    const other = await run({ gs2: 'n,a=bob,' })
    assert.equal(other.final?.type, 'failure')
  })

  test('protocol errors', async () => {
    const nonce = await run({ tamper: { nonce: 'other' } })
    assert.equal(nonce.final?.type === 'failure' && text(nonce.final.data), 'e=other-error')
    const proof = await run({ tamper: { proof: Buffer.from('xx') } })
    assert.equal(proof.final?.type === 'failure' && text(proof.final.data), 'e=invalid-proof')
    const { auth } = authenticator(f.dir)
    const m = scramMechanism(auth, { serverSecret: secret })
    assert.deepEqual(await m.start(ctx()).step(new TextEncoder().encode('bogus')), {
      type: 'failure',
      reason: 'malformed',
      data: new TextEncoder().encode('e=other-error'),
    })
    const steps = await drive(m.start(ctx()), null, [scramClient('alice', 'pencil').first, 'not-a-final'])
    assert.equal(steps[0]?.type, 'challenge')
    assert.equal(last(steps).type === 'failure' && text(last(steps).data as Uint8Array), 'e=other-error')
  })

  test('gs2 flag rules: y downgrade, p on the plain mechanism, n on -PLUS', async () => {
    const y = await run({ gs2: 'y,,' })
    assert.equal(y.first.type === 'failure' && text(y.first.data), 'e=server-does-support-channel-binding')
    assert.equal((await run({ gs2: 'y,,', c: ctx({ tls: null }) })).final?.type, 'success')
    const p = await run({ gs2: 'p=tls-exporter,,' })
    assert.equal(p.first.type === 'failure' && text(p.first.data), 'e=server-does-support-channel-binding')
    const n = await run({ plus: true })
    assert.equal(n.first.type === 'failure' && text(n.first.data), 'e=channel-binding-not-supported')
  })

  test('-PLUS with tls-exporter (TLS 1.3) and tls-server-end-point', async () => {
    const exporter = Buffer.alloc(32, 9)
    const c13 = ctx({ tls: tlsInfo('TLSv1.3', exporter) })
    const ok = await run({ plus: true, gs2: 'p=tls-exporter,,', binding: exporter, c: c13 })
    assert.equal(ok.final?.type, 'success')
    assert.equal(ok.final?.type === 'success' && ok.final.identity.mechanism, 'SCRAM-SHA-256-PLUS')
    const wrong = await run({ plus: true, gs2: 'p=tls-exporter,,', binding: Buffer.alloc(32, 1), c: c13 })
    assert.equal(wrong.final?.type === 'failure' && text(wrong.final.data), 'e=channel-bindings-dont-match')
    const endPoint = Buffer.alloc(32, 3)
    const c12 = ctx({ tls: tlsInfo('TLSv1.2'), tlsServerEndPoint: endPoint })
    assert.equal(
      (await run({ plus: true, gs2: 'p=tls-server-end-point,,', binding: endPoint, c: c12 })).final?.type,
      'success',
    )
    const noExporter = await run({ plus: true, gs2: 'p=tls-exporter,,', binding: exporter, c: c12 })
    assert.equal(
      noExporter.first.type === 'failure' && text(noExporter.first.data),
      'e=unsupported-channel-binding-type',
    )
  })

  test('throttled before any key material is read', async () => {
    const { auth, blocked } = authenticator(f.dir)
    blocked.add('alice')
    const step = await scramMechanism(auth, { serverSecret: secret })
      .start(ctx())
      .step(new TextEncoder().encode(scramClient('alice', 'pencil').first))
    assert.deepEqual(step, { type: 'failure', reason: 'too-many-attempts' })
  })

  test('parsers', () => {
    assert.equal(decodeSaslName('a=2Cb=3Dc'), 'a,b=c')
    assert.equal(decodeSaslName('a=2'), null)
    assert.equal(parseGs2('x,,n=a,r=b'), null)
    assert.equal(parseGs2('n,'), null)
    assert.equal(parseGs2('n,b=x,'), null)
    assert.equal(parseGs2('n,a=,'), null)
    assert.equal(parseGs2('p=bad type,,'), null)
    assert.equal(parseClientFirst('n,,n=a'), null)
    assert.equal(parseClientFirst('n,,m=ext,n=a,r=b'), null)
    assert.equal(parseClientFirst('n,,n=,r=abc'), null)
    assert.equal(parseClientFirst('n,,n=a,r=a,b'), null)
    assert.deepEqual(parseClientFirst('n,,n=a,r=abc,x=ext')?.nonce, 'abc')
    assert.equal(parseClientFinal('c=biws,r=x'), null)
    assert.equal(parseClientFinal('r=x,c=biws,p=AAAA'), null)
    assert.equal(parseClientFinal('c=biws,r=x,p=***'), null)
    assert.equal(parseClientFinal('c=biws,r=x,p=')?.proof, undefined)
  })

  test('tls-server-end-point hashes per RFC 5929 §4.1', () => {
    const raw = Buffer.from('certificate bytes')
    const sha256 = createHash('sha256').update(raw).digest()
    assert.deepEqual(tlsServerEndPoint({ raw, signatureAlgorithm: 'sha1WithRSAEncryption' }), sha256)
    assert.deepEqual(tlsServerEndPoint({ raw, signatureAlgorithm: 'md5WithRSAEncryption' }), sha256)
    assert.deepEqual(
      tlsServerEndPoint({ raw, signatureAlgorithm: 'ecdsa-with-SHA384' }),
      createHash('sha384').update(raw).digest(),
    )
    assert.equal(tlsServerEndPoint({ raw, signatureAlgorithm: 'ED25519' }), null)
    assert.equal(tlsServerEndPoint({ raw }), null)
  })

  test('the stored keys match RFC 5802 definitions', async () => {
    const s = await scramSecrets('pencil', 4096, Buffer.alloc(16))
    assert.equal(s.salt.length, 16)
    assert.equal(s.serverKey.length, 32)
    assert.notDeepEqual(s.storedKey, createHmac('sha256', 'x').digest())
    assert.equal((await scramSecrets('x')).iterations, 16384)
  })
})

describe('OAUTHBEARER (RFC 7628) and XOAUTH2', () => {
  const verifier: TokenVerifier = {
    name: 'test',
    async verify(token) {
      if (token === 'good') return { login: 'alice@example.com' }
      if (token === 'by-id') return { principal: 'p-unknown' as PrincipalId }
      if (token === 'bob') return { login: 'bob' }
      if (token === 'boom') throw new Error('issuer down')
      return null
    },
  }
  const ob = (s: string) => `n,${s},\x01host=mail.example.com\x01port=993\x01auth=Bearer good\x01\x01`

  test('OAUTHBEARER success, with and without authzid', async () => {
    const { auth } = authenticator(f.dir, { tokens: [verifier] })
    const m = oauthBearerMechanism(auth)
    const [a] = await drive(m.start(ctx()), ob('a=alice'))
    assert.equal(a?.type === 'success' && a.identity.credential, 'token')
    const [b] = await drive(m.start(ctx()), 'n,,\x01auth=Bearer good\x01\x01')
    assert.equal(b?.type === 'success' && b.identity.username, 'alice')
    const [c] = await drive(m.start(ctx()), ob('a=bob'))
    assert.equal(c?.type, 'challenge')
  })

  test('OAUTHBEARER failure: error challenge, then failure', async () => {
    const { auth, failures } = authenticator(f.dir, { tokens: [verifier] })
    const m = oauthBearerMechanism(auth, {
      scope: 'email',
      openidConfiguration: 'https://idp/.well-known/openid-configuration',
    })
    const steps = await drive(m.start(ctx()), 'n,a=alice,\x01auth=Bearer nope\x01\x01', ['\x01'])
    assert.equal(steps[0]?.type, 'challenge')
    assert.deepEqual(JSON.parse(text((steps[0] as { data: Uint8Array }).data)), {
      status: 'invalid_token',
      scope: 'email',
      'openid-configuration': 'https://idp/.well-known/openid-configuration',
    })
    assert.deepEqual(steps[1], { type: 'failure', reason: 'bad-credentials' })
    assert.equal(failures.length, 1)
    const unknown = await drive(m.start(ctx()), 'n,,\x01auth=Bearer by-id\x01\x01', ['\x01'])
    assert.equal(last(unknown).type, 'failure')
    const disabled = await drive(m.start(ctx()), 'n,,\x01auth=Bearer bob\x01\x01', ['\x01'])
    assert.deepEqual(last(disabled), { type: 'failure', reason: 'disabled' })
    const empty = await drive(oauthBearerMechanism(auth).start(ctx()), 'n,,\x01auth=Bearer nope\x01\x01', ['\x01'])
    assert.deepEqual(JSON.parse(text((empty[0] as { data: Uint8Array }).data)), { status: 'invalid_token' })
  })

  test('OAUTHBEARER malformed, temporary and throttled', async () => {
    const { auth, blocked } = authenticator(f.dir, { tokens: [verifier] })
    const m = oauthBearerMechanism(auth)
    for (const bad of [
      'garbage',
      'n,,auth=Bearer good',
      'p=tls-exporter,,\x01auth=Bearer good\x01\x01',
      'n,,\x01host=x\x01\x01',
    ]) {
      assert.deepEqual(last(await drive(m.start(ctx()), bad)), { type: 'failure', reason: 'malformed' })
    }
    assert.equal(last(await drive(m.start(ctx()), null)).type, 'challenge')
    const boom = await drive(m.start(ctx()), 'n,,\x01auth=Bearer boom\x01\x01')
    assert.equal(last(boom).type === 'failure' && (last(boom) as { reason: string }).reason, 'temporary')
    const { auth: lockedAuth, locked } = authenticator(f.dir, { tokens: [verifier] })
    locked.add('alice')
    assert.equal(last(await drive(oauthBearerMechanism(lockedAuth).start(ctx()), ob('a=alice'))).type, 'challenge')
    blocked.add('192.0.2.1')
    assert.deepEqual(last(await drive(m.start(ctx()), ob('a=alice'))), { type: 'failure', reason: 'too-many-attempts' })
  })

  test('XOAUTH2', async () => {
    const { auth } = authenticator(f.dir, { tokens: [verifier] })
    const m = xoauth2Mechanism(auth, { scope: 'mail' })
    const [ok] = await drive(m.start(ctx()), 'user=alice@example.com\x01auth=Bearer good\x01\x01')
    assert.equal(ok?.type === 'success' && ok.identity.mechanism, 'XOAUTH2')
    const bad = await drive(m.start(ctx()), 'user=alice\x01auth=Bearer nope\x01\x01', [''])
    assert.deepEqual(JSON.parse(text((bad[0] as { data: Uint8Array }).data)), {
      status: '401',
      schemes: 'bearer',
      scope: 'mail',
    })
    assert.equal(last(bad).type, 'failure')
    const plainErr = await drive(xoauth2Mechanism(auth).start(ctx()), 'user=alice\x01auth=Bearer nope\x01\x01', [''])
    assert.deepEqual(JSON.parse(text((plainErr[0] as { data: Uint8Array }).data)), { status: '401', schemes: 'bearer' })
    assert.equal(last(await drive(m.start(ctx()), 'user=alice\x01auth=Bearer boom\x01\x01')).type, 'failure')
    for (const malformed of [
      'auth=Bearer good\x01\x01',
      'user=alice\x01auth=Basic x\x01\x01',
      'user=alice\x01auth=Bearer good\x01',
    ]) {
      assert.deepEqual(last(await drive(m.start(ctx()), malformed)), { type: 'failure', reason: 'malformed' })
    }
    assert.equal(last(await drive(m.start(ctx()), null)).type, 'challenge')
  })
})

describe('SaslService', () => {
  const service = (dir: DirectoryBackend = f.dir, tokens: TokenVerifier[] = [], policy = {}) => {
    const { auth } = authenticator(dir as never, { tokens, policy })
    return createSaslService({
      authenticator: auth,
      mechanisms: [
        scramMechanism(auth, { serverSecret: secret }, true),
        scramMechanism(auth, { serverSecret: secret }),
        plainMechanism(auth),
        loginMechanism(auth),
        oauthBearerMechanism(auth),
        xoauth2Mechanism(auth),
      ],
    })
  }
  const token: TokenVerifier = { name: 't', verify: async () => null }

  test('advertises by TLS, channel binding, directory and token capabilities', () => {
    assert.deepEqual(service().mechanisms(ctx()), ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256', 'PLAIN', 'LOGIN'])
    assert.deepEqual(service().mechanisms(ctx({ tls: null })), [])
    assert.deepEqual(service().mechanisms(ctx({ tls: tlsInfo('TLSv1.2') })), ['SCRAM-SHA-256', 'PLAIN', 'LOGIN'])
    assert.deepEqual(
      service(f.dir, [token]).mechanisms(ctx({ tls: tlsInfo('TLSv1.2'), tlsServerEndPoint: Buffer.alloc(32) })),
      ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256', 'PLAIN', 'LOGIN', 'OAUTHBEARER', 'XOAUTH2'],
    )
    const noScram = Object.create(f.dir, { capabilities: { value: { ...f.dir.capabilities, scram: false } } })
    assert.deepEqual(service(noScram).mechanisms(ctx()), ['PLAIN', 'LOGIN'])
    assert.deepEqual(service(f.dir, [], { plaintextWithoutTls: true }).mechanisms(ctx({ tls: null })), [
      'SCRAM-SHA-256',
      'PLAIN',
      'LOGIN',
    ])
  })

  // v3 #3718: RFC 3207 §4.2 discards all pre-TLS state, so no protocol authenticates (any mechanism) before TLS
  test('no mechanism before TLS unless plaintext is allowed', async () => {
    for (const protocol of ['smtp', 'imap', 'pop3'] as const) {
      const plain = ctx({ protocol, service: protocol, tls: null })
      assert.deepEqual(service().mechanisms(plain), [], protocol)
      assert.deepEqual(await service().start('SCRAM-SHA-256', plain)?.step(null), {
        type: 'failure',
        reason: 'mechanism-unavailable',
      })
      assert.deepEqual(service(f.dir, [], { plaintextWithoutTls: true }).mechanisms(plain), [
        'SCRAM-SHA-256',
        'PLAIN',
        'LOGIN',
      ])
    }
  })

  test('start: unknown is null, unusable fails at once, names are case-insensitive', async () => {
    const s = service()
    assert.equal(s.start('GSSAPI', ctx()), null)
    const unusable = s.start('plain', ctx({ tls: null }))
    assert.deepEqual(await unusable?.step(null), { type: 'failure', reason: 'mechanism-unavailable' })
    unusable?.abort()
    assert.equal((await s.start('plain', ctx())?.step(new TextEncoder().encode('\0alice\0pencil')))?.type, 'success')
  })

  test('add replaces a mechanism by name', async () => {
    const s = service()
    s.add({
      name: 'PLAIN',
      requiresTls: false,
      channelBinding: false,
      verifies: ['password'],
      start: () => ({ step: async () => ({ type: 'failure', reason: 'disabled' }), abort() {} }),
    })
    assert.deepEqual(s.mechanisms(ctx()), ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256', 'PLAIN', 'LOGIN'])
    assert.equal((await s.start('PLAIN', ctx())?.step(null))?.type, 'failure')
  })

  test('verifyPassword (IMAP LOGIN, POP3) needs TLS unless allowed', async () => {
    assert.deepEqual(await service().verifyPassword('alice', 'pencil', ctx({ tls: null })), {
      ok: false,
      reason: 'mechanism-unavailable',
    })
    const ok = await service().verifyPassword('alice', 'pencil', ctx())
    assert.equal(ok.ok && ok.identity.mechanism, 'PLAIN')
    assert.equal(
      (await service(f.dir, [], { plaintextWithoutTls: true }).verifyPassword('alice', 'pencil', ctx({ tls: null })))
        .ok,
      true,
    )
  })
})

describe('CRAM-MD5 (RFC 2195)', () => {
  const answer = (challenge: Uint8Array, user: string, password: string) =>
    `${user} ${createHmac('md5', password).update(challenge).digest('hex')}`

  test('works from stored HMAC-MD5 contexts, without the password', async () => {
    const db = openSqliteDb(':memory:')
    await migrate(db)
    const dir = new SqlDirectory({ db, scrypt: { ln: 4, r: 8, p: 1 }, scramIterations: 4096, cramMd5: true })
    await dir.admin.upsertDomain({ name: 'example.com' as never, tenant: null, kind: 'local' })
    const carol = await dir.admin.upsertPrincipal({
      kind: 'individual',
      name: 'carol',
      tenant: null,
      account: null,
      emails: [],
      disabled: false,
    })
    await dir.admin.setPassword(carol.id, 'tanstaaftanstaaf')
    assert.match((await dir.cramMd5(carol.id)) as string, /^[0-9a-f]{64}$/)
    const { auth, failures } = authenticator(dir)
    const m = cramMd5Mechanism(auth, () => 697170952)
    const ex = m.start(ctx({ tls: null, host: 'postoffice.example' }))
    const challenge = await ex.step(null)
    assert.equal(challenge.type, 'challenge')
    const data = (challenge as { data: Uint8Array }).data
    assert.match(text(data), /^<[0-9a-f]{32}\.697170952@postoffice\.example>$/)
    const ok = await ex.step(new TextEncoder().encode(answer(data, 'carol', 'tanstaaftanstaaf')))
    assert.equal(ok.type === 'success' && ok.identity.mechanism, 'CRAM-MD5')

    const wrong = m.start(ctx())
    const c2 = (await wrong.step(null)) as { data: Uint8Array }
    assert.notEqual(text(data), text(c2.data))
    assert.deepEqual(await wrong.step(new TextEncoder().encode(answer(c2.data, 'carol', 'nope'))), {
      type: 'failure',
      reason: 'bad-credentials',
    })
    assert.equal(failures.at(-1)?.username, 'carol')
    const other = m.start(ctx())
    const c3 = (await other.step(null)) as { data: Uint8Array }
    assert.deepEqual(await other.step(new TextEncoder().encode(answer(c3.data, 'ghost', 'x'))), {
      type: 'failure',
      reason: 'unknown-user',
    })
    for (const bad of ['carol', 'carol xyz', ' 0123456789abcdef0123456789abcdef']) {
      const e = m.start(ctx())
      await e.step(null)
      assert.deepEqual(await e.step(new TextEncoder().encode(bad)), { type: 'failure', reason: 'malformed' })
    }
    assert.deepEqual(await m.start(ctx()).step(new TextEncoder().encode('early')), {
      type: 'failure',
      reason: 'malformed',
    })

    await dir.admin.setTotp(carol.id, 'JBSWY3DPEHPK3PXP')
    const totp = m.start(ctx())
    const c4 = (await totp.step(null)) as { data: Uint8Array }
    assert.equal(
      (await totp.step(new TextEncoder().encode(answer(c4.data, 'carol', 'tanstaaftanstaaf')))).type,
      'failure',
    )

    const { auth: blockedAuth, blocked } = authenticator(dir)
    blocked.add('carol')
    const b = cramMd5Mechanism(blockedAuth).start(ctx())
    const c5 = (await b.step(null)) as { data: Uint8Array }
    assert.deepEqual(await b.step(new TextEncoder().encode(answer(c5.data, 'carol', 'x'))), {
      type: 'failure',
      reason: 'too-many-attempts',
    })

    await dir.admin.setTotp(carol.id, null)
    const { auth: lockedAuth, locked } = authenticator(dir)
    locked.add('carol')
    const l = cramMd5Mechanism(lockedAuth).start(ctx())
    const c7 = (await l.step(null)) as { data: Uint8Array }
    assert.deepEqual(await l.step(new TextEncoder().encode(answer(c7.data, 'carol', 'tanstaaftanstaaf'))), {
      type: 'failure',
      reason: 'bad-credentials',
    })

    const broken = view(dir, { lookup: async () => Promise.reject(new Error('down')) })
    const e = cramMd5Mechanism(authenticator(broken).auth).start(ctx())
    const c6 = (await e.step(null)) as { data: Uint8Array }
    assert.equal(
      ((await e.step(new TextEncoder().encode(answer(c6.data, 'carol', 'x')))) as { reason: string }).reason,
      'temporary',
    )
    await db.close()
  })

  test('without stored contexts CRAM-MD5 always fails', async () => {
    const { auth } = authenticator(f.dir)
    const ex = cramMd5Mechanism(auth).start(ctx())
    const c = (await ex.step(null)) as { data: Uint8Array }
    assert.equal((await ex.step(new TextEncoder().encode(answer(c.data, 'alice', 'pencil')))).type, 'failure')
    assert.equal(await f.dir.cramMd5(f.alice.id), null)
    const noMethod = view(f.dir, { cramMd5: undefined })
    const e2 = cramMd5Mechanism(authenticator(noMethod).auth).start(ctx())
    const c2 = (await e2.step(null)) as { data: Uint8Array }
    assert.equal((await e2.step(new TextEncoder().encode(answer(c2.data, 'alice', 'pencil')))).type, 'failure')
  })
})

describe('EXTERNAL (RFC 4422 Appendix A) over a verified client certificate', () => {
  const certCtx = (subject: string | null, verified = true, emailAddress?: string) =>
    ctx({
      tls: {
        ...tlsInfo(),
        verified,
        peer: subject === null ? null : { subject, fingerprint256: 'AA', ...(emailAddress && { emailAddress }) },
      },
    })

  test('the certificate names the login; authzid rules apply', async () => {
    const { auth } = authenticator(f.dir)
    const m = externalMechanism(auth)
    const [ok] = await drive(m.start(certCtx('Alice', true, 'alice@example.com')), '')
    assert.equal(ok?.type === 'success' && ok.identity.credential, 'certificate')
    const steps = await drive(m.start(certCtx('alice')), null, ['alice@example.com'])
    assert.equal(steps[0]?.type, 'challenge')
    assert.equal(
      last(steps).type === 'success' && (last(steps) as { identity: { authzid: string } }).identity.authzid,
      'alice@example.com',
    )
    assert.deepEqual(last(await drive(m.start(certCtx('alice')), 'bob')), {
      type: 'failure',
      reason: 'bad-credentials',
    })
    assert.deepEqual(last(await drive(m.start(certCtx('nobody')), '')), { type: 'failure', reason: 'unknown-user' })
    assert.deepEqual(last(await drive(m.start(certCtx('alice', false)), '')), {
      type: 'failure',
      reason: 'bad-credentials',
    })
    assert.deepEqual(last(await drive(m.start(certCtx('')), '')), { type: 'failure', reason: 'bad-credentials' })
    assert.deepEqual(await m.start(certCtx('alice')).step(new Uint8Array([0xff])), {
      type: 'failure',
      reason: 'malformed',
    })
    const { auth: blockedAuth, blocked } = authenticator(f.dir)
    blocked.add('alice')
    assert.deepEqual(last(await drive(externalMechanism(blockedAuth).start(certCtx('alice')), '')), {
      type: 'failure',
      reason: 'too-many-attempts',
    })
    const { auth: lockedAuth, locked } = authenticator(f.dir)
    locked.add('alice')
    assert.deepEqual(last(await drive(externalMechanism(lockedAuth).start(certCtx('alice')), '')), {
      type: 'failure',
      reason: 'bad-credentials',
    })
    const broken = view(f.dir, { lookup: async () => Promise.reject(new Error('down')) })
    const temp = last(await drive(externalMechanism(authenticator(broken).auth).start(certCtx('alice')), ''))
    assert.equal((temp as { reason: string }).reason, 'temporary')
  })

  test('offered only with a verified peer certificate', () => {
    const { auth } = authenticator(f.dir)
    const s = createSaslService({ authenticator: auth, mechanisms: [externalMechanism(auth)] })
    assert.deepEqual(s.mechanisms(certCtx('alice')), ['EXTERNAL'])
    assert.deepEqual(s.mechanisms(certCtx('alice', false)), [])
    assert.deepEqual(s.mechanisms(certCtx(null)), [])
  })

  test('certificateLogin', () => {
    assert.equal(certificateLogin({ subject: 'a', emailAddress: 'a@b.example', fingerprint256: 'AA' }), 'a@b.example')
    assert.equal(certificateLogin({ subject: 'bob', fingerprint256: 'AA' }), 'bob')
    assert.equal(certificateLogin({ subject: '', fingerprint256: 'AA' }), null)
  })
})

describe('control characters (RFC 4013 §2.3)', () => {
  const verifier: TokenVerifier = { name: 'test', verify: async () => ({ login: 'alice' }) }

  test('every mechanism fails a login, password or authzid with one as malformed, counted for the IP only', async () => {
    const { auth, failures } = authenticator(f.dir, { tokens: [verifier] })
    const certCtx = ctx({ tls: { ...tlsInfo(), verified: true, peer: { subject: 'alice', fingerprint256: 'AA' } } })
    const exchanges: [ReturnType<typeof plainMechanism>, ReturnType<typeof ctx>, string | null, string[]][] = [
      [plainMechanism(auth), ctx(), '\0alice\0pencil\r\nx', []],
      [plainMechanism(auth), ctx(), '\0alice\r\n\0pencil', []],
      [plainMechanism(auth), ctx(), 'alice\n\0alice\0pencil', []],
      [loginMechanism(auth), ctx(), null, ['alice\0', 'pencil']],
      [loginMechanism(auth), ctx(), null, ['alice', 'pencil\x1b']],
      [cramMd5Mechanism(auth), ctx(), null, [`alice\r\n ${'0'.repeat(32)}`]],
      // the token mechanisms send their error challenge first (RFC 7628 §3.2.3)
      [xoauth2Mechanism(auth), ctx(), 'user=alice\r\n\x01auth=Bearer t\x01\x01', ['']],
      [oauthBearerMechanism(auth), ctx(), 'n,a=alice\r\n,\x01auth=Bearer t\x01\x01', ['\x01']],
      [externalMechanism(auth), certCtx, 'alice\x7f', []],
    ]
    for (const [m, c, initial, responses] of exchanges) {
      assert.deepEqual(last(await drive(m.start(c), initial, responses)), { type: 'failure', reason: 'malformed' })
    }
    for (const [user, gs2] of [
      ['alice\r\n', 'n,,'],
      ['alice', 'n,a=al\x00ice,'],
    ] as const) {
      const ex = scramMechanism(auth, { serverSecret: secret }).start(ctx())
      const step = await ex.step(new TextEncoder().encode(scramClient(user, 'pencil', gs2).first))
      assert.deepEqual(step.type === 'failure' && [step.reason, text(step.data)], [
        'malformed',
        'e=invalid-username-encoding',
      ])
    }
    assert.deepEqual(new Set(failures.map((e) => `${e.username}|${e.reason}`)), new Set(['|malformed']))
    assert.equal(failures.length, exchanges.length + 2)
  })
})

describe('haraka:auth (metrics)', () => {
  test('every credential check publishes its protocol, mechanism and result, never the user', async () => {
    const seen: Record<string, unknown>[] = []
    const collect = (m: unknown) => void seen.push(m as Record<string, unknown>)
    diagnostics_channel.subscribe('haraka:auth', collect)
    try {
      const { auth, blocked } = authenticator(f.dir)
      const plain = plainMechanism(auth)
      await drive(plain.start(ctx()), '\0alice\0pencil')
      await drive(plain.start(ctx()), '\0alice\0wrong')
      await drive(plain.start(ctx()), '\0nobody\0x')
      await drive(plain.start(ctx()), 'alice\0alice')
      blocked.add('192.0.2.1')
      await drive(plain.start(ctx()), '\0alice\0pencil')
      blocked.clear()
      const scram = scramMechanism(auth, { serverSecret: secret }).start(ctx())
      blocked.add('alice')
      await scram.step(new TextEncoder().encode(scramClient('alice', 'pencil').first))
      blocked.clear()
      const down = Object.create(f.dir) as DirectoryBackend
      down.lookup = async () => {
        throw new Error('ldap down')
      }
      const { auth: failing } = authenticator(f.dir, { directory: down })
      await drive(plainMechanism(failing).start(ctx({ protocol: 'smtp' })), '\0alice\0pencil')
      const gone = Object.create(f.dir) as DirectoryBackend
      gone.lookup = async () => {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      }
      const { auth: aborted } = authenticator(f.dir, { directory: gone })
      await drive(loginMechanism(aborted).start(ctx()), null, ['alice', 'pencil'])
    } finally {
      diagnostics_channel.unsubscribe('haraka:auth', collect)
    }
    assert.deepEqual(seen, [
      { session: 'S1', protocol: 'imap', mechanism: 'PLAIN', result: 'ok' },
      { session: 'S1', protocol: 'imap', mechanism: 'PLAIN', result: 'bad-credentials' },
      { session: 'S1', protocol: 'imap', mechanism: 'PLAIN', result: 'unknown-user' },
      { session: 'S1', protocol: 'imap', mechanism: 'PLAIN', result: 'malformed' },
      { session: 'S1', protocol: 'imap', mechanism: 'PLAIN', result: 'too-many-attempts' },
      { session: 'S1', protocol: 'imap', mechanism: 'SCRAM-SHA-256', result: 'too-many-attempts' },
      { session: 'S1', protocol: 'smtp', mechanism: 'PLAIN', result: 'temporary' },
      { session: 'S1', protocol: 'imap', mechanism: 'LOGIN', result: 'aborted' },
    ])
    assert.ok(!JSON.stringify(seen).includes('alice'))
  })
})
