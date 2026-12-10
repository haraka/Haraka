import assert from 'node:assert/strict'
import http from 'node:http'
import { after, before, test } from 'node:test'
import { createOidcVerifier, DirectoryError } from '@haraka/auth'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

let server: http.Server
let issuer: string
let sign: (claims: Record<string, unknown>, opts?: { exp?: string; iss?: string; aud?: string }) => Promise<string>
let other: typeof sign
let discovery = true
let jwksHits = 0

before(async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256')
  const stranger = await generateKeyPair('ES256')
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' }
  server = http.createServer((req, res) => {
    if (req.url === '/realm/.well-known/openid-configuration' && discovery) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }))
    } else if (req.url === '/realm/jwks') {
      jwksHits++
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ keys: [jwk] }))
    } else if (req.url === '/empty/.well-known/openid-configuration') {
      res.end('{}')
    } else {
      res.statusCode = 404
      res.end()
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}/realm`
  const signer =
    (key: Parameters<SignJWT['sign']>[0]) =>
    (claims: Record<string, unknown>, opts: { exp?: string; iss?: string; aud?: string } = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setIssuer(opts.iss ?? issuer)
        .setAudience(opts.aud ?? 'haraka')
        .setIssuedAt()
        .setExpirationTime(opts.exp ?? '5m')
        .sign(key)
  sign = signer(privateKey)
  other = signer(stranger.privateKey)
})
after(() => new Promise<void>((r) => server.close(() => r())))

test('a valid token from the issuer names the login (email claim by default)', async () => {
  const v = createOidcVerifier({ issuer: `${issuer}/`, audience: 'haraka' })
  assert.equal(v.name, `oidc:${issuer}`)
  assert.deepEqual(await v.verify(await sign({ email: 'alice@example.com', email_verified: true })), {
    login: 'alice@example.com',
  })
  assert.deepEqual(await v.verify(await sign({ email: 'alice@example.com' })), { login: 'alice@example.com' })
})

test('refused: wrong issuer, audience, signature, expiry, unverified email, missing claim, not a JWT', async () => {
  const v = createOidcVerifier({ issuer, audience: ['haraka', 'webmail'] })
  assert.deepEqual(await v.verify(await sign({ email: 'a@x' }, { aud: 'webmail' })), { login: 'a@x' })
  assert.equal(await v.verify(await sign({ email: 'a@x' }, { iss: 'https://evil.example' })), null)
  assert.equal(await v.verify(await sign({ email: 'a@x' }, { aud: 'other' })), null)
  assert.equal(await v.verify(await other({ email: 'a@x' })), null)
  assert.equal(await v.verify(await sign({ email: 'a@x' }, { exp: '-10m' })), null)
  assert.equal(await v.verify(await sign({ email: 'a@x', email_verified: false })), null)
  assert.equal(await v.verify(await sign({ sub: 'x' })), null)
  assert.equal(await v.verify('hks_opaque-session-token'), null)
  assert.equal(await v.verify('a.b.c'), null)
})

test('username claim and required scope', async () => {
  const v = createOidcVerifier({
    issuer,
    audience: 'haraka',
    jwksUri: `${issuer}/jwks`,
    usernameClaim: 'preferred_username',
    requiredScope: 'mail',
  })
  assert.deepEqual(await v.verify(await sign({ preferred_username: 'alice', scope: 'openid mail' })), {
    login: 'alice',
  })
  assert.deepEqual(await v.verify(await sign({ preferred_username: 'alice', scp: ['mail'] })), { login: 'alice' })
  assert.equal(await v.verify(await sign({ preferred_username: 'alice', scope: 'openid' })), null)
  assert.equal(await v.verify(await sign({ preferred_username: 'alice' })), null)
  assert.deepEqual(await v.verify(await sign({ preferred_username: 'bob', email_verified: false, scope: 'mail' })), {
    login: 'bob',
  })
})

test('an unreachable issuer is temporary; discovery is retried after a failure', async () => {
  discovery = false
  const v = createOidcVerifier({ issuer, audience: 'haraka' })
  const token = await sign({ email: 'a@x' })
  await assert.rejects(v.verify(token), (e: unknown) => e instanceof DirectoryError && e.temporary)
  discovery = true
  assert.deepEqual(await v.verify(token), { login: 'a@x' })
  const empty = createOidcVerifier({ issuer: issuer.replace('/realm', '/empty'), audience: 'haraka' })
  await assert.rejects(empty.verify(token), DirectoryError)
  const down = createOidcVerifier({
    issuer: 'http://127.0.0.1:1/x',
    audience: 'haraka',
    jwksUri: 'http://127.0.0.1:1/jwks',
    timeoutMs: 500,
  })
  await assert.rejects(
    down.verify(token),
    (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_UNAVAILABLE',
  )
  const ac = new AbortController()
  ac.abort(new Error('stop'))
  await assert.rejects(v.verify(token, ac.signal), /stop/)
  assert.ok(jwksHits >= 1)
})

// A token the IdP issued to another application must not open the mailbox
test('an audience is required', async () => {
  for (const audience of [[], '', ['haraka', '']])
    assert.throws(() => createOidcVerifier({ issuer, audience }), { code: 'DIRECTORY_INVALID' })
  const v = createOidcVerifier({ issuer, audience: 'haraka' })
  assert.equal(await v.verify(await sign({ email: 'a@x' }, { aud: 'some-other-app' })), null)
})
