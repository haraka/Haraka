// biome-ignore-all lint/complexity/noBannedTypes: v3 hooks are plain functions of any arity
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { bounded, waitFor } from '@haraka/testing'
import * as constants from '@haraka/constants'

import { HookRunner, type LegacyPluginInstance as LegacyPlugin, type LegacyResult } from '../../src/v3/runner.ts'

const { OK, DENY, DENYSOFT, CONT } = constants as unknown as Record<string, number>

class Connection {
  [k: string]: unknown
  state = 1
  logs: string[] = []
  transaction: unknown = null
  constructor() {
    for (const level of ['logdebug', 'loginfo', 'logerror', 'logcrit']) {
      this[level] = (...args: unknown[]) => {
        this.logs.push(
          `${level} ${args.map((a) => (a instanceof Error ? String(a) : typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')}`,
        )
      }
    }
  }
}

/** The v3 part of a result; `plugin`, `method` and `failure` are v4 additions checked separately. */
function core(r: unknown): unknown {
  if (Array.isArray(r)) return r.map(core)
  if (r === null || typeof r !== 'object') return r
  const { hook, retval, msg } = r as LegacyResult
  return { hook, retval, msg }
}

const plugin = (name: string, hook: Function, timeout = 30): LegacyPlugin => ({ name, timeout, hook })

function setup(hook: string, fns: Function[], opts = {}) {
  const runner = new HookRunner(opts)
  for (const [i, fn] of fns.entries()) runner.register(hook, plugin(`p${i}`, fn), 'hook')
  return { runner, conn: new Connection() }
}

const rejectsAsync = async () => {
  await null
  throw new Error('rejected')
}

describe('register', () => {
  it('orders by priority, clamps to ±100, keeps registration order on ties', () => {
    const runner = new HookRunner()
    const p = (n: string) => plugin(n, () => {})
    runner.register('mail', p('a'), 'hook', 5)
    runner.register('mail', p('b'), 'hook', '-500')
    runner.register('mail', p('c'), 'hook')
    runner.register('mail', p('d'), 'hook', 500)
    runner.register('mail', p('e'), 'hook', 'junk')
    const chain = runner.chains.get('mail') ?? []
    assert.deepEqual(
      chain.map((i) => `${i.plugin.name}:${i.priority}`),
      ['b:-100', 'c:0', 'e:0', 'a:5', 'd:100'],
    )
  })
})

describe('run (sync-aware)', () => {
  it('returns the verdict synchronously when every hook calls next() before returning', () => {
    const { runner, conn } = setup('mail', [(next: Function) => next(), (next: Function) => next(OK, 'yes')])
    assert.deepEqual(core(runner.run('mail', conn as never)), { hook: 'mail', retval: OK, msg: 'yes' })
  })

  it('ignores extra next() arguments: next(null, null, x) is CONT, never a crash', () => {
    const { runner, conn } = setup('data_post', [(next: Function) => next(null, null, ['example.com'])])
    const r = runner.run('data_post', conn as never) as LegacyResult
    assert.deepEqual(core(r), { hook: 'data_post', retval: CONT, msg: null })
    assert.equal(r.failure, undefined)
  })

  it('returns a promise only when a hook goes async', async () => {
    const { runner, conn } = setup('mail', [(next: Function) => setImmediate(() => next(DENY, 'no'))])
    const res = runner.run('mail', conn as never)
    assert.ok(res instanceof Promise)
    assert.deepEqual(core(await res), { hook: 'mail', retval: DENY, msg: 'no' })
  })

  it('returns null for a chain on a disconnected connection', () => {
    const { runner, conn } = setup('mail', [(next: Function) => next(OK)])
    conn.state = 99
    assert.equal(runner.run('mail', conn as never), null)
  })

  it('resolves null when a required hook cancels a pending chain', async () => {
    const { runner, conn } = setup('mail', [() => {}])
    const pending = runner.run('mail', conn as never)
    runner.run('disconnect', conn as never)
    assert.equal(await pending, null)
  })

  it('resolves null when the deny detour is dropped by a disconnect', async () => {
    const { runner, conn } = setup('mail', [(next: Function) => next(DENY)])
    runner.register(
      'deny',
      plugin('d', (next: Function) => {
        conn.state = 99
        setImmediate(() => next(OK))
      }),
      'hook',
    )
    assert.equal(await runner.run('mail', conn as never), null)
  })

  it('drops a late double next() after disconnect without a second verdict', async () => {
    const results: (LegacyResult | null)[] = []
    const { runner, conn } = setup('mail', [
      (next: Function) => {
        next(OK)
        conn.state = 99
        next(DENY)
      },
    ])
    runner.runHooks('mail', conn as never, undefined, (r) => results.push(r))
    assert.deepEqual(core(results), [{ hook: 'mail', retval: OK, msg: undefined }])
  })
})

