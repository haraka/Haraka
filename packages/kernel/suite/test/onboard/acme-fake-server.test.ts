import assert from 'node:assert/strict'
import { createPublicKey, sign } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { children, read } from '../../../../../conformance/admin/acme/der-read.ts'
import {
  type AccountKey,
  AcmeClient,
  b64u,
  bitString,
  buildCsr,
  commonNameDn,
  contextConstructed,
  createHttp01Responder,
  extension,
  generateAccountKey,
  generateCertKey,
  integer,
  OID,
  oid,
  sequence,
  set,
  signatureAlgorithm,
  signDer,
  subjectAltNameExtension,
  utf8String,
} from '../../src/onboard/acme/index.ts'
import { type AcmeEnv, acmeEnv } from './support/acme-env.ts'

/**
 * The fake CA is the oracle for the client tests, so its own RFC 8555 checks are tested here with hand-built requests.
 */

let env: AcmeEnv
let base: string
const responder = createHttp01Responder()

before(async () => {
  env = await acmeEnv()
  env.mounts.push(responder)
  base = env.acme.directoryUrl.replace(/\/dir$/, '')
})
after(() => env.close())

const nonce = async () => (await fetch(`${base}/new-nonce`, { method: 'HEAD' })).headers.get('replay-nonce') as string

interface Raw {
  key?: AccountKey
  header?: Record<string, unknown>
  payload?: unknown
  contentType?: string
  body?: string
}

/** A flattened JWS with any header, signed ES256 by `key`. */
async function raw(path: string, o: Raw = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const key = o.key ?? generateAccountKey()
  const header = { alg: 'ES256', nonce: await nonce(), url: `${base}${path}`, jwk: key.jwk, ...o.header }
  for (const [k, v] of Object.entries(header)) if (v === undefined) delete header[k as keyof typeof header]
  const p = b64u(JSON.stringify(header))
  const payload = o.payload === null ? '' : b64u(JSON.stringify(o.payload ?? {}))
  const signature = b64u(
    sign('sha256', Buffer.from(`${p}.${payload}`), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }),
  )
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': o.contentType ?? 'application/jose+json' },
    body: o.body ?? JSON.stringify({ protected: p, payload, signature }),
  })
  const text = await res.text()
  return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : { text } }
}

const problem = (r: { status: number; body: Record<string, unknown> }, status: number, type: string) => {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal(r.body.type, `urn:ietf:params:acme:error:${type}`)
}

/** An account, an order for `names`, and its authorizations answered. */
async function readyOrder(names: string[], authorize = true) {
  const key = generateAccountKey()
  const client = new AcmeClient({ directoryUrl: env.acme.directoryUrl, accountKey: key, pollIntervalMs: 5 })
  const kid = await client.account()
  const { url, order } = await client.newOrder(names)
  if (authorize) await client.authorize(order, responder)
  return { key, kid, url, order, client, path: (u: string) => u.slice(base.length) }
}

