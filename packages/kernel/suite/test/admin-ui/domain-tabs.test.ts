import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { domainPage, domainTabs } from '../../src/admin-ui/domain-tabs.ts'

describe('the domain page tabs', () => {
  it('opens the overview for the bare domain route and for a sub-page it does not know', () => {
    assert.deepEqual(domainPage(null, null), { tab: 'overview', card: null, focus: null, report: null })
    assert.equal(domainPage('nonsense', null).tab, 'overview')
  })

  it('opens the DNS tab for the old dns and publish links, and keeps what they point at', () => {
    assert.deepEqual(domainPage('dns', null), { tab: 'dns', card: null, focus: null, report: null })
    assert.deepEqual(domainPage('dns', 'spf'), { tab: 'dns', card: null, focus: 'spf', report: null })
    assert.deepEqual(domainPage('publish', null), {
      tab: 'dns',
      card: 'card-publish-dns-records',
      focus: null,
      report: null,
    })
  })

  it('opens the DMARC tab for the reports, one report, and the old DMARC setting link', () => {
    assert.deepEqual(domainPage('dmarc', null), { tab: 'dmarc', card: null, focus: null, report: null })
    assert.deepEqual(domainPage('dmarc', 'r1'), { tab: 'dmarc', card: null, focus: null, report: 'r1' })
    assert.deepEqual(domainPage('dmarc-setting', null), { tab: 'dmarc', card: null, focus: null, report: null })
  })

  it('lists the DMARC tab for a local domain only, in the order overview, DNS, DMARC', () => {
    assert.deepEqual(domainTabs('a.test', true), [
      { tab: 'overview', href: '#/domains/a.test' },
      { tab: 'dns', href: '#/domains/a.test/dns' },
      { tab: 'dmarc', href: '#/domains/a.test/dmarc' },
    ])
    assert.deepEqual(
      domainTabs('a.test', false).map((t) => t.tab),
      ['overview', 'dns'],
    )
  })
})
