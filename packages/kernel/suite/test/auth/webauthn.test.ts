import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import {
  AdminApi,
  base32Decode,
  coseToJwk,
  decodeCbor,
  parseAuthenticatorData,
  SessionStore,
  SqlKeyValueStore,
  hotp,
  totpStep,
  verifyAssertion,
  verifyRegistration,
  WebAuth,
  WebAuthnError,
} from '#auth'
import { authenticator, type Fixture, fixture, view } from './support.ts'

// A software authenticator written from the WebAuthn spec, CBOR (RFC 8949) and COSE (RFC 9053) for the tests.
type Item = number | string | Uint8Array | boolean | null | Item[] | Map<Item, Item>
function cbor(v: Item): Buffer {
  const head = (major: number, n: number) => {
    if (n < 24) return Buffer.from([(major << 5) | n])
    if (n < 256) return Buffer.from([(major << 5) | 24, n])
    if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff])
    const b = Buffer.alloc(5)
    b[0] = (major << 5) | 26
    b.writeUInt32BE(n, 1)
    return b
  }
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v)
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)])
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), v])
  if (typeof v === 'boolean') return Buffer.from([v ? 0xf5 : 0xf4])
  if (v === null) return Buffer.from([0xf6])
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)])
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])])
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url')
const sha256 = (d: Uint8Array | string) => createHash('sha256').update(d).digest()

class SoftKey {
  readonly id = randomBytes(16)
  readonly key: KeyObject
  readonly cose: Map<Item, Item>
  readonly alg: 'es256' | 'ed25519' | 'rs256'
  count = 0
  constructor(alg: 'es256' | 'ed25519' | 'rs256' = 'es256') {
    this.alg = alg
    if (alg === 'es256') {
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      const jwk = publicKey.export({ format: 'jwk' })
      this.key = privateKey
      this.cose = new Map<Item, Item>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x as string, 'base64url')],
        [-3, Buffer.from(jwk.y as string, 'base64url')],
      ])
    } else if (alg === 'ed25519') {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519')
      this.key = privateKey
      this.cose = new Map<Item, Item>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')],
      ])
    } else {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
      const jwk = publicKey.export({ format: 'jwk' })
      this.key = privateKey
      this.cose = new Map<Item, Item>([
        [1, 3],
        [3, -257],
        [-1, Buffer.from(jwk.n as string, 'base64url')],
        [-2, Buffer.from(jwk.e as string, 'base64url')],
      ])
    }
  }
  authData(rpId: string, flags: number, attested: boolean) {
    const count = Buffer.alloc(4)
    count.writeUInt32BE(this.count)
    const parts: Buffer[] = [sha256(rpId), Buffer.from([flags | (attested ? 0x40 : 0)]), count]
    if (attested) {
      const len = Buffer.alloc(2)
      len.writeUInt16BE(this.id.length)
      parts.push(Buffer.alloc(16), len, this.id, cbor(this.cose))
    }
    return Buffer.concat(parts)
  }
  register(challenge: string, origin: string, rpId: string, flags = 0x05, fmt = 'none') {
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }),
    )
    const attestationObject = cbor(
      new Map<Item, Item>([
        ['fmt', fmt],
        ['attStmt', new Map()],
        ['authData', this.authData(rpId, flags, true)],
      ]),
    )
    return {
      id: b64(this.id),
      response: { clientDataJSON: b64(clientDataJSON), attestationObject: b64(attestationObject) },
    }
  }
  assert(challenge: string, origin: string, rpId: string, flags = 0x05, type = 'webauthn.get') {
    this.count++
    const clientDataJSON = Buffer.from(JSON.stringify({ type, challenge, origin }))
    const authenticatorData = this.authData(rpId, flags, false)
    const signed = Buffer.concat([authenticatorData, sha256(clientDataJSON)])
    const signature = sign(this.alg === 'ed25519' ? null : 'sha256', signed, this.key)
    return {
      id: b64(this.id),
      response: {
        clientDataJSON: b64(clientDataJSON),
        authenticatorData: b64(authenticatorData),
        signature: b64(signature),
      },
    }
  }
}

