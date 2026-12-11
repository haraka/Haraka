import { createHash, createPublicKey, type JsonWebKey, type KeyObject, randomBytes, verify } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { OID } from '../../../packages/kernel/suite/src/onboard/acme/index.ts'
import { type TestCa, createTestCa } from './ca.ts'
import { at, children, oidString, read } from './der-read.ts'

/**
 * An in-process ACME server written from RFC 8555 for the client's tests: real JWS verification, nonces, orders,
 * authorizations, HTTP-01 validation by fetching the client's responder, CSR checks and issuance from a test CA.
 * `faults` injects the failures the client must handle.
 */

const ERR = 'urn:ietf:params:acme:error:'

export interface Fault {
  readonly route: Route
  readonly status: number
  /** An ACME error name (`rateLimited`) or omitted for a bare status without a problem document. */
  readonly type?: string
  readonly retryAfter?: string
}

export type Route = 'newNonce' | 'newAccount' | 'newOrder' | 'order' | 'finalize' | 'authz' | 'challenge' | 'cert'

export interface Faults {
  /** Answer the next n signed requests with `badNonce`. */
  badNonces: number
  /** Consumed front to back, first match by route. */
  readonly failures: Fault[]
  /** Routes whose requests never get an answer. */
  readonly hang: Set<Route>
  rejectIdentifier: (name: string) => boolean
  /** Order polls answered `processing` after finalize before the certificate is issued. */
  processingPolls: number
  /** Retry-After seconds sent with pending/processing objects. */
  retryAfter: string
}

export interface Seen {
  readonly route: Route
  readonly keyId: 'jwk' | 'kid'
  readonly postAsGet: boolean
}

export interface FakeAcmeOptions {
  /** Where HTTP-01 validation connects for an identifier (the client's responder). */
  readonly resolve: (identifier: string) => { host: string; port: number }
  readonly ca?: TestCa
  readonly validityMs?: number
  readonly now?: () => number
}

export interface FakeAcme {
  readonly directoryUrl: string
  readonly ca: TestCa
  readonly faults: Faults
  readonly seen: readonly Seen[]
  readonly validations: readonly { identifier: string; ok: boolean }[]
  readonly accounts: number
  validityMs: number
  close(): Promise<void>
}

interface Account {
  readonly url: string
  readonly jwk: JsonWebKey
  readonly contact: readonly string[]
}

interface Challenge {
  readonly id: string
  readonly token: string
  status: 'pending' | 'processing' | 'valid' | 'invalid'
  error?: object
}

interface Authz {
  readonly id: string
  readonly identifier: string
  readonly account: Account
  status: 'pending' | 'valid' | 'invalid'
  readonly challenge: Challenge
}

interface Order {
  readonly id: string
  readonly account: Account
  readonly identifiers: readonly string[]
  readonly authz: readonly Authz[]
  status: 'pending' | 'ready' | 'processing' | 'valid' | 'invalid'
  processingLeft: number
  csrKey?: KeyObject
  certificate?: string
  error?: object
}

class Problem extends Error {
  readonly status: number
  readonly type: string
  readonly extra: object
  constructor(status: number, type: string, detail: string, extra: object = {}) {
    super(detail)
    this.status = status
    this.type = type
    this.extra = extra
  }
}

const b64uJson = (s: string): unknown => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))

const thumbprint = (jwk: JsonWebKey): string =>
  createHash('sha256')
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
    .digest('base64url')

