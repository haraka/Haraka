import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { type DnsServer, startDnsServer } from '../../../../../conformance/outbound/dns-server.ts'
import { stubResolver } from '../../src/outbound/index.ts'

describe('stub resolver: negative answers', () => {
  let server: DnsServer
  before(async () => {
    server = await startDnsServer({
      'example.test': {
        ttl: 900,
        records: [
          { type: 'SOA', nsname: 'ns.example.test', hostmaster: 'h.example.test', serial: 1, minttl: 600 },
          { type: 'A', address: '192.0.2.1' },
        ],
      },
      'bare.test': { records: [{ type: 'A', address: '192.0.2.2' }] },
    })
  })
  after(() => server.close())

  test('an empty or NXDOMAIN answer carries how long it may be cached: the lower of the SOA TTL and MINIMUM', async () => {
    const dns = stubResolver({ host: '127.0.0.1', port: server.port })
    const nodata = await dns.resolve('example.test', 'TXT')
    assert.deepEqual([nodata.records.length, nodata.nxdomain, nodata.ttl], [0, false, 600])
    const nxdomain = await dns.resolve('nothing.example.test', 'A')
    assert.deepEqual([nxdomain.nxdomain, nxdomain.ttl], [true, 600])
  })

  test('a positive answer keeps the record TTL; a negative one without a SOA is 0', async () => {
    const dns = stubResolver({ host: '127.0.0.1', port: server.port })
    assert.equal((await dns.resolve('example.test', 'A')).ttl, 900)
    assert.equal((await dns.resolve('bare.test', 'TXT')).ttl, 0)
  })
})
