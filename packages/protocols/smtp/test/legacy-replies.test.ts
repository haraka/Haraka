import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { legacyReply, legacyReplyTable, phaseDefaults } from '../src/index.ts'
import type { LegacyVerdict, RespondHook } from '../src/index.ts'

const code = (hook: RespondHook, v: LegacyVerdict) => legacyReply(hook, v).reply?.code ?? null
const effects = (hook: RespondHook, v: LegacyVerdict) => legacyReply(hook, v).effects

describe('legacy reply table (01 §2.5)', () => {
  it('matches the v3.5.2 code matrix (#3705: DENYSOFTDISCONNECT 421, a message over the size limit 552)', () => {
    // hook: DENY, DENYSOFT, DENYDISCONNECT, DENYSOFTDISCONNECT, DISCONNECT, CONT, OK
    const matrix: Record<RespondHook, (number | null)[]> = {
      lookup_rdns: [554, 421, 554, 421, 554, null, null],
      connect: [554, 421, 554, 421, 554, 220, 220],
      helo: [550, 450, 550, 421, 250, 250, 250],
      ehlo: [550, 450, 550, 421, 250, 250, 250],
      mail: [550, 450, 550, 421, 250, 250, 250],
      rcpt: [550, 450, 550, 421, 550, 550, null],
      rcpt_ok: [550, 450, 550, 421, 250, 250, 250],
      data: [554, 451, 554, 421, 354, 354, 354],
      data_post: [550, 450, 550, 421, null, null, null],
      max_data_exceeded: [552, 450, 552, 552, 552, 552, 552],
      queue: [550, 450, 550, 421, 451, 451, null],
      queue_outbound: [550, 450, 550, 421, null, null, null],
      vrfy: [550, 450, 550, 421, 252, 252, 250],
      noop: [500, 250, 500, 250, 250, 250, 250],
      unrecognized_command: [500, 500, 521, 421, 500, 500, null],
    }
    const verdicts: LegacyVerdict[] = [
      'DENY',
      'DENYSOFT',
      'DENYDISCONNECT',
      'DENYSOFTDISCONNECT',
      'DISCONNECT',
      'CONT',
      'OK',
    ]
    for (const [hook, codes] of Object.entries(matrix) as [RespondHook, (number | null)[]][]) {
      assert.deepEqual(
        verdicts.map((v) => code(hook, v)),
        codes,
        hook,
      )
    }
    assert.deepEqual(Object.keys(legacyReplyTable).sort(), Object.keys(matrix).sort())
  })

  it('keeps the v3 side effects', () => {
    assert.deepEqual(effects('connect', 'DENY'), ['loop'])
    assert.deepEqual(effects('connect', 'DENYDISCONNECT'), ['close'])
    assert.deepEqual(effects('ehlo', 'DENY'), ['clear-hello'])
    assert.deepEqual(effects('mail', 'DENYSOFT'), ['reset-transaction'])
    assert.deepEqual(effects('mail', 'DISCONNECT'), [], 'next(DISCONNECT) after mail accepts')
    assert.deepEqual(effects('rcpt', 'DENY'), ['pop-recipient'])
    assert.deepEqual(effects('rcpt', 'OK'), ['next-phase'])
    assert.deepEqual(effects('data_post', 'CONT'), ['next-phase'])
    assert.deepEqual(effects('queue_outbound', 'CONT'), ['core-default'])
    assert.deepEqual(effects('lookup_rdns', 'CONT'), ['core-default'])
    assert.deepEqual(effects('unrecognized_command', 'OK'), ['no-reply'])
    assert.deepEqual(effects('unrecognized_command', 'HOOK_NEXT'), ['next-phase'])
    assert.deepEqual(effects('unrecognized_command', 'CONT'), ['errors++'])
  })

  it('fills default texts, prefers the plugin msg, and lets a DSN override the code', () => {
    assert.deepEqual(legacyReply('rcpt', 'CONT', undefined, { rcpt: '<x@y>' }).reply, {
      code: 550,
      enhanced: '5.7.1',
      lines: ['I cannot deliver mail for <x@y>'],
    })
    assert.deepEqual(legacyReply('mail', 'DENY', undefined, {}).reply?.lines, ['{sender} denied'])
    assert.deepEqual(legacyReply('data', 'DENY', 'spam\nreally').reply?.lines, ['spam', 'really'])
    assert.deepEqual(legacyReply('data', 'DENY', '').reply?.lines, ['Message denied'])
    assert.deepEqual(legacyReply('helo', 'CONT', ['hi', 'there']).reply, { code: 250, lines: ['hi', 'there'] })
    assert.deepEqual(legacyReply('helo', 'CONT').reply, { code: 250, lines: [''] })
    assert.deepEqual(legacyReply('rcpt', 'DENY', { code: 551, enhanced: '5.1.6', text: 'moved' }).reply, {
      code: 551,
      enhanced: '5.1.6',
      lines: ['moved'],
    })
    assert.deepEqual(legacyReply('rcpt', 'DENY', { code: 550, text: 'no' }).reply, { code: 550, lines: ['no'] })
    assert.equal(legacyReply('rcpt', 'OK', { code: 550, text: 'ignored' }).reply, null)
  })

  it('has native defaults with 4.3.0 crash replies; connect crashes close (00 §9.1)', () => {
    for (const [phase, d] of Object.entries(phaseDefaults)) {
      assert.equal(d.crash.enhanced, '4.3.0', phase)
      assert.equal(d.crashCloses, phase === 'connect', phase)
      assert.equal(d.crash.code, phase === 'connect' ? 421 : 451)
    }
  })
})
