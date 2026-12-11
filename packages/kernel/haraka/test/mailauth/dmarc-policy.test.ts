import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { dmarcPolicy } from '../../src/mailauth/index.ts'

const dns = zoneResolver({
  '_dmarc.strict.test': { TXT: ['v=DMARC1; p=reject; sp=quarantine'] },
  'sub.strict.test': { A: ['192.0.2.1'] },
  'strict.test': { A: ['192.0.2.1'] },
  '_dmarc.loose.test': { TXT: ['v=DMARC1; p=none'] },
  'loose.test': { A: ['192.0.2.1'] },
  '_dmarc.odd.test': { TXT: ['v=DMARC1; p=bogus'] },
  'odd.test': { A: ['192.0.2.1'] },
  'plain.test': { A: ['192.0.2.1'] },
  '_dmarc.broken.test': { fail: { code: 'DNS_SERVFAIL' } },
  'broken.test': { A: ['192.0.2.1'] },
})

describe('dmarcPolicy', () => {
  it("is the domain's p, a subdomain's inherited sp, null without a usable record", async () => {
    assert.equal(await dmarcPolicy('Strict.test', dns), 'reject')
    assert.equal(await dmarcPolicy('sub.strict.test', dns), 'quarantine')
    assert.equal(await dmarcPolicy('loose.test', dns), 'none')
    assert.equal(await dmarcPolicy('odd.test', dns), null)
    assert.equal(await dmarcPolicy('plain.test', dns), null)
  })

  it('throws when DNS fails', async () => {
    await assert.rejects(dmarcPolicy('broken.test', dns))
  })
})