describe('error policy', () => {
  const throws = () => {
    throw new Error('sync')
  }

  it('on_error=continue: sync throw and rejection both CONT (v3), logged at crit', async () => {
    const { runner, conn } = setup('mail', [throws, rejectsAsync, (next: Function) => next(OK)], {
      onError: () => 'continue',
    })
    assert.deepEqual(core(await runner.run('mail', conn as never)), { hook: 'mail', retval: OK, msg: undefined })
    assert.deepEqual(
      conn.logs.filter((l) => l.startsWith('logcrit')),
      ['logcrit Plugin p0 failed: Error: sync', 'logcrit Plugin p1 failed: Error: rejected'],
    )
  })

  it('on_error is per plugin: one plugin continues, the next tempfails', async () => {
    const { runner, conn } = setup('mail', [throws, rejectsAsync], {
      onError: (p: string) => (p === 'p0' ? 'continue' : 'tempfail'),
    })
    const r = (await runner.run('mail', conn as never)) as LegacyResult
    assert.deepEqual([r.retval, r.plugin, r.method, r.failure], [DENYSOFT, 'p1', 'hook', 'reject'])
  })

  it('tempfail (default): sync throw and rejection both DENYSOFT, with the failure named', async () => {
    const a = setup('mail', [throws, (next: Function) => next(OK)])
    const r = a.runner.run('mail', a.conn as never) as LegacyResult
    assert.deepEqual([r.retval, r.plugin, r.failure], [DENYSOFT, 'p0', 'throw'])
    assert.equal(a.runner.chain('mail').length, 2)
    assert.equal(a.runner.chain('none').length, 0)
    const b = setup('mail', [rejectsAsync], {})
    assert.equal(((await b.runner.run('mail', b.conn as never)) as LegacyResult).retval, DENYSOFT)
  })

  it('a rejection after next() is logged and does not change the verdict', async () => {
    const { runner, conn } = setup(
      'mail',
      [
        async (next: Function) => {
          next(OK)
          throw new Error('after next')
        },
      ],
      {},
    )
    assert.deepEqual(core(runner.run('mail', conn as never)), { hook: 'mail', retval: OK, msg: undefined })
    await waitFor(() => conn.logs.includes('logcrit Plugin p0 failed: Error: after next'), 'the logcrit line')
    assert.ok(!conn.logs.some((l) => l.includes('multiple times')))
  })

  it('a rejection after the timeout is logged only', async () => {
    const runner = new HookRunner({})
    runner.register(
      'mail',
      plugin(
        'slow',
        async () => {
          await sleep(40)
          throw new Error('too late')
        },
        0.01,
      ),
      'hook',
    )
    const conn = new Connection()
    assert.deepEqual(core(await runner.run('mail', conn as never)), {
      hook: 'mail',
      retval: DENYSOFT,
      msg: 'plugin timeout',
    })
    await waitFor(() => conn.logs.includes('logcrit Plugin slow failed: Error: too late'), 'the logcrit line')
  })

  it('a resolved promise without next() still waits for next()', async () => {
    const { runner, conn } = setup('mail', [
      async (next: Function) => {
        setTimeout(() => next(OK, 'from timer'), 5)
      },
    ])
    assert.deepEqual(core(await runner.run('mail', conn as never)), { hook: 'mail', retval: OK, msg: 'from timer' })
  })
})

describe('one timer per chain', () => {
  it("each async hook still gets its own plugin's timeout", async () => {
    const runner = new HookRunner()
    runner.register(
      'mail',
      plugin('slowish', (next: () => void) => setTimeout(next, 30), 5),
      'hook',
    )
    runner.register(
      'mail',
      plugin('quick', (next: () => void) => setTimeout(next, 30), 5),
      'hook',
    )
    runner.register(
      'mail',
      plugin('stuck', () => {}, 0.02),
      'hook',
    )
    const conn = new Connection()
    const start = performance.now()
    assert.deepEqual(core(await runner.run('mail', conn as never)), {
      hook: 'mail',
      retval: DENYSOFT,
      msg: 'plugin timeout',
    })
    const took = performance.now() - start
    // 30 + 30 + stuck's own 20 ms; the earlier plugins' 5 s timeout would take far longer.
    assert.ok(took >= 75 && took < 2500, `${took}`)
    assert.deepEqual(
      conn.logs.filter((l) => l.startsWith('logcrit')),
      ['logcrit Plugin stuck timed out on hook mail - make sure it calls the callback'],
    )
  })
})

