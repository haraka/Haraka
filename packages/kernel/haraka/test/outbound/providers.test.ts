import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { providerOf } from '../../src/outbound/providers.ts'

describe('destination provider groups', () => {
  it('names the provider from the exchange host (tenant domains included), else from the domain, else other', () => {
    assert.equal(providerOf('example.com', 'gmail-smtp-in.l.google.com'), 'google')
    assert.equal(providerOf('contoso.example', 'contoso-com.mail.protection.outlook.com'), 'microsoft')
    assert.equal(providerOf('example.org', 'mta5.am0.yahoodns.net'), 'yahoo')
    assert.equal(providerOf('example.org', 'mx01.mail.icloud.com'), 'apple')
    assert.equal(providerOf('example.org', 'inbound-smtp.us-west-2.amazonaws.com'), 'amazon')
    assert.equal(providerOf('example.org', 'us-smtp-in-01.pphosted.com'), 'proofpoint')
    assert.equal(providerOf('example.org', 'mx.example.org'), 'other')
    assert.equal(providerOf('gmail.com'), 'google')
    assert.equal(providerOf('ICLOUD.COM'), 'apple')
    assert.equal(providerOf('outlook.co.uk'), 'other')
    assert.equal(providerOf('example.org', null), 'other')
  })
})