/** RFC 2986: verifies the request's signature and returns its key and dNSNames. */
export function parseCsr(der: Uint8Array): { key: KeyObject; names: string[]; cn: string } {
  const [infoNode, algNode, sigNode] = children(read(der))
  if (!infoNode || !algNode || !sigNode) throw new Error('not a CertificationRequest')
  const info = children(infoNode)
  const key = createPublicKey({ key: Buffer.from(at(info, 2).raw), format: 'der', type: 'spki' })
  const alg = oidString(at(children(algNode), 0))
  if (alg !== OID.ecdsaWithSha256 && alg !== OID.sha256WithRsa) throw new Error(`unsupported signature ${alg}`)
  if (!verify('sha256', infoNode.raw, key, sigNode.value.subarray(1))) throw new Error('CSR signature does not verify')
  const cnValue = children(at(children(at(children(at(info, 1)), 0)), 0))
  const cn = Buffer.from(at(cnValue, 1).value).toString('utf8')
  const names: string[] = []
  for (const attr of children(at(info, 3))) {
    const [type, values] = children(attr)
    if (!type || !values || oidString(type) !== OID.extensionRequest) continue
    for (const ext of children(at(children(values), 0))) {
      const parts = children(ext)
      if (oidString(at(parts, 0)) !== OID.subjectAltName) continue
      const generalNames = read(at(parts, parts.length - 1).value)
      for (const gn of children(generalNames)) if (gn.tag === 0x82) names.push(Buffer.from(gn.value).toString('ascii'))
    }
  }
  return { key, names, cn }
}

/** HTTP-01 (RFC 8555 §8.3): GET over plain HTTP with the identifier as Host. */
function fetchChallenge(target: { host: string; port: number }, identifier: string, token: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: target.host,
        port: target.port,
        path: `/.well-known/acme-challenge/${token}`,
        headers: { host: identifier },
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c: string) => {
          body += c
        })
        res.on('end', () => (res.statusCode === 200 ? resolve(body) : reject(new Error(`HTTP ${res.statusCode}`))))
      },
    )
    req.on('error', reject)
  })
}

