import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { after, before, beforeEach, describe, it } from 'node:test'
import {
  ACME_ERROR,
  AcmeClient,
  type AcmeClientOptions,
  AcmeError,
  AcmeProblemError,
  buildCsr,
  createHttp01Responder,
  generateAccountKey,
  generateCertKey,
  type Http01Responder,
} from '../../src/onboard/acme/index.ts'
import { type AcmeEnv, acmeEnv } from './support/acme-env.ts'

let env: AcmeEnv
const responder = createHttp01Responder()

before(async () => {
  env = await acmeEnv()
  env.mounts.push(responder)
})
after(() => env.close())
beforeEach(() => {
  Object.assign(env.acme.faults, { badNonces: 0, processingPolls: 1, retryAfter: '0', rejectIdentifier: () => false })
  env.acme.faults.failures.length = 0
  env.acme.faults.hang.clear()
})

const client = (o: Partial<AcmeClientOptions> = {}) =>
  new AcmeClient({ directoryUrl: env.acme.directoryUrl, accountKey: generateAccountKey(), pollIntervalMs: 5, ...o })

const obtain = (c: AcmeClient, names: string[], r: Http01Responder = responder, signal?: AbortSignal) =>
  c.obtain({ names, csr: buildCsr(names, generateCertKey()), responder: r, ...(signal ? { signal } : {}) })

const rejects = async (p: Promise<unknown>, check: (e: AcmeProblemError) => void) => {
  const err = await p.then(
    () => assert.fail('expected a rejection'),
    (e: unknown) => e,
  )
  assert.ok(err instanceof AcmeProblemError, String(err))
  check(err)
}

