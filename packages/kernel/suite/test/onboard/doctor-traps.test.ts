import assert from 'node:assert/strict'
import net from 'node:net'
import { test } from 'node:test'
import { closedPort } from '@haraka/testing'
import { type Zone, zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  type DkimKeyFile,
  type DoctorCheck,
  type DoctorInputs,
  domainRecords,
  port25Probe,
  reverseName,
  runDoctor,
} from '../../src/onboard/index.ts'
import { client, onboardConfig, zoneOf } from './support.ts'

// The common traps, each explained in plain words with the exact value to set.
const IP = '3.136.110.224'
const dkim: DkimKeyFile = {
  domain: 'example.com',
  selector: 's1',
  algorithm: 'ed25519-sha256',
  state: 'active',
  createdAt: 0,
  publicKey: 'MCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=',
}
const records = domainRecords({
  domain: 'example.com',
  me: 'mail.example.com',
  config: onboardConfig({ main: { ipv4: IP } }),
  client: client({}, 'mail.example.com'),
  dkim: [dkim],
})
const inputs: DoctorInputs = {
  domain: 'example.com',
  records,
  mxHosts: ['mail.example.com'],
  addresses: [IP],
  mtaStsPolicy: null,
}
const good = { [reverseName(IP)]: { PTR: ['mail.example.com'] } }

async function doctor(extra: Zone, without: string[] = [], opts: { probePort25?: () => Promise<boolean> } = {}) {
  const zone = zoneOf(
    records.filter((r) => !without.includes(r.id)),
    { ...good, ...extra },
  )
  const report = await runDoctor(inputs, { dns: zoneResolver(zone), ...opts })
  return (id: string) => report.checks.find((c) => c.id === id) as DoctorCheck
}

const apex = (txt: string[]) => ({
  'example.com': { MX: [{ priority: 10, exchange: 'mail.example.com' }], TXT: txt },
})

test("SPF without this server's address: why, and the merged record to set", async () => {
  const c = (await doctor(apex(['v=spf1 include:_spf.google.com ~all']), ['spf']))('spf')
  assert.equal(c.status, 'warn')
  const plain = (await doctor(apex(['v=spf1 ip4:192.0.2.1 -all']), ['spf']))('spf')
  assert.equal(plain.status, 'wrong')
  assert.equal(
    plain.message,
    `SPF doesn't include ip4:${IP}: mail from this server will fail SPF. Set: v=spf1 ip4:192.0.2.1 ip4:${IP} -all`,
  )
  assert.equal(plain.fix, `v=spf1 ip4:192.0.2.1 ip4:${IP} -all`)
})

test('two SPF records: a permanent error for every message; merge them', async () => {
  const c = (await doctor(apex([`v=spf1 ip4:${IP} -all`, 'v=spf1 include:mailgun.org ~all']), ['spf']))('spf')
  assert.equal(c.status, 'wrong')
  assert.match(c.message, /2 SPF records at example\.com: receivers treat that as a permanent error/)
  assert.equal(c.fix, `v=spf1 ip4:${IP} include:mailgun.org -all`)
})

test('SPF over 10 DNS lookups (RFC 7208 §4.6.4), counted through include and redirect, loops bounded', async () => {
  const includes = Array.from({ length: 6 }, (_, i) => `include:s${i}.example.net`)
  const zone: Zone = {
    ...apex([`v=spf1 ip4:${IP} ${includes.join(' ')} redirect=_spf.example.com`]),
    '_spf.example.com': { TXT: ['v=spf1 mx a ptr exists:%{i}.x.example.net -all'] },
    's0.example.net': { TXT: ['v=spf1 include:s0.example.net include:loop.example.net -all'] },
    'loop.example.net': { TXT: ['v=spf1 include:s0.example.net -all'] },
  }
  const c = (await doctor(zone, ['spf']))('spf-lookups')
  assert.equal(c.status, 'wrong')
  assert.equal(c.required, true)
  assert.match(c.message, /^SPF needs more than 10 DNS lookups \(\d+\); receivers stop at 10 and SPF fails/)
  const fine = await doctor({})
  assert.equal(fine('spf-lookups'), undefined)
})

