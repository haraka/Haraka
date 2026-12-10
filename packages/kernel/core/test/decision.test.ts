import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  accept,
  cont,
  DEFAULT_ON_ERROR,
  discard,
  disconnect,
  isDecision,
  quarantine,
  reject,
  reply,
  tempfail,
} from '@haraka/core'

describe('decision constructors', () => {
  it('omit unset optional fields', () => {
    assert.deepEqual(accept(), { action: 'accept' })
    assert.deepEqual(disconnect(), { action: 'disconnect' })
    assert.deepEqual(discard(), { action: 'discard' })
    assert.deepEqual(quarantine('spam'), { action: 'quarantine', reason: 'spam' })
    assert.deepEqual(cont(), { action: 'continue' })
  })

  it('carry the fields they are given', () => {
    assert.deepEqual(accept('queued'), { action: 'accept', text: 'queued' })
    assert.deepEqual(reject(550, '5.7.1', 'no', { disconnect: true }), {
      action: 'reject',
      code: 550,
      enhanced: '5.7.1',
      text: 'no',
      disconnect: true,
    })
    assert.deepEqual(reject(550, '5.1.1', ['no', 'such user']), {
      action: 'reject',
      code: 550,
      enhanced: '5.1.1',
      text: ['no', 'such user'],
    })
    assert.deepEqual(tempfail(451, '4.3.0', 'later', { retryAfter: 60 }), {
      action: 'tempfail',
      code: 451,
      enhanced: '4.3.0',
      text: 'later',
      retryAfter: 60,
    })
    assert.deepEqual(tempfail(451, '4.3.0', 'later'), {
      action: 'tempfail',
      code: 451,
      enhanced: '4.3.0',
      text: 'later',
    })
    assert.deepEqual(disconnect(421, '4.3.2', 'bye'), {
      action: 'disconnect',
      code: 421,
      enhanced: '4.3.2',
      text: 'bye',
    })
    assert.deepEqual(discard('dup'), { action: 'discard', reason: 'dup' })
    assert.deepEqual(quarantine('spam', 'Junk'), { action: 'quarantine', reason: 'spam', mailbox: 'Junk' })
  })

  it('reply turns text into reply lines', () => {
    assert.deepEqual(reply(250, undefined, 'ok'), { action: 'reply', reply: { code: 250, lines: ['ok'] } })
    assert.deepEqual(reply(334, '2.0.0', ['a', 'b'], { disconnect: true }), {
      action: 'reply',
      reply: { code: 334, enhanced: '2.0.0', lines: ['a', 'b'] },
      disconnect: true,
    })
  })
})

describe('isDecision', () => {
  it('tells decisions from provided values', () => {
    for (const d of [accept(), reject(550, '5.7.1', 'no'), cont(), reply(250, undefined, 'ok')]) {
      assert.equal(isDecision(d), true)
    }
    for (const v of [null, undefined, 'mx.example', 42, {}, { action: 'deliver' }, { host: 'mx' }]) {
      assert.equal(isDecision(v), false)
    }
  })
})

describe('error policy', () => {
  it('defaults to tempfail (00 §9.1)', () => {
    assert.equal(DEFAULT_ON_ERROR, 'tempfail')
  })
})
