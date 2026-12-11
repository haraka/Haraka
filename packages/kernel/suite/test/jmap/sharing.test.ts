import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { PrincipalId } from 'haraka/core'
import { ANYONE_PRINCIPAL_ID, granteeOfJmapId, jmapPrincipalId, principalType } from '../../src/jmap/sharing.ts'

describe('JMAP principal ids', () => {
  it('encodes directory ids as JMAP Ids and back', () => {
    for (const id of ['p1', 'ldap:cn=Jane Doe,ou=people,dc=example,dc=com', 'ü']) {
      const encoded = jmapPrincipalId(id as PrincipalId)
      assert.match(encoded, /^P[A-Za-z0-9_-]+$/)
      assert.equal(granteeOfJmapId(encoded), id)
    }
    assert.equal(jmapPrincipalId('anyone'), ANYONE_PRINCIPAL_ID)
    assert.equal(granteeOfJmapId('anyone'), 'anyone')
  })

  it('refuses ids that are not ours', () => {
    assert.equal(granteeOfJmapId('a123'), null)
    assert.equal(granteeOfJmapId('P'), null)
    assert.equal(granteeOfJmapId('PcB'), null)
  })

  it('maps directory kinds to RFC 9670 types', () => {
    assert.deepEqual(['individual', 'group', 'list', 'resource', 'shared', 'domain'].map(principalType), [
      'individual',
      'group',
      'group',
      'resource',
      'other',
      'other',
    ])
  })
})