test('DMARC quarantine or reject before the DKIM key verifies', async () => {
  const c = (await doctor({ 's1._domainkey.example.com': { TXT: [] } }, [`dkim:s1`]))('dmarc-dkim')
  assert.equal(c.status, 'wrong')
  assert.match(c.message, /^DMARC p=quarantine is published, but DKIM key s1 does not verify yet/)
  assert.equal((await doctor({}))('dmarc-dkim'), undefined)
})

test('a CNAME at the apex hides the MX and TXT records', async () => {
  const c = (await doctor({ 'example.com': { CNAME: ['example.herokudns.com'] } }, ['mx', 'spf']))('apex-cname')
  assert.equal(c.status, 'wrong')
  assert.match(c.message, /^example\.com is a CNAME to example\.herokudns\.com/)
})

test('MX pointing elsewhere, and missing records, say why with the value to set', async () => {
  const get = await doctor({ 'example.com': { MX: [{ priority: 1, exchange: 'aspmx.l.google.com' }] } }, [
    'mx',
    'dmarc',
  ])
  assert.equal(
    get('mx').message,
    "Mail for example.com goes to 1 aspmx.l.google.com, not to this server. Set MX example.com 10 mail.example.com (only when moving the domain's mail here).",
  )
  assert.equal(get('mx').fix, '10 mail.example.com')
  const nullMx = await doctor({ 'example.com': { MX: [{ priority: 0, exchange: '' }] } }, ['mx'])
  assert.equal(
    nullMx('mx').message,
    "example.com publishes a null MX: it accepts no mail. Set MX example.com 10 mail.example.com (only when moving the domain's mail here).",
  )
  assert.match(get('dmarc').message, /^No DMARC record: .* Set TXT _dmarc\.example\.com v=DMARC1; p=quarantine/)
  const a = (await doctor({ 'mail.example.com': { A: ['198.51.100.1'] } }, [`a:mail.example.com:${IP}`]))(
    `a:mail.example.com:${IP}`,
  )
  assert.match(a.message, /mail\.example\.com resolves to 198\.51\.100\.1, not 3\.136\.110\.224: .*certificate/)
})

test('reverse DNS: ask the hosting provider; on AWS the Elastic IP command', async () => {
  const missing = (await doctor({ [reverseName(IP)]: { PTR: [] } }))(`ptr:${IP}`)
  assert.match(missing.message, /^3\.136\.110\.224 has no reverse DNS \(PTR\).*Ask your hosting provider/)
  assert.equal(missing.fix, 'mail.example.com')
  const aws = (await doctor({ [reverseName(IP)]: { PTR: ['ec2-3-136-110-224.us-east-2.compute.amazonaws.com'] } }))(
    `ptr:${IP}`,
  )
  assert.match(
    aws.message,
    /aws ec2 modify-address-attribute --allocation-id <eipalloc-\.\.\.> --domain-name mail\.example\.com/,
  )
})

test('outbound port 25: the probe reports a block as a warning', async (t) => {
  const blocked = (await doctor({}, [], { probePort25: async () => false }))('port25')
  assert.deepEqual([blocked.status, blocked.required], ['warn', false])
  assert.match(blocked.message, /Outbound port 25 looks blocked/)
  assert.equal((await doctor({}, [], { probePort25: async () => true }))('port25').status, 'ok')
  assert.equal((await doctor({}))('port25'), undefined)
  const server = net.createServer((s) => {
    s.on('error', () => {})
    s.end('220 test\r\n')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const signal = AbortSignal.timeout(2000)
  assert.equal(await port25Probe(`127.0.0.1:${(server.address() as net.AddressInfo).port}`)(signal), true)
  assert.equal(await port25Probe(`127.0.0.1:${await closedPort()}`)(signal), false)
  const gone = new AbortController()
  gone.abort()
  assert.equal(await port25Probe('192.0.2.1:25')(gone.signal), false)
})