const expected = (type: 'webauthn.create' | 'webauthn.get', challenge: string) => ({
  type,
  challenge,
  origins: new Set(['https://mail.example.com']),
  rpId: 'mail.example.com',
  userVerification: true,
})
const bytes = (s: string) => Buffer.from(s, 'base64url')

describe('WebAuthn verification (W3C WebAuthn §7.1, §7.2)', () => {
  for (const alg of ['es256', 'ed25519', 'rs256'] as const) {
    test(`${alg}: register, then assert; the counter comes back`, () => {
      const k = new SoftKey(alg)
      const reg = k.register('c1', 'https://mail.example.com', 'mail.example.com')
      const created = verifyRegistration(
        {
          clientDataJSON: bytes(reg.response.clientDataJSON),
          attestationObject: bytes(reg.response.attestationObject),
        },
        expected('webauthn.create', 'c1'),
      )
      assert.equal(created.id, reg.id)
      const a = k.assert('c2', 'https://mail.example.com', 'mail.example.com')
      const r = verifyAssertion(
        {
          clientDataJSON: bytes(a.response.clientDataJSON),
          authenticatorData: bytes(a.response.authenticatorData),
          signature: bytes(a.response.signature),
        },
        created.publicKey,
        expected('webauthn.get', 'c2'),
      )
      assert.equal(r.signCount, 1)
    })
  }

  test('refusals: challenge, origin, type, rpId, flags, signature, malformed data', () => {
    const k = new SoftKey()
    const reg = (over: Partial<Parameters<SoftKey['register']>> = []) => {
      const [challenge = 'c', origin = 'https://mail.example.com', rpId = 'mail.example.com', flags = 0x05] = over
      const r = k.register(challenge as string, origin as string, rpId as string, flags as number)
      return () =>
        verifyRegistration(
          { clientDataJSON: bytes(r.response.clientDataJSON), attestationObject: bytes(r.response.attestationObject) },
          expected('webauthn.create', 'c'),
        )
    }
    assert.throws(reg(['other']), /challenge/)
    assert.throws(reg(['c', 'https://evil.example']), /origin/)
    assert.throws(reg(['c', 'https://mail.example.com', 'evil.example']), /rpIdHash/)
    assert.throws(reg(['c', 'https://mail.example.com', 'mail.example.com', 0x01]), /not verified/)
    assert.throws(reg(['c', 'https://mail.example.com', 'mail.example.com', 0x04]), /not present/)
    const pub = coseToJwk(k.cose as never).jwk
    const a = k.assert('c', 'https://mail.example.com', 'mail.example.com', 0x05, 'webauthn.create')
    const assertion = (x: typeof a) => () =>
      verifyAssertion(
        {
          clientDataJSON: bytes(x.response.clientDataJSON),
          authenticatorData: bytes(x.response.authenticatorData),
          signature: bytes(x.response.signature),
        },
        pub,
        expected('webauthn.get', 'c'),
      )
    assert.throws(assertion(a), /type/)
    const good = k.assert('c', 'https://mail.example.com', 'mail.example.com')
    assert.throws(
      assertion({ ...good, response: { ...good.response, signature: b64(Buffer.alloc(70, 1)) } }),
      /signature/,
    )
    assert.throws(
      () =>
        verifyRegistration(
          { clientDataJSON: Buffer.from('nope'), attestationObject: Buffer.alloc(0) },
          expected('webauthn.create', 'c'),
        ),
      /JSON/,
    )
    const cd = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge: 'c', origin: 'https://mail.example.com' }),
    )
    assert.throws(
      () => verifyRegistration({ clientDataJSON: cd, attestationObject: cbor([1]) }, expected('webauthn.create', 'c')),
      /not a CBOR map/,
    )
    const noCred = cbor(
      new Map<Item, Item>([
        ['fmt', 'none'],
        ['authData', k.authData('mail.example.com', 0x05, false)],
      ]),
    )
    assert.throws(
      () => verifyRegistration({ clientDataJSON: cd, attestationObject: noCred }, expected('webauthn.create', 'c')),
      /no attested/,
    )
    assert.throws(
      () =>
        verifyRegistration(
          { clientDataJSON: cd, attestationObject: cbor(new Map<Item, Item>([['authData', 'x']])) },
          expected('webauthn.create', 'c'),
        ),
      /not bytes/,
    )
  })

  test('a credential public key that is not a usable key is a WebAuthnError', () => {
    const k = new SoftKey()
    k.cose.set(-2, Buffer.alloc(1))
    const reg = k.register('c1', 'https://mail.example.com', 'mail.example.com')
    assert.throws(
      () =>
        verifyRegistration(
          {
            clientDataJSON: bytes(reg.response.clientDataJSON),
            attestationObject: bytes(reg.response.attestationObject),
          },
          expected('webauthn.create', 'c1'),
        ),
      WebAuthnError,
    )
  })

  test('CBOR and authenticator data parsers', () => {
    assert.deepEqual(decodeCbor(cbor([1, -2, 'é', true, false, null, 300, 70000]))[0], [
      1,
      -2,
      'é',
      true,
      false,
      null,
      300,
      70000,
    ])
    assert.equal(decodeCbor(Buffer.from([0xf7]))[0], undefined)
    assert.equal(decodeCbor(Buffer.from([0x1b, 0, 0, 0, 1, 0, 0, 0, 0]))[0], 2 ** 32)
    assert.equal(decodeCbor(Buffer.from([0x1b, 0xff, 0, 0, 0, 0, 0, 0, 0]))[0], 0xff00000000000000n)
    assert.equal(decodeCbor(Buffer.from([0x3b, 0xff, 0, 0, 0, 0, 0, 0, 0]))[0], -1n - 0xff00000000000000n)
    for (const bad of [
      [],
      [0x1c],
      [0x19, 1],
      [0x42, 1],
      [0xc0],
      [0xf9, 0, 0],
      [0x5b, 0xff, 0, 0, 0, 0, 0, 0, 0],
      [0x62, 0xff, 0xfe],
    ]) {
      assert.throws(() => decodeCbor(Buffer.from(bad)), Error)
    }
    let deep = cbor(1)
    for (let i = 0; i < 20; i++) deep = Buffer.concat([Buffer.from([0x81]), deep])
    assert.throws(() => decodeCbor(deep), /deeply/)
    assert.throws(() => parseAuthenticatorData(Buffer.alloc(10)), WebAuthnError)
    assert.throws(
      () => parseAuthenticatorData(Buffer.concat([Buffer.alloc(32), Buffer.from([0x41]), Buffer.alloc(4)])),
      /too short/,
    )
    const truncated = Buffer.concat([
      Buffer.alloc(32),
      Buffer.from([0x41]),
      Buffer.alloc(4),
      Buffer.alloc(16),
      Buffer.from([0, 50]),
    ])
    assert.throws(() => parseAuthenticatorData(truncated), /truncated/)
    const notMap = Buffer.concat([
      Buffer.alloc(32),
      Buffer.from([0x41]),
      Buffer.alloc(4),
      Buffer.alloc(16),
      Buffer.from([0, 1, 9]),
      cbor(5),
    ])
    assert.throws(() => parseAuthenticatorData(notMap), /COSE map/)
    assert.throws(
      () =>
        coseToJwk(
          new Map([
            [1, 2],
            [3, -35],
          ]) as never,
        ),
      /unsupported/,
    )
    assert.throws(
      () =>
        coseToJwk(
          new Map<Item, Item>([
            [1, 2],
            [3, -7],
            [-1, 1],
            [-2, 'x'],
          ]) as never,
        ),
      /not bytes/,
    )
  })
})

