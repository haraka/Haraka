// biome-ignore-all lint/complexity/noBannedTypes: v3 hooks are plain functions of any arity
// biome-ignore-all lint/suspicious/noThenProperty: thenables are what these scenarios return
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import * as constants from '@haraka/constants'

import { HookRunner, type LegacyPluginInstance as LegacyPlugin } from '../../src/v3/runner.ts'

// The unmodified v3.4.2 reference requires its libraries by their v3 names; v4 ships the 2.x line under @haraka/.
const v4Names: Record<string, string> = { 'haraka-config': '@haraka/config', 'haraka-constants': '@haraka/constants' }
registerHooks({ resolve: (specifier, context, next) => next(v4Names[specifier] ?? specifier, context) })

const require = createRequire(import.meta.url)
const v3 = require('./v3/plugins.js')
const v3logger = require('./v3/logger.js')
v3logger.loglevel = v3logger.levels.DEBUG

const { OK, DENY, DENYSOFT, NEXT_HOOK, CONT } = constants as unknown as Record<string, number>

/**
 * Waits until both runners are done with a scenario. The sleep outlasts every timer a scenario arms (the 60 ms late
 * callback, the 20 ms plugin timeout): Node fires timers in expiry order, so they have all run when it ends. A loaded
 * loop can fire them all in one turn, though, before the setImmediate hops they start; the drain lets those finish.
 */
async function settle() {
  await sleep(80)
  for (let hop = 0; hop < 10; hop++) await new Promise((resolve) => setImmediate(resolve))
}

class DSN {
  reply = '550 5.1.1 no such user'
}

type Hook = (this: LegacyPlugin, next: (r?: number, m?: unknown) => void, conn: Connection, params: unknown) => unknown
const behaviours: Record<string, Hook> = {
  cont: (next) => next(),
  cont_msg: (next) => next(CONT, 'cont msg'),
  ok: (next) => next(OK, 'ok msg'),
  ok_bare: (next) => next(OK),
  deny: (next) => next(DENY, 'nope'),
  denysoft_obj: (next) => next(DENYSOFT, { password: 'secret', auth_pass: 'x', reason: 'busy' }),
  deny_dsn: (next) => next(DENY, new DSN()),
  async_ok: (next) => void setImmediate(() => next(OK, 'later')),
  async_cont: (next) => void setImmediate(() => next()),
  async_fn_cont: async (next) => {
    await null
    next()
  },
  throws: () => {
    throw new Error('boom')
  },
  double: (next) => {
    next()
    next(DENY, 'second')
  },
  double_async: (next) => {
    next()
    setImmediate(() => next(DENY, 'late second'))
  },
  ok_then_throw: (next) => {
    next(OK)
    throw new Error('after next')
  },
  never: () => {},
  never_then_late: (next) => void setTimeout(() => next(OK, 'too late'), 60),
  next_hook: (next) => next(NEXT_HOOK, 'other'),
  disconnects: (next, conn) => {
    conn.state = 99
    setImmediate(() => next(OK, 'after disconnect'))
  },
  skip_me: (next, conn) => {
    conn.transaction = { notes: { skip_plugins: ['skipped'] } }
    next()
  },
}

class Connection {
  [k: string]: unknown
  state = 1
  transaction: { notes: { skip_plugins: string[] } } | null = null
  events: unknown[] = []
  constructor() {
    for (const level of ['logdebug', 'loginfo', 'lognotice', 'logwarn', 'logerror', 'logcrit']) {
      this[level] = (...args: unknown[]) => {
        this.events.push([level, ...args.map((a) => (a instanceof Error ? `Error(${a.message})` : a))])
      }
    }
    for (const hook of [
      'mail',
      'rcpt',
      'deny',
      'other',
      'disconnect',
      'connect_init',
      'init_master',
      'data_post',
      'unrecognized_command',
    ]) {
      this[`${hook}_respond`] = (retval: number, msg: unknown) => this.events.push(['respond', hook, retval, msg])
    }
  }
}

type Chains = Record<string, string[]>
interface Scenario {
  name: string
  chains: Chains
  start: string
  params?: unknown
  timeout?: number
  then?: (run: (hook: string) => void) => void
}

