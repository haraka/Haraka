import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { type DecideSpec, definePluginFor, type SessionContext, sessionContext, type Verdict } from '@haraka/core'
import { bindCompat, createConnection, legacyDecision, legacyDefinition } from '@haraka/legacy'
import { createTestKernel } from '@haraka/testing'
import * as constants from '@haraka/constants'

interface Hooks {
  helo: DecideSpec<SessionContext, [host: string], Verdict>
  connect: DecideSpec<SessionContext, [], Verdict>
  data: DecideSpec<SessionContext, [], Verdict>
}

const definePlugin = definePluginFor<Hooks>()
const C = constants as unknown as Record<string, number>
const hooks = {
  helo: { kind: 'decide', context: sessionContext },
  connect: { kind: 'decide', context: sessionContext, crashCloses: true },
  data: { kind: 'decide', context: sessionContext },
} as const

const v3 = (
  name: string,
  methods: Record<string, (next: (rc?: number, msg?: unknown) => void, ...a: unknown[]) => unknown>,
) => ({
  name,
  timeout: 0,
  hooks: Object.fromEntries(Object.keys(methods).map((m) => [m.replace(/^hook_/, ''), [m]])),
  ...methods,
})

describe('legacy plugins in the kernel', () => {
  it('interleave with native plugins in config/plugins order and map verdicts', async () => {
    const ran: string[] = []
    const kit = createTestKernel<Hooks>({
      hooks,
      plugins: [
        definePlugin({ name: 'first', hooks: { helo: () => void ran.push('native first') } }),
        {
          definition: legacyDefinition(
            v3('old', {
              hook_helo(next, conn, host) {
                ran.push(`legacy ${(conn as { uuid: string }).uuid === compat.uuid} ${host}`)
                next(C.DENY, 'go away')
              },
            }),
          ),
          binding: { legacy: true },
        },
        definePlugin({ name: 'never', hooks: { helo: () => void ran.push('never') } }),
      ],
    })
    const session = kit.session()
    const compat = createConnection()
    bindCompat(session, compat as never)
    const out = await kit.kernel.decide('helo', session, 'client.test')
    assert.deepEqual(ran, ['native first', 'legacy true client.test'])
    assert.equal(out.decision?.action, 'reject')
    assert.equal((out.decision as { code: number }).code, 550)
    assert.equal(out.decidedBy?.plugin, 'old')
  })

  it('a v3 crash goes through the kernel on_error; async next() and CONT keep the chain going', async () => {
    const kit = createTestKernel<Hooks>({
      hooks,
      plugins: [
        legacyDefinition(
          v3('cont', {
            hook_connect(next) {
              setTimeout(() => next(), 1)
            },
          }),
        ),
        legacyDefinition(
          v3('boom', {
            hook_connect() {
              throw new Error('v3 throw')
            },
            async hook_data() {
              throw new Error('v3 reject')
            },
          }),
        ),
      ],
    })
    const session = kit.session()
    bindCompat(session, createConnection() as never)
    const out = await kit.kernel.decide('connect', session)
    assert.deepEqual(
      [out.decision?.action, (out.decision as { code: number }).code, out.decidedBy?.reason],
      ['tempfail', 421, 'error'],
    )
    const data = await kit.kernel.decide('data', session)
    assert.equal((data.decision as { code: number }).code, 451)
    const loose = createTestKernel<Hooks>({
      hooks,
      plugins: [
        legacyDefinition(
          v3('boom', {
            hook_helo: () => {
              throw new Error('x')
            },
          }),
          () => 'continue',
        ),
      ],
    })
    const s2 = loose.session()
    bindCompat(s2, createConnection() as never)
    assert.equal((await loose.kernel.decide('helo', s2, 'h')).decision, undefined)
    const unbound = loose.session()
    assert.equal((await loose.kernel.decide('helo', unbound, 'h')).decidedBy?.reason, 'error')
    const gone = createConnection()
    gone.state = constants.connection.state.DISCONNECTING
    bindCompat(unbound, gone as never)
    assert.equal((await loose.kernel.decide('helo', unbound, 'h')).decision, undefined)
  })

  it('maps every v3 verdict', () => {
    const r = (retval: number, msg?: unknown) => ({ hook: 'x', retval, msg, plugin: null, method: null })
    assert.deepEqual(legacyDecision('mail', r(C.OK as number)), { action: 'accept' })
    assert.deepEqual(legacyDecision('mail', r(C.OK as number, 'fine')), { action: 'accept', text: 'fine' })
    assert.equal((legacyDecision('connect', r(C.DENY as number)) as { code: number }).code, 554)
    assert.equal(String((legacyDecision('rcpt', r(C.DENYSOFT as number, ['a', 'b'])) as { text: unknown }).text), 'a,b')
    assert.equal(
      (legacyDecision('rcpt', r(C.DENYSOFT as number, { reply: 'dsn text' })) as { text: unknown }).text,
      'dsn text',
    )
    assert.equal((legacyDecision('rcpt', r(C.DENYSOFT as number, {})) as { text: unknown }).text, 'temporarily denied')
    assert.equal((legacyDecision('mail', r(C.DENYDISCONNECT as number)) as { disconnect: boolean }).disconnect, true)
    assert.equal((legacyDecision('mail', r(C.DENYSOFTDISCONNECT as number)) as { code: number }).code, 421)
    assert.deepEqual(legacyDecision('mail', r(C.DISCONNECT as number)), { action: 'disconnect' })
    assert.equal(legacyDecision('mail', r(C.CONT as number)), undefined)
  })
})