describe('AcmeClient against the RFC 8555 fake', () => {
  it('obtains a chain: jwk for newAccount, kid afterwards, POST-as-GET reads, HTTP-01 really fetched', async () => {
    const seenBefore = env.acme.seen.length
    const statuses: string[] = []
    const c = client()
    const got = await c.obtain({
      names: ['a.example', 'b.example'],
      csr: buildCsr(['a.example', 'b.example'], generateCertKey()),
      responder,
      onStatus: (s) => statuses.push(s),
    })
    const seen = env.acme.seen.slice(seenBefore)
    assert.deepEqual(seen[0], { route: 'newAccount', keyId: 'jwk', postAsGet: false })
    assert.ok(seen.slice(1).every((s) => s.keyId === 'kid'))
    assert.ok(seen.filter((s) => s.route === 'authz' || s.route === 'cert').every((s) => s.postAsGet))
    assert.ok(seen.filter((s) => s.route === 'challenge').every((s) => !s.postAsGet))
    assert.deepEqual(statuses, ['pending', 'ready', 'valid'])
    const certs = got.chain.split(/(?<=-----END CERTIFICATE-----\n)/).filter(Boolean)
    assert.equal(certs.length, 2)
    const leaf = new X509Certificate(certs[0] as string)
    assert.ok(leaf.verify(new X509Certificate(certs[1] as string).publicKey))
    assert.ok(leaf.verify(env.acme.ca.certificate.publicKey))
    assert.equal(leaf.subjectAltName, 'DNS:a.example, DNS:b.example')
    assert.match(got.orderUrl, /\/order\/\d+$/)
    assert.equal(responder.pending, 0)
    assert.match(c.accountUrl as string, /\/acct\/\d+$/)
    assert.equal(await c.account(), c.accountUrl)
  })

  it('finds the existing account for a known key', async () => {
    const key = generateAccountKey()
    const first = await client({ accountKey: key }).account('ops@example.com')
    const count = env.acme.accounts
    assert.equal(await client({ accountKey: key }).account(), first)
    assert.equal(env.acme.accounts, count)
  })

  it('retries once on badNonce, then surfaces it', async () => {
    env.acme.faults.badNonces = 1
    await obtain(client(), ['nonce.example'])
    env.acme.faults.badNonces = 2
    await rejects(client().account(), (e) => {
      assert.equal(e.type, `${ACME_ERROR}badNonce`)
      assert.equal(e.status, 400)
    })
  })

  it('surfaces rejectedIdentifier with its subproblems', async () => {
    env.acme.faults.rejectIdentifier = (n) => n.endsWith('.forbidden')
    await rejects(obtain(client(), ['ok.example', 'x.forbidden']), (e) => {
      assert.equal(e.type, `${ACME_ERROR}rejectedIdentifier`)
      assert.equal(e.problem.subproblems?.[0]?.identifier?.value, 'x.forbidden')
      assert.match(e.message, /x\.forbidden: forbidden by policy/)
    })
  })

  it('surfaces a 5xx without a problem document as about:blank', async () => {
    env.acme.faults.failures.push({ route: 'newOrder', status: 503 })
    await rejects(obtain(client(), ['five.example']), (e) => {
      assert.equal(e.type, 'about:blank')
      assert.equal(e.status, 503)
      assert.match(e.message, /HTTP 503 upstream exploded/)
    })
  })

  it('surfaces rateLimited with its Retry-After', async () => {
    env.acme.faults.failures.push({ route: 'newOrder', status: 429, type: 'rateLimited', retryAfter: '3600' })
    await rejects(obtain(client(), ['rate.example']), (e) => {
      assert.equal(e.type, `${ACME_ERROR}rateLimited`)
      assert.equal(e.retryAfterMs, 3_600_000)
    })
  })

  it('reports an invalid challenge with the CA’s error and unpublishes the token', async () => {
    const wrong: Http01Responder & { live: number } = {
      live: 0,
      publish(token) {
        this.live++
        responder.publish(token, 'not-the-key-authorization')
      },
      unpublish(token) {
        this.live--
        responder.unpublish(token)
      },
    }
    await rejects(obtain(client(), ['bad.example'], wrong), (e) => {
      assert.equal(e.type, `${ACME_ERROR}incorrectResponse`)
      assert.equal(e.status, 403)
      assert.match(e.message, /mismatch/)
    })
    assert.equal(wrong.live, 0)
    assert.equal(env.acme.validations.at(-1)?.ok, false)
  })

  it('reports a 404 from the responder as a failed validation', async () => {
    const silent: Http01Responder = { publish() {}, unpublish() {} }
    await rejects(obtain(client(), ['gone.example'], silent), (e) => assert.match(e.message, /HTTP 404/))
  })

  it('aborts a hung request through the AbortSignal', async () => {
    env.acme.faults.hang.add('finalize')
    await assert.rejects(obtain(client(), ['hang.example'], responder, AbortSignal.timeout(300)), {
      name: 'TimeoutError',
    })
  })

  it('aborts while polling', async () => {
    env.acme.faults.processingPolls = 1_000
    env.acme.faults.retryAfter = '1'
    await assert.rejects(obtain(client(), ['poll-abort.example'], responder, AbortSignal.timeout(300)), {
      name: 'TimeoutError',
    })
  })

  it('bounds a long Retry-After, and gives up after pollTimeoutMs', async () => {
    env.acme.faults.retryAfter = '3600'
    env.acme.faults.processingPolls = 2
    await obtain(client({ maxRetryAfterMs: 5 }), ['bounded.example'])
    env.acme.faults.processingPolls = 1_000
    await assert.rejects(obtain(client({ maxRetryAfterMs: 20, pollTimeoutMs: 100 }), ['slow.example']), (e: Error) => {
      assert.ok(e instanceof AcmeError && !(e instanceof AcmeProblemError))
      assert.match(e.message, /still processing after 100 ms/)
      return true
    })
  })

  it('retries the directory after a failed lookup', async () => {
    let calls = 0
    const flaky: typeof fetch = async (input, init) => {
      if (calls++ === 0) throw new TypeError('connection refused')
      return fetch(input, init)
    }
    const c = client({ fetch: flaky })
    await assert.rejects(c.directory(), /connection refused/)
    assert.equal((await c.directory()).newOrder.endsWith('/new-order'), true)
  })

  it('rejects protocol violations: missing Location, missing nonce, wrong certificate type, no http-01', async () => {
    const rewrite =
      (edit: (url: string, res: Response) => Promise<Response> | Response): typeof fetch =>
      async (input, init) =>
        edit(String(input), await fetch(input, init))
    const strip = (res: Response, drop: string) => {
      const headers = new Headers(res.headers)
      headers.delete(drop)
      return new Response(res.body, { status: res.status, headers })
    }

    const noLocation = rewrite((u, r) => (u.endsWith('/new-account') ? strip(r, 'location') : r))
    await assert.rejects(client({ fetch: noLocation }).account(), /newAccount answered without a Location/)

    const noOrderLocation = rewrite((u, r) => (u.endsWith('/new-order') ? strip(r, 'location') : r))
    await assert.rejects(obtain(client({ fetch: noOrderLocation }), ['x.example']), /newOrder answered without/)

    const noNonce = rewrite((u, r) => (u.endsWith('/new-nonce') ? strip(r, 'replay-nonce') : r))
    await assert.rejects(client({ fetch: noNonce }).account(), /sent no Replay-Nonce/)

    const textCert = rewrite((u, r) => (u.includes('/cert/') ? strip(r, 'content-type') : r))
    await assert.rejects(obtain(client({ fetch: textCert }), ['type.example']), /certificate download answered/)

    const noHttp01 = rewrite(async (u, r) => {
      if (!u.includes('/authz/')) return r
      const body = (await r.json()) as { challenges: { type: string }[] }
      body.challenges = body.challenges.filter((c) => c.type !== 'http-01')
      return new Response(JSON.stringify(body), { status: r.status, headers: r.headers })
    })
    await assert.rejects(obtain(client({ fetch: noHttp01 }), ['dns-only.example']), /no http-01 challenge offered/)
  })

  it('reports an authorization that ends invalid without a challenge error, and an order ending invalid', async () => {
    const edit =
      (match: string, change: (body: Record<string, unknown>) => void): typeof fetch =>
      async (input, init) => {
        const res = await fetch(input, init)
        if (!String(input).includes(match) || !res.ok) return res
        const body = (await res.json()) as Record<string, unknown>
        change(body)
        return new Response(JSON.stringify(body), { status: res.status, headers: res.headers })
      }
    const deactivated = edit('/authz/', (b) => {
      if (b.status !== 'pending') b.status = 'deactivated'
    })
    await assert.rejects(
      obtain(client({ fetch: deactivated }), ['deact.example']),
      /authorization for deact\.example is deactivated/,
    )

    const invalidOrder = edit('/order/', (b) => {
      if (b.status !== 'valid') return
      b.status = 'invalid'
      b.error = { type: `${ACME_ERROR}badCSR`, detail: 'nope' }
    })
    await rejects(obtain(client({ fetch: invalidOrder }), ['inv.example']), (e) => {
      assert.equal(e.type, `${ACME_ERROR}badCSR`)
      assert.equal(e.status, 403)
    })

    const bareInvalid = edit('/order/', (b) => {
      if (b.status === 'valid') b.status = 'invalid'
    })
    await assert.rejects(obtain(client({ fetch: bareInvalid }), ['bare.example']), /ended invalid/)

    const preValid = edit('/authz/', (b) => {
      b.status = 'valid'
    })
    await assert.rejects(
      obtain(client({ fetch: preValid, pollTimeoutMs: 50 }), ['skip.example']),
      /still pending after 50 ms/,
    )
  })

  it('the fake CA refuses a CSR whose names differ from the order', async () => {
    const c = client()
    await c.account()
    const { url, order } = await c.newOrder(['csr.example'])
    await c.authorize(order, responder)
    await rejects(c.finalize(url, order, buildCsr(['other.example'], generateCertKey())), (e) =>
      assert.equal(e.type, `${ACME_ERROR}badCSR`),
    )
  })

  it('rejects non-base64url ACME challenge tokens and oversized CA responses', async () => {
    const badTokenFetch: typeof fetch = async (input, init) => {
      const res = await globalThis.fetch(input, init)
      if (!String(input).includes('/authz/')) return res
      const body = (await res.json()) as { challenges: { type: string; token: string }[] }
      for (const ch of body.challenges) ch.token = '../etc/passwd'
      return new Response(JSON.stringify(body), { status: res.status, headers: res.headers })
    }
    const c = client({ fetch: badTokenFetch })
    await c.account()
    const { order } = await c.newOrder(['tok.example'])
    await assert.rejects(c.authorize(order, responder), /invalid.*token/i)

    const hugeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ pad: 'a'.repeat(2 * 1024 * 1024) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    const c2 = client({ fetch: hugeFetch })
    await assert.rejects(c2.directory(), /too large|limit|exceed/i)
    assert.throws(() => responder.publish('../bad', 'x'), /invalid challenge token/i)
  })
})
