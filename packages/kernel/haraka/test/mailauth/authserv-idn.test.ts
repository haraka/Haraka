import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { authservId, ownAuthservId } from 'haraka/mailauth/authserv'

const A = 'mail.xn--bcher-kva.example'

describe('authserv-id of an IDN host (RFC 8601 §5)', () => {
  it('is one id in every form of the name', () => {
    for (const id of [A, A.toUpperCase(), 'mail.bücher.example', 'MAIL.BÜCHER.EXAMPLE', 'mail.bu\u0308cher.example']) {
      assert.equal(authservId(`${id}; dkim=pass`), A, id)
      assert.equal(authservId(`"${id}" 1 (comment); none`), A, id)
    }
  })

  it('keeps a name that is no valid domain as lower case', () => {
    assert.equal(authservId('LocalHost; none'), 'localhost')
  })

  it('writes the own id as an A-label', () => {
    const config = { main: { authserv_id: 'mail.bücher.example', received_spf: true } } as Parameters<
      typeof ownAuthservId
    >[0]
    assert.equal(ownAuthservId(config, 'me.test'), A)
  })
})