describe('fake ACME server (RFC 8555 checks)', () => {
  it('serves the directory and nonces; unknown paths 404; GET on a POST route 405', async () => {
    const dir = (await (await fetch(env.acme.directoryUrl)).json()) as Record<string, string>
    assert.equal(dir.newOrder, `${base}/new-order`)
    const head = await fetch(`${base}/new-nonce`, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.ok(head.headers.get('replay-nonce'))
    assert.equal((await fetch(`${base}/new-nonce`)).status, 204)
    assert.equal((await fetch(`${base}/nowhere`)).status, 404)
    assert.equal((await fetch(`${base}/new-order`)).status, 405)
    assert.equal(env.acme.validityMs, 90 * 86_400_000)
  })

  it('checks content type, alg, url, nonce, key id and signature (§6.2-6.5)', async () => {
    problem(await raw('/new-account', { contentType: 'application/json' }), 415, 'malformed')
    problem(await raw('/new-account', { header: { alg: 'RS256' } }), 400, 'badSignatureAlgorithm')
    problem(await raw('/new-account', { header: { url: `${base}/elsewhere` } }), 401, 'unauthorized')
    problem(await raw('/new-account', { header: { nonce: 'made-up' } }), 400, 'badNonce')
    problem(await raw('/new-account', { header: { kid: `${base}/acct/1` } }), 400, 'malformed')
    problem(await raw('/new-account', { header: { jwk: undefined } }), 400, 'malformed')
    const { kid } = await readyOrder(['k.example'], false)
    const kidOnly = { jwk: undefined, kid }
    const r = await raw('/new-account', { header: kidOnly })
    problem(r, 400, 'malformed')
    assert.match(String(r.body.detail), /newAccount needs jwk/)
    assert.match(String((await raw('/new-order', {})).body.detail), /want kid/)
    problem(
      await raw('/new-order', { header: { jwk: undefined, kid: `${base}/acct/999` } }),
      400,
      'accountDoesNotExist',
    )
    const other = generateAccountKey()
    const forged = await raw('/new-account', {
      key: other,
      header: { jwk: generateAccountKey().jwk },
      payload: { termsOfServiceAgreed: true },
    })
    assert.match(String(forged.body.detail), /signature does not verify/)
    assert.match(String((await raw('/new-account', { body: 'not json' })).body.detail), /JSON/)
  })

  it('requires agreement to the terms; finds an existing account for its key', async () => {
    problem(await raw('/new-account', { payload: {} }), 403, 'userActionRequired')
    problem(await raw('/new-account', { payload: null }), 403, 'userActionRequired')
    const key = generateAccountKey()
    const made = await raw('/new-account', {
      key,
      payload: { termsOfServiceAgreed: true, contact: ['mailto:a@b.example'] },
    })
    assert.equal(made.status, 201)
    assert.deepEqual(made.body.contact, ['mailto:a@b.example'])
    assert.equal((await raw('/new-account', { key, payload: null })).status, 200)
  })

  it('keeps objects per account, and orders without identifiers are ready at once', async () => {
    const a = await readyOrder(['own.example'], false)
    const b = await readyOrder(['b.example'], false)
    problem(
      await raw(a.path(a.url), { key: b.key, header: { jwk: undefined, kid: b.kid }, payload: null }),
      404,
      'malformed',
    )
    const empty = await raw('/new-order', { key: a.key, header: { jwk: undefined, kid: a.kid }, payload: {} })
    assert.equal(empty.body.status, 'ready')
  })

  it('finalize: orderNotReady, missing/garbage/unsupported CSR, names mismatch; cert before issue 404', async () => {
    const pending = await readyOrder(['early.example'], false)
    const as = (o: typeof pending) => ({ key: o.key, header: { jwk: undefined, kid: o.kid } })
    problem(
      await raw(pending.path(pending.order.finalize), { ...as(pending), payload: { csr: '' } }),
      403,
      'orderNotReady',
    )
    problem(await raw(`/cert/${pending.url.split('/').pop()}`, { ...as(pending), payload: null }), 404, 'malformed')

    const ready = await readyOrder(['csr.example'])
    const fin = (csr: Uint8Array | null) =>
      raw(ready.path(ready.order.finalize), { ...as(ready), payload: csr === null ? {} : { csr: b64u(csr) } })
    problem(await fin(null), 400, 'badCSR')
    const truncated = await fin(Uint8Array.of(0x30, 0x03, 0x02, 0x01, 0x00))
    problem(truncated, 400, 'badCSR')
    assert.match(String(truncated.body.detail), /not a CertificationRequest/)
    const key = generateCertKey()
    const signedInfo = children(read(buildCsr(['csr.example'], key)))[0]?.raw as Uint8Array
    const unsupported = sequence(signedInfo, sequence(oid('1.2.840.10045.4.3.3')), bitString(Uint8Array.of(0)))
    const r = await fin(unsupported)
    problem(r, 400, 'badCSR')
    assert.match(String(r.body.detail), /unsupported signature 1\.2\.840\.10045\.4\.3\.3/)
    problem(await fin(buildCsr(['csr.example', 'extra.example'], key)), 400, 'badCSR')
  })

  it('accepts a CSR carrying other attributes and extensions, and issues at once with processingPolls 0', async () => {
    env.acme.faults.processingPolls = 0
    try {
      const o = await readyOrder(['attrs.example'])
      const key = generateCertKey()
      const challengePassword = sequence(oid('1.2.840.113549.1.9.7'), set(utf8String('secret')))
      const extensions = sequence(
        extension(OID.basicConstraints, false, sequence()),
        subjectAltNameExtension(['attrs.example']),
      )
      const info = sequence(
        integer(0),
        commonNameDn('attrs.example'),
        createPublicKey(key).export({ type: 'spki', format: 'der' }),
        contextConstructed(0, challengePassword, sequence(oid(OID.extensionRequest), set(extensions))),
      )
      const csr = sequence(info, signatureAlgorithm(key), bitString(signDer(key, info)))
      const r = await raw(o.path(o.order.finalize), {
        key: o.key,
        header: { jwk: undefined, kid: o.kid },
        payload: { csr: b64u(csr) },
      })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.status, 'valid')
      assert.ok(r.body.certificate)
    } finally {
      env.acme.faults.processingPolls = 1
    }
  })

  it('an invalid challenge makes the order invalid with the challenge error', async () => {
    const o = await readyOrder(['fail.example'], false)
    await assert.rejects(o.client.authorize(o.order, { publish() {}, unpublish() {} }))
    const { body } = await o.client.fetchObject<{ status: string; error: { type: string } }>(o.url)
    assert.equal(body.status, 'invalid')
    assert.equal(body.error.type, 'urn:ietf:params:acme:error:incorrectResponse')
  })
})