describe('log hook', () => {
  it('has no timer, no crit log on throw, and tolerates a second next()', async () => {
    const runner = new HookRunner()
    runner.register(
      'log',
      plugin(
        't',
        () => {
          throw new Error('x')
        },
        0.001,
      ),
      'hook',
    )
    runner.register('log', plugin('r', rejectsAsync, 0.001), 'hook')
    runner.register(
      'log',
      plugin('twice', (next: Function) => {
        next()
        next()
      }),
      'hook',
    )
    runner.register(
      'log',
      plugin('never', () => {}, 0.001),
      'hook',
    )
    const conn = new Connection()
    const res = runner.run('log', conn as never, { level: 'INFO' })
    assert.ok(res instanceof Promise)
    await bounded(res, 'the log chain')
    assert.deepEqual(conn.logs, [])
  })
})

describe('run item logging', () => {
  it('logs non-CONT verdicts at info when info is enabled, CONT not at all', () => {
    const { runner, conn } = setup('rcpt', [(next: Function) => next(), (next: Function) => next(DENY, 7)], {
      wouldLog: (l: number) => l <= 6,
    })
    runner.run('rcpt', conn as never, [{ address: 'a@b' }])
    assert.deepEqual(core(conn.logs.filter((l) => !l.startsWith('logdebug'))), [
      'logerror what is 7 (typeof number)?',
      'loginfo {"hook":"rcpt","plugin":"p1","function":"hook","params":{"address":"a@b"},"retval":"DENY"}',
    ])
  })
})

describe('HOOK_NEXT', () => {
  it('runs the named hook with no params and answers for it', () => {
    const { runner, conn } = setup('unrecognized_command', [(next: Function) => next(constants.next_hook, 'xclient')])
    runner.register(
      'xclient',
      plugin('x', (next: Function, _c: unknown, params: unknown) => next(OK, params)),
      'hook',
    )
    assert.deepEqual(core(runner.run('unrecognized_command', conn as never, ['XCLIENT'])), {
      hook: 'xclient',
      retval: OK,
      msg: undefined,
    })
  })

  it('does not log unrecognized_command params during an AUTH exchange (#3657)', () => {
    const { runner, conn } = setup(
      'unrecognized_command',
      [
        (next: Function, c: { notes: { authenticating?: boolean } }) => {
          c.notes.authenticating = false
          next(OK)
        },
      ],
      { wouldLog: () => true },
    )
    conn.notes = { authenticating: true }
    runner.run('unrecognized_command', conn as never, ['c2VjcmV0LXBhc3N3b3Jk', ''])
    assert.ok(!conn.logs.join('\n').includes('c2VjcmV0LXBhc3N3b3Jk'), conn.logs.join('\n'))
    // Normal unrecognized_command still logs params
    runner.run('unrecognized_command', conn as never, ['XYZZY', 'arg'])
    assert.ok(conn.logs.join('\n').includes('XYZZY'), conn.logs.join('\n'))
  })
})

describe('deny detour', () => {
  it('deny hook params carry the verdict, plugin, method, params and hook', () => {
    const seen: unknown[] = []
    const { runner, conn } = setup('mail', [(next: Function) => next(DENYSOFT, 'greylisted')])
    runner.register(
      'deny',
      plugin('d', (next: Function, _c: unknown, params: unknown) => {
        seen.push(params)
        next()
      }),
      'hook',
    )
    assert.deepEqual(core(runner.run('mail', conn as never, ['from'])), {
      hook: 'mail',
      retval: DENYSOFT,
      msg: 'greylisted',
    })
    assert.deepEqual(seen, [[DENYSOFT, 'greylisted', 'p0', 'hook', ['from'], 'mail']])
    assert.equal(typeof conn.deny_respond, 'function')
  })

  it('an OK from a deny hook with nothing left answers CONT with the deny msg', () => {
    const { runner, conn } = setup('mail', [(next: Function) => next(DENY, 'x')])
    runner.register(
      'deny',
      plugin('d', (next: Function) => next(OK, 'whitelisted')),
      'hook',
    )
    assert.deepEqual(core(runner.run('mail', conn as never)), { hook: 'mail', retval: CONT, msg: 'whitelisted' })
    assert.ok(conn.logs.includes('loginfo deny(soft?) overridden by deny hook: deny_msg'))
  })
})