describe('passkey endpoints', () => {
  let f: Fixture
  let web: WebAuth
  let api: AdminApi
  let locked: Set<string>
  let now = 1_800_000_000_000
  const ORIGIN = 'https://mail.example.com'
  before(async () => {
    f = await fixture({ now: () => now })
    const kv = new SqlKeyValueStore(f.db, () => now)
    const sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000, now: () => now })
    const { auth, locked: lockedNames } = authenticator(f.dir, { tokens: [sessions.verifier()] })
    locked = lockedNames
    web = new WebAuth({
      authenticator: auth,
      sessions,
      kv,
      now: () => now,
      issuer: 'Example',
    })
    api = new AdminApi({ directory: f.dir, webAuth: web })
  })
  after(() => f.close())
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    web.handle(
      new Request(`${ORIGIN}/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
        body: JSON.stringify(body),
      }),
    )
  const json = async (r: Response) => (await r.json()) as Record<string, unknown>

  test('login challenges are budgeted per client address (IPv6: per /64)', async () => {
    const options = (ip?: string) =>
      web.handle(
        new Request(`${ORIGIN}/auth/webauthn/login/options`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN },
          body: '{}',
        }),
        undefined,
        ip === undefined ? undefined : { ip, secure: true },
      )
    for (let i = 0; i < 30; i++) assert.equal((await options('2001:db8:5::1')).status, 200)
    const refused = await options('2001:db8:5::2')
    assert.equal(refused.status, 429)
    assert.equal(refused.headers.get('retry-after'), '60')
    assert.equal((await options('2001:db8:6::1')).status, 200)
    assert.equal((await options('203.0.113.5')).status, 200)
    assert.equal((await options()).status, 200)
  })

  test('register a passkey, then sign in with it; replays and clones are refused', async () => {
    const login = await post('/login', { username: 'alice', password: 'pencil' })
    const cookie = (login.headers.get('set-cookie') as string).split(';')[0] as string
    const h = { cookie, 'x-csrf-token': (await json(login)).csrfToken as string }
    const opts = await json(await post('/webauthn/register/options', {}, h))
    assert.equal((opts.rp as { id: string }).id, 'mail.example.com')
    assert.equal((opts.authenticatorSelection as { userVerification: string }).userVerification, 'required')
    const k = new SoftKey()
    const reg = await post(
      '/webauthn/register',
      { credential: k.register(opts.challenge as string, ORIGIN, 'mail.example.com'), label: 'laptop' },
      h,
    )
    assert.equal(reg.status, 201)
    assert.equal((await json(reg)).label, 'laptop')
    assert.equal(
      (await post('/webauthn/register', { credential: k.register('x', ORIGIN, 'mail.example.com') }, h)).status,
      409,
    )
    const again = await json(await post('/webauthn/register/options', {}, h))
    assert.deepEqual(again.excludeCredentials, [{ type: 'public-key', id: b64(k.id) }])
    const bad = await post('/webauthn/register', { credential: k.register('wrong', ORIGIN, 'mail.example.com') }, h)
    assert.equal(bad.status, 400)
    assert.ok((await f.dir.credentials(f.alice.id)).some((c) => c.kind === 'webauthn' && c.label === 'laptop'))

    // Options never depend on a username (no account or passkey oracle)
    const lo = await json(await post('/webauthn/login/options', { username: 'alice' }))
    assert.deepEqual(lo.allowCredentials, [])
    const assertion = k.assert(lo.challenge as string, ORIGIN, 'mail.example.com')
    const ok = await post('/webauthn/login', { credential: assertion })
    assert.equal(ok.status, 200)
    assert.match(ok.headers.get('set-cookie') as string, /^__Host-haraka_session=hks_/)
    assert.equal((await json(ok)).principal, f.alice.id)
    assert.doesNotMatch(ok.headers.get('set-cookie') as string, /Max-Age/, 'no remember: ends with the browser')
    assert.equal((await post('/webauthn/login', { credential: assertion })).status, 401)
    const remembered = await json(await post('/webauthn/login/options', {}))
    const rememberedLogin = await post('/webauthn/login', {
      credential: k.assert(remembered.challenge as string, ORIGIN, 'mail.example.com'),
      remember: true,
    })
    assert.equal(rememberedLogin.status, 200)
    assert.match(rememberedLogin.headers.get('set-cookie') as string, /; Max-Age=86400$/)

    const discoverable = await json(await post('/webauthn/login/options', {}))
    assert.deepEqual(discoverable.allowCredentials, [])
    k.count = 0
    const cloned = k.assert(discoverable.challenge as string, ORIGIN, 'mail.example.com')
    assert.equal((await post('/webauthn/login', { credential: cloned })).status, 401)

    const ghost = await json(await post('/webauthn/login/options', { username: 'ghost' }))
    assert.deepEqual(ghost.allowCredentials, [])
    const unknown = new SoftKey().assert(ghost.challenge as string, ORIGIN, 'mail.example.com')
    assert.equal((await post('/webauthn/login', { credential: unknown })).status, 401)
    // locked: the right passkey answers as a wrong one
    locked.add(f.alice.id)
    const lo4 = await json(await post('/webauthn/login/options', {}))
    const right = k.assert(lo4.challenge as string, ORIGIN, 'mail.example.com')
    assert.equal((await post('/webauthn/login', { credential: right })).status, 401)
    locked.delete(f.alice.id)
    const lo2 = await json(await post('/webauthn/login/options', {}))
    k.count = 10
    const wrongOrigin = k.assert(lo2.challenge as string, 'https://evil.example', 'mail.example.com')
    assert.equal((await post('/webauthn/login', { credential: wrongOrigin })).status, 401)
    const noChallenge = k.assert('x'.repeat(43), ORIGIN, 'mail.example.com')
    assert.equal((await post('/webauthn/login', { credential: noChallenge })).status, 401)

    await f.dir.admin.upsertPrincipal({ ...f.alice, disabled: true })
    const lo3 = await json(await post('/webauthn/login/options', {}))
    assert.equal(
      (await post('/webauthn/login', { credential: k.assert(lo3.challenge as string, ORIGIN, 'mail.example.com') }))
        .status,
      401,
    )
    await f.dir.admin.upsertPrincipal({ ...f.alice, disabled: false })
  })

  test('passkeys and TOTP change only within 5 minutes of a sign-in; /auth/reauth renews it', async () => {
    const login = await post('/login', { username: 'alice', password: 'pencil' })
    const cookie = (login.headers.get('set-cookie') as string).split(';')[0] as string
    const h = { cookie, 'x-csrf-token': (await json(login)).csrfToken as string }
    const call = (method: string, path: string, body?: unknown) =>
      api.handle(
        new Request(`${ORIGIN}/api/v1/${path}`, {
          method,
          headers: { 'content-type': 'application/json', origin: ORIGIN, ...h },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      )
    const code = (secret: string) => {
      now += 30_000
      return hotp(base32Decode(secret) as Buffer, totpStep(now))
    }
    const refused = async (r: Response) => {
      assert.equal(r.status, 403)
      assert.equal((await json(r)).type, 'reauth-required')
    }
    now += 5 * 60_000 + 1
    await refused(await post('/webauthn/register/options', {}, h))
    await refused(await post('/totp/setup', {}, h))
    await refused(await call('POST', 'me/app-passwords', { label: 'phone' }))
    assert.equal((await post('/reauth', { password: 'wrong' }, h)).status, 401)
    assert.equal((await post('/reauth', { password: 'pencil' })).status, 401)
    assert.equal((await post('/reauth', { password: 'pencil' }, h)).status, 200)

    const opts = await json(await post('/webauthn/register/options', {}, h))
    const k = new SoftKey()
    const credential = k.register(opts.challenge as string, ORIGIN, 'mail.example.com')
    assert.equal((await post('/webauthn/register', { credential, label: 'phone' }, h)).status, 201)
    assert.equal((await call('POST', 'me/app-passwords', { label: 'phone' })).status, 201)
    const { secret } = (await json(await post('/totp/setup', {}, h))) as { secret: string }
    now += 5 * 60_000
    assert.equal((await post('/totp/confirm', { code: code(secret) }, h)).status, 204)

    await refused(await post('/totp/disable', { code: code(secret) }, h))
    await refused(await call('DELETE', `me/credentials/${b64(k.id)}`))
    assert.equal((await post('/reauth', { password: 'pencil' }, h)).status, 401)
    assert.equal((await post('/reauth', { password: 'pencil', totp: code(secret) }, h)).status, 200)
    assert.equal((await post('/totp/disable', { code: code(secret) }, h)).status, 204)
    assert.equal((await call('DELETE', `me/credentials/${b64(k.id)}`)).status, 204)
  })

  test('sign out everywhere ends the sessions a passkey opened; the passkey stays', async () => {
    const login = await post('/login', { username: 'alice', password: 'pencil' })
    const cookie = (login.headers.get('set-cookie') as string).split(';')[0] as string
    const h = { cookie, 'x-csrf-token': (await json(login)).csrfToken as string }
    const k = new SoftKey()
    const opts = await json(await post('/webauthn/register/options', {}, h))
    const reg = { credential: k.register(opts.challenge as string, ORIGIN, 'mail.example.com'), label: 'tablet' }
    assert.equal((await post('/webauthn/register', reg, h)).status, 201)
    const lo = await json(await post('/webauthn/login/options', {}))
    const viaPasskey = await post('/webauthn/login', {
      credential: k.assert(lo.challenge as string, ORIGIN, 'mail.example.com'),
    })
    const passkeyCookie = (viaPasskey.headers.get('set-cookie') as string).split(';')[0] as string
    const session = (c: string) => web.handle(new Request(`${ORIGIN}/auth/session`, { headers: { cookie: c } }))
    assert.equal((await session(passkeyCookie)).status, 200)
    assert.equal((await post('/sign-out-everywhere', {}, h)).status, 204)
    assert.equal((await session(passkeyCookie)).status, 401)
    assert.equal((await session(cookie)).status, 401)
    assert.ok((await f.dir.credentials(f.alice.id)).some((c) => c.kind === 'webauthn' && c.label === 'tablet'))
  })

  test('malformed bodies, cross-origin, signed-out and unsupported directories', async () => {
    assert.equal((await post('/webauthn/login', {})).status, 400)
    assert.equal(
      (await post('/webauthn/login', { credential: { id: 'x', response: { clientDataJSON: '***' } } })).status,
      400,
    )
    assert.equal(
      (
        await post('/webauthn/login', {
          credential: { id: 'x', response: { clientDataJSON: b64(Buffer.from('nope')) } },
        })
      ).status,
      401,
    )
    assert.equal((await post('/webauthn/login/options', {}, { origin: 'https://evil.example' })).status, 403)
    assert.equal((await post('/webauthn/login', {}, { origin: 'https://evil.example' })).status, 403)
    assert.equal((await post('/webauthn/register/options', {})).status, 401)
    const kv = new SqlKeyValueStore(f.db, () => now)
    const sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000, now: () => now })
    const noPasskeys = new WebAuth({
      authenticator: authenticator(view(f.dir, { webauthn: undefined })).auth,
      sessions,
      kv,
    })
    const res = await noPasskeys.handle(
      new Request(`${ORIGIN}/auth/webauthn/login/options`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    )
    assert.equal(res.status, 405)
  })
})
