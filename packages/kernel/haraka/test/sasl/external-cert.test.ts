import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import tls from 'node:tls'
import type { TlsInfo } from '#core'
import { certificateLogin } from '#sasl'
import { tlsInfo } from '#wire'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-external-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

/** A self-signed certificate with this `-subj`, and its key. */
function certificate(name: string, subject: string): { key: Buffer; cert: Buffer } {
  const r = spawnSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1'].concat([
      '-subj',
      subject,
      '-keyout',
      `${name}.key`,
      '-out',
      `${name}.pem`,
    ]),
    { cwd: dir, encoding: 'utf8' },
  )
  assert.equal(r.status, 0, r.stderr)
  return { key: fs.readFileSync(path.join(dir, `${name}.key`)), cert: fs.readFileSync(path.join(dir, `${name}.pem`)) }
}

const server = certificate('server', '/CN=mx.test')

/** The TlsInfo the server side of a real handshake reports for a client presenting `client`. */
async function peerOf(client: { key: Buffer; cert: Buffer }): Promise<TlsInfo['peer']> {
  const { promise, resolve } = Promise.withResolvers<TlsInfo['peer']>()
  const srv = tls.createServer({ ...server, requestCert: true, rejectUnauthorized: false, ca: [client.cert] }, (s) => {
    resolve(tlsInfo(s).peer)
    s.destroy()
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const c = tls.connect({
    port: (srv.address() as AddressInfo).port,
    host: '127.0.0.1',
    ...client,
    rejectUnauthorized: false,
  })
  c.on('error', () => undefined)
  try {
    return await promise
  } finally {
    c.destroy()
    srv.close()
  }
}

describe('EXTERNAL: the login a client certificate names (RFC 4422 Appendix A)', () => {
  it('is the subject CN, or its emailAddress', async () => {
    const cn = await peerOf(certificate('cn', '/O=Example/CN=alice'))
    assert.equal(cn && certificateLogin(cn), 'alice')
    const email = await peerOf(certificate('email', '/CN=Alice/emailAddress=alice@example.test'))
    assert.equal(email && certificateLogin(email), 'alice@example.test')
  })

  it('is never another name spelled inside the CN value', async () => {
    const forged = await peerOf(certificate('forged', '/CN=mallory, emailAddress=root@example.test'))
    assert.equal(forged && certificateLogin(forged), 'mallory, emailAddress=root@example.test')
    const twice = await peerOf(certificate('twice', '/CN=alice/CN=root'))
    assert.equal(twice && certificateLogin(twice), null)
  })
})