const scenarios: Scenario[] = [
  { name: 'all CONT', chains: { mail: ['cont', 'cont_msg', 'cont'] }, start: 'mail', params: ['addr'] },
  { name: 'empty chain', chains: {}, start: 'mail' },
  { name: 'OK stops the chain', chains: { mail: ['cont', 'ok', 'deny'] }, start: 'mail', params: 'str param' },
  { name: 'DENY with no deny hooks', chains: { mail: ['cont', 'deny', 'ok'] }, start: 'mail' },
  { name: 'deny hook OK resumes the chain', chains: { mail: ['deny', 'async_ok'], deny: ['ok'] }, start: 'mail' },
  { name: 'deny hook bare OK', chains: { mail: ['deny', 'cont'], deny: ['ok_bare'] }, start: 'mail' },
  { name: 'deny hook OK at chain end', chains: { mail: ['cont', 'deny'], deny: ['cont', 'ok'] }, start: 'mail' },
  { name: 'deny hook CONT keeps the deny', chains: { mail: ['denysoft_obj', 'ok'], deny: ['cont'] }, start: 'mail' },
  {
    name: 'deny hook DENY keeps the original deny',
    chains: { mail: ['deny_dsn'], deny: ['async_cont'] },
    start: 'mail',
  },
  {
    name: 'init_ hooks skip the deny detour',
    chains: { init_master: ['deny', 'ok'], deny: ['ok'] },
    start: 'init_master',
  },
  { name: 'async hooks', chains: { mail: ['async_cont', 'async_fn_cont', 'async_ok'] }, start: 'mail' },
  { name: 'sync throw is CONT', chains: { mail: ['throws', 'ok'] }, start: 'mail' },
  { name: 'second next() is logged and ignored', chains: { mail: ['double', 'ok'] }, start: 'mail' },
  { name: 'late second next()', chains: { mail: ['double_async', 'async_ok'] }, start: 'mail' },
  { name: 'throw after next()', chains: { mail: ['ok_then_throw'] }, start: 'mail' },
  { name: 'timeout is DENYSOFT plugin timeout', chains: { mail: ['never'] }, start: 'mail', timeout: 0.02 },
  {
    name: 'late next() after timeout is silent',
    chains: { mail: ['never_then_late', 'ok'] },
    start: 'mail',
    timeout: 0.02,
  },
  { name: 'timeout 0 disables the timer', chains: { mail: ['async_ok'] }, start: 'mail', timeout: 0 },
  {
    name: 'HOOK_NEXT on unrecognized_command',
    chains: { unrecognized_command: ['next_hook'], other: ['cont', 'ok'] },
    start: 'unrecognized_command',
  },
  { name: 'HOOK_NEXT elsewhere is a plain verdict', chains: { mail: ['next_hook'] }, start: 'mail' },
  { name: 'callback after disconnect is dropped', chains: { mail: ['disconnects', 'ok'] }, start: 'mail' },
  {
    name: 'disconnect hooks still run after disconnect',
    chains: { disconnect: ['disconnects', 'deny', 'cont'], deny: ['cont'] },
    start: 'disconnect',
  },
  { name: 'connect_init ignores verdicts', chains: { connect_init: ['deny', 'ok', 'cont'] }, start: 'connect_init' },
  { name: 'skip_plugins', chains: { mail: ['skip_me', 'skipped', 'ok'] }, start: 'mail' },
  {
    name: 'required hook cancels the running chain',
    chains: { mail: ['async_ok', 'ok'], disconnect: ['cont'] },
    start: 'mail',
    then: (run) => run('disconnect'),
  },
  {
    name: 'a second chain while the last hook runs replaces it',
    chains: { mail: ['async_cont'], rcpt: ['ok'] },
    start: 'mail',
    then: (run) => run('rcpt'),
  },
  {
    name: 'a second chain while one runs is fatal',
    chains: { mail: ['async_cont', 'ok'], rcpt: ['ok'] },
    start: 'mail',
    then: (run) => {
      try {
        run('rcpt')
      } catch (err) {
        ;(err as Error).message.startsWith('We are already') && run('mail_done_marker')
      }
    },
  },
  {
    name: 'a chain on a disconnected connection is aborted',
    chains: { mail: ['ok'] },
    start: 'disconnect',
    then: (run) => run('mail'),
  },
]

function makePlugins(chains: Chains, timeout: number) {
  const plugins: Record<string, LegacyPlugin> = {}
  for (const names of Object.values(chains)) {
    for (const name of names) {
      const fn = behaviours[name] ?? behaviours.ok
      plugins[name] ??= { name, timeout, hook: fn }
    }
  }
  return plugins
}

async function runV3(sc: Scenario) {
  const plugins = makePlugins(sc.chains, sc.timeout ?? 30)
  v3.registered_plugins = plugins
  v3.registered_hooks = {}
  for (const [hook, names] of Object.entries(sc.chains)) {
    v3.registered_hooks[hook] = names.map((n) => ({ plugin: n, method: 'hook' }))
  }
  const conn = new Connection()
  // connection.js unrecognized_command_respond re-enters run_hooks on NEXT_HOOK; the v4 runner does it itself.
  conn.unrecognized_command_respond = (retval: number, msg: unknown) => {
    if (retval === NEXT_HOOK) return v3.run_hooks(msg, conn)
    conn.events.push(['respond', 'unrecognized_command', retval, msg])
  }
  const run = (hook: string) => {
    if (hook === 'mail_done_marker') return conn.events.push(['fatal'])
    v3.run_hooks(hook, conn, hook === sc.start ? sc.params : undefined)
  }
  run(sc.start)
  sc.then?.(run)
  await settle()
  return conn.events
}

async function runV4(sc: Scenario) {
  const plugins = makePlugins(sc.chains, sc.timeout ?? 30)
  // on_error=continue is v3's behaviour for a crash, which is what these scenarios compare against.
  const runner = new HookRunner({ wouldLog: (level) => v3logger.would_log(level), onError: () => 'continue' })
  for (const [hook, names] of Object.entries(sc.chains)) {
    for (const n of names) runner.register(hook, plugins[n] as LegacyPlugin, 'hook')
  }
  const conn = new Connection()
  const run = (hook: string) => {
    if (hook === 'mail_done_marker') return conn.events.push(['fatal'])
    const params = hook === sc.start ? sc.params : undefined
    runner.runHooks(hook, conn as never, params, (r) => {
      if (r) (conn[`${r.hook}_respond`] as Function)(r.retval, r.msg, params)
    })
  }
  run(sc.start)
  sc.then?.(run)
  await settle()
  return conn.events
}

describe('HookRunner matches v3 plugins.run_hooks', () => {
  for (const sc of scenarios) {
    it(sc.name, async () => {
      const expected = await runV3(sc)
      const actual = await runV4(sc)
      assert.deepEqual(actual, expected)
      assert.ok(expected.length > 0)
    })
  }
})
