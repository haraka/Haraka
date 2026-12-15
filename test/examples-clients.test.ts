import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { signedProfile } from '#suite/autoconfig/index'
import { extension, generateCertKey, OID, oid, sequence } from '#suite/onboard/index'
import {
  localCert,
  logins,
  logSince,
  repo,
  target,
  tailnet,
  unscopedLines,
  verifyProfile,
  writeConfig,
} from '../examples/clients/lib.ts'
import { watchListening } from '../examples/clients/dev.ts'
import { testChain } from '../packages/kernel/suite/test/autoconfig/support/chain.ts'

const run = promisify(execFile)
const NET = { host: 'mac.example.ts.net', addrs: '100.64.7.8,fd7a:115c:a1e0::7:8' }

/** Under the repository, as `dev:clients` writes it: the config's plugins resolve from the workspace's node_modules. */
function tmp(t: { after: (fn: () => void) => void }): string {
  fs.mkdirSync(path.join(repo, '.work'), { recursive: true })
  const dir = fs.mkdtempSync(path.join(repo, '.work', 'test-examples-clients-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('tailnet: the environment wins over local.env', (t) => {
  const file = path.join(tmp(t), 'local.env')
  fs.writeFileSync(file, 'HARAKA_CLIENTS_HOST=file.example.ts.net\nHARAKA_CLIENTS_ADDRS=100.64.0.9\n')
  assert.deepEqual(tailnet({}, file), { host: 'file.example.ts.net', addrs: '100.64.0.9' })
  assert.deepEqual(tailnet({ HARAKA_CLIENTS_HOST: NET.host, HARAKA_CLIENTS_ADDRS: NET.addrs }, file), NET)
})

test('tailnet: neither set names both variables and local.env', () => {
  assert.throws(() => tailnet({}, '/nonexistent/local.env'), /HARAKA_CLIENTS_HOST.*HARAKA_CLIENTS_ADDRS.*local\.env/s)
})

test('the generated tailnet config carries the given name and addresses and passes config check', async (t) => {
  const dir = tmp(t)
  const cfg = { ...target(false, NET), work: dir, configDir: path.join(dir, 'config') }
  writeConfig(cfg, logins(cfg))
  const read = (file: string) => fs.readFileSync(path.join(cfg.configDir, file), 'utf8')
  assert.equal(read('me').trim(), NET.host)
  assert.match(read('http.ini'), new RegExp(`^host=${NET.addrs}$`, 'm'))
  assert.match(read('imap.ini'), new RegExp(`^imaps=\\[${NET.addrs}\\]:58993$`, 'm'))
  assert.match(read('autoconfig.ini'), new RegExp(`^url=https://${NET.host}:58443/dav/$`, 'm'))
  assert.match(read('tls.ini'), new RegExp(`^cert=.*/\\.work/clients/tls/${NET.host}\\.crt$`, 'm'))
  const { stdout } = await run(process.execPath, [
    path.join(repo, 'packages/kernel/suite/src/cli.ts'),
    'config',
    'check',
    '-c',
    dir,
  ])
  assert.match(stdout, /^config OK/)
})

test('the generated local config binds loopback and its own work directory', (t) => {
  const dir = tmp(t)
  const cfg = { ...target(true), work: dir, configDir: path.join(dir, 'config') }
  writeConfig(cfg, logins(cfg))
  const read = (file: string) => fs.readFileSync(path.join(cfg.configDir, file), 'utf8')
  assert.match(read('smtp.ini'), /^host=127\.0\.0\.1,::1$/m)
  assert.match(read('queue.ini'), /^dir=\.\.\/\.\.\/\.work\/clients-local\/queue$/m)
})

test('verifyProfile: a profile signed by a TLS server certificate verifies to its root; another root fails', async (t) => {
  const dir = tmp(t)
  // Let's Encrypt and `tailscale cert` leaves carry serverAuth alone, as iOS accepts for a profile signer
  const serverAuth = extension(OID.extKeyUsage, false, sequence(oid(OID.serverAuth)))
  const chain = testChain(generateCertKey(), [serverAuth])
  const profile = '<plist version="1.0"><dict/></plist>\n'
  const file = path.join(dir, 'alice.mobileconfig')
  fs.writeFileSync(file, signedProfile(profile, { key: chain.keyPem, cert: chain.chainPem, names: [], notAfter: 0 }))
  const root = path.join(dir, 'root.pem')
  fs.writeFileSync(root, chain.rootPem)
  assert.equal(await verifyProfile({ mode: 'local', caFile: root }, file), profile)
  fs.writeFileSync(root, testChain().rootPem)
  await assert.rejects(verifyProfile({ mode: 'local', caFile: root }, file), /Verification failure/)
})

test('localCert: a profile signed by the local certificate verifies to the local CA, as LibreSSL needs', async (t) => {
  const dir = tmp(t)
  const local = {
    ...target(true),
    certFile: path.join(dir, 'tls', 'local.crt'),
    keyFile: path.join(dir, 'tls', 'local.key'),
    caFile: path.join(dir, 'tls', 'ca.crt'),
  }
  localCert(local)
  const file = path.join(dir, 'alice.mobileconfig')
  const profile = '<plist version="1.0"><dict/></plist>\n'
  const [key, cert] = [local.keyFile, local.certFile].map((f) => fs.readFileSync(f, 'utf8')) as [string, string]
  fs.writeFileSync(file, signedProfile(profile, { key, cert, names: [], notAfter: 0 }))
  // LibreSSL (macOS /usr/bin/openssl) takes no CA:false self-signed anchor: unable to get local issuer certificate
  assert.equal(await verifyProfile(local, file), profile)
  const ca = new X509Certificate(fs.readFileSync(local.caFile))
  const leaf = new X509Certificate(cert)
  assert.equal(ca.ca, true)
  assert.equal(leaf.ca, false)
  assert(leaf.checkIssued(ca) && leaf.verify(ca.publicKey))
  assert.equal(leaf.checkHost(local.host), local.host)
  assert.equal(leaf.checkHost('localhost'), 'localhost')
})

test('watchListening: fires once on `listening: ` split across chunks and keeps no more than a marker of output', () => {
  let ready = 0
  const feed = watchListening(() => ready++)
  for (const chunk of ['[boot] starting\nlist', 'ening: smtp 127.0.0.1:58025\n', 'listening: imap\n']) feed(chunk)
  assert.equal(ready, 1)
  let late = 0
  const quiet = watchListening(() => late++)
  const started = performance.now()
  for (let i = 0; i < 20_000; i++) quiet(`${'x'.repeat(1000)}\n`)
  assert.equal(late, 0)
  assert.ok(performance.now() - started < 5000, 'each chunk is checked against a short tail, not all output so far')
})

test('target binds loopback unless the tailnet is asked for', () => {
  assert.equal(target().mode, 'local')
  assert.equal(target().addrs, '127.0.0.1,::1')
})

test('logins: generated at the first start, kept 0600 in the work directory, written into the config', (t) => {
  const dir = tmp(t)
  const cfg = { ...target(true), work: dir, configDir: path.join(dir, 'config') }
  const users = logins(cfg)
  assert.deepEqual(logins(cfg), users)
  assert.equal(fs.statSync(path.join(dir, 'logins.json')).mode & 0o777, 0o600)
  const other = tmp(t)
  assert.notEqual(logins({ work: other }).alice.pass, users.alice.pass)
  writeConfig(cfg, users)
  const accounts = JSON.parse(fs.readFileSync(path.join(cfg.configDir, 'accounts.json'), 'utf8'))
  assert.deepEqual(
    accounts.accounts.map((a: { login: string; password: string }) => [a.login, a.password]),
    [
      [users.alice.user, users.alice.pass],
      [users.bob.user, users.bob.pass],
    ],
  )
  const auth = fs.readFileSync(path.join(cfg.configDir, 'auth.ini'), 'utf8')
  assert.match(auth, new RegExp(`^operator=${users.operator.user}$`, 'm'))
  assert.ok(auth.includes(`\npassword=${users.operator.pass}\n`))
  for (const file of fs.readdirSync(path.join(repo, 'examples/clients/config'))) {
    const tracked = fs.readFileSync(path.join(repo, 'examples/clients/config', file), 'utf8')
    assert.doesNotMatch(tracked, /dev-password/, file)
  }
})

test('logins: a directory seeded without them is not given new passwords it does not have', (t) => {
  const dir = tmp(t)
  fs.writeFileSync(path.join(dir, 'directory.sqlite'), '')
  assert.throws(() => logins({ work: dir }), /directory\.sqlite/)
})

test('logSince reads from a byte offset, also past multi-byte characters', (t) => {
  const file = path.join(tmp(t), 'haraka.log')
  fs.writeFileSync(file, 'é→ before\n')
  const start = fs.statSync(file).size
  fs.appendFileSync(file, 'after\n')
  assert.equal(logSince(file, start), 'after\n')
})

test('unscopedLines: a log line with neither a connection id nor a scope marker', () => {
  const text = [
    '2026-12-15T10:00:00.000Z [INFO] [8839642F-AAAA-4BBB-8CCC-DDDDDDDDDDDD] [imap] SELECT tag=c OK ms=0.4',
    '2026-12-15T10:00:00.000Z [INFO] [8839642F-AAAA-4BBB-8CCC-DDDDDDDDDDDD.1] [smtp] queued',
    '2026-12-15T10:00:00.000Z [NOTICE] [worker:0] [store] compacted',
    '2026-12-15T10:00:00.000Z [WARN] [-] [http] no id',
    'not a log line',
  ].join('\n')
  assert.deepEqual(unscopedLines(text), ['2026-12-15T10:00:00.000Z [WARN] [-] [http] no id'])
})
