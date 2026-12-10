import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import tls from 'node:tls'
import { createLogger, type ListenerName, textSink } from '@haraka/core'
import { waitFor } from '@haraka/testing'
import { createWireDriver, type RunningListener } from '@haraka/wire'
import { tlsSchema } from '../src/config.ts'
import { startHttp } from '../src/http.ts'
import { ocspRequest, ocspStapler, ocspUrl, ocspValidity } from '../src/ocsp.ts'

const lines: string[] = []
const log = createLogger({ sinks: [textSink((l) => lines.push(l))], level: 'info' }, { scope: 'boot' })
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-ocsp-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const openssl = (...args: string[]) => {
  const r = spawnSync('openssl', args, { cwd: dir, encoding: 'buffer' })
  assert.equal(r.status, 0, r.stderr.toString())
  return r.stdout
}
const file = (name: string, text?: string) => {
  const p = path.join(dir, name)
  if (text !== undefined) fs.writeFileSync(p, text)
  return p
}

/** DER: a TLV with a short or two-byte length, enough for test responses. */
const tlv = (tag: number, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts)
  const len = body.length < 0x80 ? [body.length] : [0x82, body.length >> 8, body.length & 0xff]
  return Buffer.concat([Buffer.from([tag, ...len]), body])
}
const gt = (ms: number) => tlv(0x18, Buffer.from(`${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`))
const BASIC_OID = Buffer.from('06092b0601050507300101', 'hex')

/** An RFC 6960 OCSPResponse for `serial` (signature bytes are not checked by the stapler). */
function response(serial: Uint8Array, at: number, next: number | null, status = 0): Buffer {
  const certId = tlv(0x30, tlv(0x30), tlv(0x04), tlv(0x04), serial)
  const single = tlv(0x30, certId, Buffer.from([0x80, 0x00]), gt(at), ...(next === null ? [] : [tlv(0xa0, gt(next))]))
  const data = tlv(0x30, tlv(0xa0, tlv(0x02, Buffer.from([0]))), tlv(0xa2, tlv(0x04)), gt(at), tlv(0x30, single))
  const basic = tlv(0x30, data, tlv(0x30), tlv(0x03, Buffer.from([0])))
  return tlv(0x30, tlv(0x0a, Buffer.from([status])), tlv(0xa0, tlv(0x30, BASIC_OID, tlv(0x04, basic))))
}

let responder: http.Server
let port = 0
/** What the responder answers next; the requests it got. */
let answer: (req: Buffer) => { status: number; body: Uint8Array } = () => ({ status: 500, body: Buffer.alloc(0) })
const requests: Buffer[] = []
let caPem = ''
let leafPem = ''
let leafKey = ''
let plainPem = ''

before(async () => {
  responder = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      requests.push(body)
      const a = answer(body)
      res.writeHead(a.status, { 'content-type': 'application/ocsp-response' })
      res.end(a.body)
    })
  })
  await new Promise<void>((r) => responder.listen(0, '127.0.0.1', r))
  port = (responder.address() as AddressInfo).port
  file('ca.cnf', '[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:true\n')
  openssl(
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
    '-subj',
    '/CN=Test OCSP CA',
    '-days',
    '2',
    '-config',
    'ca.cnf',
  )
  file(
    'leaf.cnf',
    `[v3]\nsubjectAltName=DNS:mail.example.test,IP:127.0.0.1\nauthorityInfoAccess=OCSP;URI:http://127.0.0.1:${port}/\n[plain]\nsubjectAltName=DNS:plain.example.test\n`,
  )
  for (const [name, ext] of [
    ['leaf', 'v3'],
    ['plain', 'plain'],
  ] as const) {
    openssl(
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      `${name}.key`,
      '-out',
      `${name}.csr`,
      '-subj',
      `/CN=${name}.example.test`,
      '-config',
      'ca.cnf',
    )
    openssl(
      'x509',
      '-req',
      '-in',
      `${name}.csr`,
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-set_serial',
      '0x8123456789',
      '-out',
      `${name}.pem`,
      '-days',
      '2',
      '-extfile',
      'leaf.cnf',
      '-extensions',
      ext,
    )
  }
  caPem = fs.readFileSync(file('ca.pem'), 'utf8')
  leafPem = fs.readFileSync(file('leaf.pem'), 'utf8')
  leafKey = fs.readFileSync(file('leaf.key'), 'utf8')
  plainPem = fs.readFileSync(file('plain.pem'), 'utf8')
})
after(() => new Promise<void>((r) => responder.close(() => r())))

