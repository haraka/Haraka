import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'

import { type DecideSpec, definePluginFor, type SessionContext, sessionContext, type Verdict } from '#core'
import { Plugin, bindCompat, createConnection, legacyDecision, legacyDefinition } from '#v3'
import { createTestKernel } from '@haraka/testing'
import * as constants from '@haraka/constants'
import { legacyReplyTable } from '@haraka/smtp'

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

  it('records the code the wire carries', () => {
    const verdicts = ['DENY', 'DENYSOFT', 'DENYDISCONNECT', 'DENYSOFTDISCONNECT'] as const
    for (const [hook, cells] of Object.entries(legacyReplyTable)) {
      for (const verdict of verdicts) {
        const cell = (cells as Partial<Record<string, { code: number | null }>>)[verdict]
        if (cell?.code == null) continue
        const d = legacyDecision(hook, {
          hook,
          retval: C[verdict] as number,
          msg: undefined,
          plugin: null,
          method: null,
        })
        assert.equal((d as { code: number }).code, cell.code, `${hook} ${verdict}`)
      }
    }
    const code = (hook: string, verdict: string) =>
      (
        legacyDecision(hook, { hook, retval: C[verdict] as number, msg: 'm', plugin: null, method: null }) as {
          code: number
        }
      ).code
    assert.deepEqual(
      [
        code('data_post', 'DENY'),
        code('queue', 'DENYSOFT'),
        code('connect', 'DENYSOFT'),
        code('max_data_exceeded', 'DENY'),
      ],
      [550, 450, 421, 552],
    )
    assert.deepEqual([code('auth', 'DENY'), code('auth', 'DENYSOFT')], [550, 450])
  })
})

describe('legacyDefinition hook order', () => {
  const ran: string[] = []
  const shared = globalThis as { bridgeHookOrder?: string[] }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-bridge-priority-'))
  const PLUGINS: Record<string, string> = {
    'pa.js': `
exports.register = function () {
  this.register_hook('helo', 'm', 50)
  this.register_hook('helo', 'n', -50)
  this.register_hook('helo', 'z')
}
for (const m of ['m', 'n', 'z', 'later']) exports[m] = function (next) { globalThis.bridgeHookOrder.push('pa.' + m); next() }
`,
    'pb.js': `
exports.register = function () { this.register_hook('helo', 'm', -100) }
exports.m = function (next) { globalThis.bridgeHookOrder.push('pb.m'); next() }
`,
  }
  const native = definePlugin({ name: 'native', hooks: { helo: () => void ran.push('native') } })
  const load = (name: string) => {
    const plugin = new Plugin(name)
    plugin.register()
    return plugin
  }
  const helo = async (kit: ReturnType<typeof createTestKernel<Hooks>>) => {
    ran.length = 0
    const session = kit.session()
    bindCompat(session, createConnection() as never)
    await kit.kernel.decide('helo', session, 'client.test')
    return [...ran]
  }

  before(() => {
    fs.mkdirSync(path.join(root, 'plugins'))
    for (const [f, src] of Object.entries(PLUGINS)) fs.writeFileSync(path.join(root, 'plugins', f), src)
    process.env.HARAKA_TEST_ROOT = root
    shared.bridgeHookOrder = ran
  })

  after(() => {
    delete process.env.HARAKA_TEST_ROOT
    delete shared.bridgeHookOrder
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('runs by register_hook priority, then config/plugins order, then registration; native hooks at 0', async () => {
    const kit = createTestKernel<Hooks>({
      hooks,
      plugins: [legacyDefinition(load('pa')), native, legacyDefinition(load('pb'))],
    })
    assert.deepEqual(await helo(kit), ['pb.m', 'pa.n', 'pa.z', 'native', 'pa.m'])
  })

  it('a register_hook after load joins its chain through replan', async () => {
    const pa = load('pa')
    const kit = createTestKernel<Hooks>({
      hooks,
      plugins: [native, legacyDefinition(pa, undefined, () => kit.kernel.replan())],
    })
    assert.deepEqual(await helo(kit), ['pa.n', 'native', 'pa.z', 'pa.m'])
    pa.register_hook('helo', 'later', -100)
    assert.deepEqual(await helo(kit), ['pa.later', 'pa.n', 'native', 'pa.z', 'pa.m'])
  })

  it('without replan a register_hook after load is not run', async () => {
    const pa = load('pa')
    const kit = createTestKernel<Hooks>({ hooks, plugins: [legacyDefinition(pa)] })
    assert.deepEqual(await helo(kit), ['pa.n', 'pa.z', 'pa.m'])
    pa.register_hook('helo', 'later', -100)
    assert.deepEqual(await helo(kit), ['pa.n', 'pa.z', 'pa.m'])
  })
})