export async function startFakeAcme(o: FakeAcmeOptions): Promise<FakeAcme> {
  const now = o.now ?? Date.now
  const ca = o.ca ?? createTestCa()
  const nonces = new Set<string>()
  const accounts = new Map<string, Account>()
  const orders = new Map<string, Order>()
  const authzs = new Map<string, Authz>()
  const challenges = new Map<string, Authz>()
  const seen: Seen[] = []
  const validations: { identifier: string; ok: boolean }[] = []
  const faults: Faults = {
    badNonces: 0,
    failures: [],
    hang: new Set(),
    rejectIdentifier: () => false,
    processingPolls: 1,
    retryAfter: '0',
  }
  let base = ''
  let counter = 0
  const nextId = () => `${++counter}`
  const state = { validityMs: o.validityMs ?? 90 * 86_400_000 }

  const nonce = () => {
    const n = randomBytes(16).toString('base64url')
    nonces.add(n)
    return n
  }

  const orderJson = (order: Order) => {
    refresh(order)
    return {
      status: order.status,
      expires: new Date(now() + 7 * 86_400_000).toISOString(),
      identifiers: order.identifiers.map((value) => ({ type: 'dns', value })),
      authorizations: order.authz.map((a) => `${base}/authz/${a.id}`),
      finalize: `${base}/order/${order.id}/finalize`,
      ...(order.certificate ? { certificate: `${base}/cert/${order.id}` } : {}),
      ...(order.error ? { error: order.error } : {}),
    }
  }

  const authzJson = (a: Authz) => ({
    identifier: { type: 'dns', value: a.identifier },
    status: a.status,
    expires: new Date(now() + 7 * 86_400_000).toISOString(),
    challenges: [
      { type: 'dns-01', url: `${base}/chall/dns-${a.challenge.id}`, token: a.challenge.token, status: 'pending' },
      challengeJson(a),
    ],
  })

  const challengeJson = (a: Authz) => ({
    type: 'http-01',
    url: `${base}/chall/${a.challenge.id}`,
    token: a.challenge.token,
    status: a.challenge.status,
    ...(a.challenge.error ? { error: a.challenge.error } : {}),
  })

  function refresh(order: Order): void {
    if (order.status === 'pending') {
      const failed = order.authz.find((a) => a.status === 'invalid')
      if (failed) {
        order.status = 'invalid'
        order.error = failed.challenge.error
      } else if (order.authz.every((a) => a.status === 'valid')) order.status = 'ready'
    }
  }

  function issue(order: Order): void {
    order.certificate = ca.issue(order.csrKey as KeyObject, order.identifiers, now() - 60_000, now() + state.validityMs)
    order.status = 'valid'
  }

  async function validate(a: Authz): Promise<void> {
    const expected = `${a.challenge.token}.${thumbprint(a.account.jwk)}`
    let error: string | undefined
    try {
      const body = await fetchChallenge(o.resolve(a.identifier), a.identifier, a.challenge.token)
      // RFC 8555 §8.3: trailing whitespace is ignored.
      if (body.trimEnd() !== expected) error = `key authorization mismatch: ${JSON.stringify(body.slice(0, 100))}`
    } catch (err) {
      error = `fetching the challenge failed: ${(err as Error).message}`
    }
    validations.push({ identifier: a.identifier, ok: error === undefined })
    if (error === undefined) {
      a.challenge.status = 'valid'
      a.status = 'valid'
      return
    }
    a.challenge.status = 'invalid'
    a.challenge.error = { type: `${ERR}incorrectResponse`, detail: error, status: 403 }
    a.status = 'invalid'
  }

  interface Signed {
    readonly account: Account | null
    readonly jwk: JsonWebKey | null
    readonly payload: unknown
    readonly postAsGet: boolean
  }

  /** RFC 8555 §6.2-6.5: JWS checks, in the order the RFC lists the errors. */
  function verifyJws(route: Route, url: string, contentType: string, text: string): Signed {
    if (!contentType.startsWith('application/jose+json'))
      throw new Problem(415, `${ERR}malformed`, 'want application/jose+json')
    const jws = JSON.parse(text) as { protected: string; payload: string; signature: string }
    const header = b64uJson(jws.protected) as {
      alg: string
      nonce: string
      url: string
      jwk?: JsonWebKey
      kid?: string
    }
    if (header.alg !== 'ES256') throw new Problem(400, `${ERR}badSignatureAlgorithm`, `alg ${header.alg}`)
    if (header.url !== url) throw new Problem(401, `${ERR}unauthorized`, `url ${header.url} is not ${url}`)
    if (!nonces.delete(header.nonce) || faults.badNonces > 0) {
      if (faults.badNonces > 0) faults.badNonces--
      throw new Problem(400, `${ERR}badNonce`, 'stale nonce')
    }
    if ((header.jwk === undefined) === (header.kid === undefined))
      throw new Problem(400, `${ERR}malformed`, 'exactly one of jwk and kid')
    if (route === 'newAccount' && header.jwk === undefined)
      throw new Problem(400, `${ERR}malformed`, 'newAccount needs jwk')
    if (route !== 'newAccount' && header.kid === undefined) throw new Problem(400, `${ERR}malformed`, 'want kid')
    const account = header.kid === undefined ? null : (accounts.get(header.kid) ?? null)
    if (header.kid !== undefined && account === null) throw new Problem(400, `${ERR}accountDoesNotExist`, header.kid)
    const jwk = header.jwk ?? (account as Account).jwk
    const ok = verify(
      'sha256',
      Buffer.from(`${jws.protected}.${jws.payload}`),
      { key: createPublicKey({ key: jwk as never, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
      Buffer.from(jws.signature, 'base64url'),
    )
    if (!ok) throw new Problem(400, `${ERR}malformed`, 'JWS signature does not verify')
    seen.push({ route, keyId: header.jwk ? 'jwk' : 'kid', postAsGet: jws.payload === '' })
    return {
      account,
      jwk: header.jwk ?? null,
      payload: jws.payload === '' ? null : b64uJson(jws.payload),
      postAsGet: jws.payload === '',
    }
  }

  const owned = <T extends { account: Account }>(map: Map<string, T>, id: string, s: Signed): T => {
    const item = map.get(id)
    if (item === undefined || item.account !== s.account) throw new Problem(404, `${ERR}malformed`, 'no such object')
    return item
  }

  type Reply = { status: number; body: unknown; headers?: Record<string, string> }

  function signedRoute(route: Exclude<Route, 'newNonce'>, id: string, s: Signed): Reply {
    switch (route) {
      case 'newAccount': {
        const tp = thumbprint(s.jwk as JsonWebKey)
        const existing = [...accounts.values()].find((a) => thumbprint(a.jwk) === tp)
        const p = (s.payload ?? {}) as { termsOfServiceAgreed?: boolean; contact?: string[] }
        if (existing) return { status: 200, body: { status: 'valid' }, headers: { location: existing.url } }
        if (p.termsOfServiceAgreed !== true) throw new Problem(403, `${ERR}userActionRequired`, 'agree to the terms')
        const account: Account = { url: `${base}/acct/${nextId()}`, jwk: s.jwk as JsonWebKey, contact: p.contact ?? [] }
        accounts.set(account.url, account)
        return { status: 201, body: { status: 'valid', contact: account.contact }, headers: { location: account.url } }
      }
      case 'newOrder': {
        const p = s.payload as { identifiers?: { type: string; value: string }[] }
        const ids = (p.identifiers ?? []).map((i) => i.value)
        const rejected = ids.filter((n) => faults.rejectIdentifier(n))
        if (rejected.length)
          throw new Problem(400, `${ERR}rejectedIdentifier`, 'policy forbids these names', {
            subproblems: rejected.map((value) => ({
              type: `${ERR}rejectedIdentifier`,
              detail: 'forbidden by policy',
              identifier: { type: 'dns', value },
            })),
          })
        const account = s.account as Account
        const order: Order = {
          id: nextId(),
          account,
          identifiers: ids,
          authz: ids.map((identifier) => {
            const a: Authz = {
              id: nextId(),
              identifier,
              account,
              status: 'pending',
              challenge: { id: nextId(), token: randomBytes(32).toString('base64url'), status: 'pending' },
            }
            authzs.set(a.id, a)
            challenges.set(a.challenge.id, a)
            return a
          }),
          status: 'pending',
          processingLeft: 0,
        }
        orders.set(order.id, order)
        return { status: 201, body: orderJson(order), headers: { location: `${base}/order/${order.id}` } }
      }
      case 'order': {
        const order = owned(orders, id, s)
        if (order.status === 'processing' && order.processingLeft-- <= 0) issue(order)
        return {
          status: 200,
          body: orderJson(order),
          headers: order.status === 'processing' ? { 'retry-after': faults.retryAfter } : {},
        }
      }
      case 'authz': {
        const a = owned(authzs, id, s)
        return {
          status: 200,
          body: authzJson(a),
          headers: a.status === 'pending' ? { 'retry-after': faults.retryAfter } : {},
        }
      }
      case 'challenge': {
        const a = owned(challenges, id, s)
        if (a.challenge.status === 'pending' && !s.postAsGet) {
          a.challenge.status = 'processing'
          setImmediate(() => void validate(a))
        }
        return { status: 200, body: challengeJson(a), headers: { link: `<${base}/authz/${a.id}>;rel="up"` } }
      }
      case 'finalize': {
        const order = owned(orders, id, s)
        refresh(order)
        if (order.status !== 'ready') throw new Problem(403, `${ERR}orderNotReady`, `order is ${order.status}`)
        const csr = (s.payload as { csr?: string }).csr ?? ''
        let parsed: ReturnType<typeof parseCsr>
        try {
          parsed = parseCsr(Buffer.from(csr, 'base64url'))
        } catch (err) {
          throw new Problem(400, `${ERR}badCSR`, (err as Error).message)
        }
        const want = [...order.identifiers].sort().join(',')
        if ([...new Set(parsed.names)].sort().join(',') !== want || !order.identifiers.includes(parsed.cn))
          throw new Problem(400, `${ERR}badCSR`, `CSR names ${parsed.names.join(',')} are not ${want}`)
        order.csrKey = parsed.key
        order.processingLeft = faults.processingPolls
        order.status = 'processing'
        if (order.processingLeft === 0) issue(order)
        return { status: 200, body: orderJson(order), headers: { location: `${base}/order/${order.id}` } }
      }
      case 'cert': {
        const order = owned(orders, id, s)
        if (!order.certificate) throw new Problem(404, `${ERR}malformed`, 'not issued')
        return {
          status: 200,
          body: `${order.certificate}${ca.pem}`,
          headers: { 'content-type': 'application/pem-certificate-chain' },
        }
      }
    }
  }

  const ROUTES: [RegExp, Route][] = [
    [/^\/new-nonce$/, 'newNonce'],
    [/^\/new-account$/, 'newAccount'],
    [/^\/new-order$/, 'newOrder'],
    [/^\/order\/(\w+)\/finalize$/, 'finalize'],
    [/^\/order\/(\w+)$/, 'order'],
    [/^\/authz\/(\w+)$/, 'authz'],
    [/^\/chall\/([\w-]+)$/, 'challenge'],
    [/^\/cert\/(\w+)$/, 'cert'],
  ]

  const server = http.createServer((req, res) => {
    const path = new URL(req.url as string, base).pathname
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      const text = typeof body === 'string' ? body : JSON.stringify(body)
      res.writeHead(status, {
        'content-type': 'application/json',
        'replay-nonce': nonce(),
        'cache-control': 'no-store',
        link: `<${base}/dir>;rel="index"`,
        ...headers,
      })
      res.end(req.method === 'HEAD' ? undefined : text)
    }
    const problem = (p: Problem) =>
      send(
        p.status,
        { type: p.type, detail: p.message, status: p.status, ...p.extra },
        { 'content-type': 'application/problem+json' },
      )

    let chunks = ''
    req.setEncoding('utf8')
    req.on('data', (c: string) => {
      chunks += c
    })
    req.on('end', () => {
      if (path === '/dir')
        return send(200, {
          newNonce: `${base}/new-nonce`,
          newAccount: `${base}/new-account`,
          newOrder: `${base}/new-order`,
          revokeCert: `${base}/revoke-cert`,
          keyChange: `${base}/key-change`,
          meta: { termsOfService: `${base}/terms` },
        })
      const matched = ROUTES.map(([re, r]) => [re.exec(path), r] as const).find(([m]) => m !== null)
      const route = matched?.[1]
      if (route === undefined) return send(404, { type: `${ERR}malformed`, detail: 'not found' })
      if (faults.hang.has(route)) return
      const fault = faults.failures.findIndex((f) => f.route === route)
      if (fault >= 0) {
        const f = faults.failures.splice(fault, 1)[0] as Fault
        const headers: Record<string, string> = f.retryAfter ? { 'retry-after': f.retryAfter } : {}
        if (f.type === undefined)
          return send(f.status, 'upstream exploded', { 'content-type': 'text/plain', ...headers })
        return send(
          f.status,
          { type: `${ERR}${f.type}`, detail: `injected ${f.type}`, status: f.status },
          {
            'content-type': 'application/problem+json',
            ...headers,
          },
        )
      }
      if (route === 'newNonce') return send(req.method === 'HEAD' ? 200 : 204, '')
      if (req.method !== 'POST') return send(405, { type: `${ERR}malformed`, detail: 'POST only' })
      try {
        const signed = verifyJws(route, `${base}${path}`, req.headers['content-type'] ?? '', chunks)
        const reply = signedRoute(route, (matched?.[0]?.[1] ?? '') as string, signed)
        return send(reply.status, reply.body, reply.headers)
      } catch (err) {
        if (err instanceof Problem) return problem(err)
        return problem(new Problem(400, `${ERR}malformed`, (err as Error).message))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  return {
    directoryUrl: `${base}/dir`,
    ca,
    faults,
    seen,
    validations,
    get accounts() {
      return accounts.size
    },
    get validityMs() {
      return state.validityMs
    },
    set validityMs(ms: number) {
      state.validityMs = ms
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