const der = (pem: string) => new X509Certificate(pem).raw

describe('OCSP stapling (RFC 6960, v3 tls.ini requestOCSP)', () => {
  it('builds the request openssl builds and reads the responder URL', () => {
    const ours = ocspRequest(der(leafPem), der(caPem)).der
    // a file: on GitHub's Linux runners stdout is a socket, which openssl cannot fopen as /dev/stdout
    openssl('ocsp', '-issuer', file('ca.pem'), '-cert', file('leaf.pem'), '-no_nonce', '-reqout', 'req.der')
    const theirs = fs.readFileSync(path.join(dir, 'req.der'))
    assert.equal(Buffer.from(ours).toString('hex'), theirs.toString('hex'))
    assert.equal(ocspUrl(new X509Certificate(leafPem)), `http://127.0.0.1:${port}/`)
    assert.equal(ocspUrl(new X509Certificate(plainPem)), null)
  })

  it('reads a response for this certificate and refuses others', () => {
    const { serial } = ocspRequest(der(leafPem), der(caPem))
    const t = Date.UTC(2026, 11, 7, 12)
    assert.deepEqual(ocspValidity(response(serial, t, t + 3_600_000), serial), {
      thisUpdate: t,
      nextUpdate: t + 3_600_000,
    })
    assert.deepEqual(ocspValidity(response(serial, t, null), serial).nextUpdate, null)
    assert.throws(() => ocspValidity(response(serial, t, null, 6), serial), /unsuccessful/)
    assert.throws(() => ocspValidity(response(tlv(0x02, Buffer.from([7])), t, null), serial), /no response for this/)
    assert.throws(() => ocspValidity(Buffer.from([0x30, 0x85, 1, 2, 3, 4, 5]), serial), /bad DER length/)
    assert.throws(() => ocspValidity(Buffer.from([0x30, 0x10]), serial), /truncated/)
    const notBasic = tlv(
      0x30,
      tlv(0x0a, Buffer.from([0])),
      tlv(0xa0, tlv(0x30, tlv(0x06, Buffer.from([1])), tlv(0x04))),
    )
    assert.throws(() => ocspValidity(notBasic, serial), /not a basic response/)
    const badTime = Buffer.from(
      response(serial, t, null)
        .toString('latin1')
        .replace(/\d{14}Z/g, 'yesterday00000Z'),
      'latin1',
    )
    assert.throws(() => ocspValidity(badTime, serial), /GeneralizedTime/)
  })

  it('fetches once, staples from the cache, refreshes halfway to nextUpdate and keeps the old one on failure', async () => {
    let now = Date.now()
    const { serial } = ocspRequest(der(leafPem), der(caPem))
    const good = response(serial, now, now + 4 * 3_600_000)
    answer = () => ({ status: 200, body: good })
    requests.length = 0
    const staple = ocspStapler({ log, now: () => now })
    assert.deepEqual(await staple(der(leafPem), der(caPem)), good)
    assert.deepEqual(await staple(der(leafPem), der(caPem)), good)
    assert.equal(requests.length, 1)
    assert.equal(await staple(der(plainPem), der(caPem)), null)
    assert.equal(await staple(der(leafPem), null), null)
    assert.equal(requests.length, 1)

    now += 2.5 * 3_600_000
    answer = () => ({ status: 503, body: Buffer.alloc(0) })
    assert.deepEqual(await staple(der(leafPem), der(caPem)), good, 'a valid response is stapled while it refreshes')
    await waitFor(
      () => lines.some((l) => l.includes('OCSP request to') && l.includes('HTTP 503')),
      'the failed refresh',
    )
    assert.equal(requests.length, 2)
    assert.deepEqual(await staple(der(leafPem), der(caPem)), good, 'kept after the failed refresh')
    assert.equal(requests.length, 2, 'the failure backs off')
    now += 2 * 3_600_000
    assert.equal(await staple(der(leafPem), der(caPem)), null, 'expired')
  })

  it('staples nothing for an oversized or bad answer, then backs off', async () => {
    let now = Date.now()
    const staple = ocspStapler({ log, now: () => now, retryMs: 1000 })
    answer = () => ({ status: 200, body: Buffer.alloc(70_000) })
    requests.length = 0
    assert.equal(await staple(der(leafPem), der(caPem)), null)
    assert.ok(lines.some((l) => l.includes('over 65536 bytes')))
    assert.equal(await staple(der(leafPem), der(caPem)), null)
    assert.equal(requests.length, 1)
    now += 1001
    answer = () => ({ status: 200, body: Buffer.from('not der') })
    assert.equal(await staple(der(leafPem), der(caPem)), null)
    assert.equal(requests.length, 2)
  })

  it('staples on a TLS listener (with and without SNI) and on the HTTPS listener', async () => {
    const now = Date.now()
    const { serial } = ocspRequest(der(leafPem), der(caPem))
    const good = response(serial, now, now + 3_600_000)
    answer = () => ({ status: 200, body: good })
    const staple = ocspStapler({ log })
    const chain = `${leafPem}${caPem}`
    const driver = createWireDriver()
    const wire: RunningListener = await driver.listen(
      {
        options: {
          listener: { name: 'ocsp' as ListenerName, protocol: 'smtp', host: '127.0.0.1', port: 0, implicitTls: true },
          tls: {
            mode: 'implicit',
            certStore: { name: 't', lookup: async () => ({ key: leafKey, cert: chain, names: [], notAfter: 0 }) },
            handshakeTimeoutMs: 5000,
            ocsp: staple,
          },
          proxy: { enabled: false, versions: [1], trusted: [], headerTimeoutMs: 1000 },
          timeouts: { idleMs: 5000, writeStallMs: 5000 },
          backpressure: { readHighWaterMark: 1 << 16, writeHighWaterMark: 1 << 16, corkPerTurn: true },
          logProtocol: false,
        },
        reusePort: false,
        backlog: 16,
        handler: {
          createEngine: () => ({ buffered: 0, push: () => [], submit: () => [], transport: () => [] }),
          onEvent: () => undefined,
        },
      },
      log,
    )
    const https = await startHttp({
      host: '127.0.0.1',
      port: 0,
      tls: { key: leafKey, cert: chain, ocsp: staple },
      mounts: () => [],
      authorize: async () => null,
      log,
    })
    const stapled = (p: number, servername?: string) =>
      new Promise<Buffer | null>((resolve, reject) => {
        let got: Buffer | null = null
        const s = tls.connect({
          port: p,
          host: '127.0.0.1',
          ...(servername && { servername }),
          requestOCSP: true,
          rejectUnauthorized: false,
        })
        s.on('OCSPResponse', (r: Buffer) => {
          got = r
        })
        s.once('secureConnect', () => {
          s.destroy()
          resolve(got)
        })
        s.once('error', reject)
      })
    try {
      assert.deepEqual(await stapled(wire.info.port, 'mail.example.test'), good)
      assert.deepEqual(await stapled(wire.info.port), good)
      assert.deepEqual(await stapled(https.port), good)
    } finally {
      await wire.drain(0)
      await https.close()
    }
  })

  it('goes on without a staple when the stapler fails', async () => {
    const { ocspListener } = await import('@haraka/wire')
    const got = await new Promise<unknown[]>((resolve) =>
      ocspListener(() => Promise.reject(new Error('x')))(Buffer.alloc(0), null, (...a) => resolve(a)),
    )
    assert.deepEqual(got, [null])
  })

  it('reads tls.ini ocsp_stapling, else v3 requestOCSP or enableOCSPStapling', async () => {
    const value = async (main: Record<string, unknown>) => {
      const r = await tlsSchema['~standard'].validate({ main })
      return (r as { value: { main: { ocsp_stapling: boolean } } }).value.main.ocsp_stapling
    }
    assert.deepEqual(
      await Promise.all([
        value({}),
        value({ requestOCSP: 'true' }),
        value({ enableOCSPStapling: 'yes' }),
        value({ requestOCSP: 'true', ocsp_stapling: 'false' }),
      ]),
      [false, true, true, false],
    )
  })
})
