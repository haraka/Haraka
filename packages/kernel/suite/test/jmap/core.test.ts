import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createLogger, textSink } from 'haraka/core'
import { StoreError } from '#store'
import { only as onlyArgs, optBool, optInt, optObject, optStr, optStrList, optUint, str } from '../../src/jmap/args.ts'
import {
  dispatch,
  evaluatePointer,
  type MethodContext,
  type MethodSpec,
  resolveReferences,
} from '../../src/jmap/dispatch.ts'
import { MethodError, SetError } from '../../src/jmap/errors.ts'
import { CAP, DEFAULT_LIMITS } from '../../src/jmap/protocol.ts'
import { applyPatch, patchedProperties, SetResult } from '../../src/jmap/standard.ts'
import { ALICE } from './support.ts'

const throwsType = (f: () => unknown, type: string) =>
  assert.throws(f, (e: unknown) => (e as MethodError | SetError).type === type)

describe('arguments', () => {
  it('reads and checks typed arguments', () => {
    const a = { s: 'x', n: 3, neg: -1, f: 1.5, b: true, l: ['a'], o: { k: 1 }, nul: null }
    assert.equal(str(a, 's'), 'x')
    throwsType(() => str(a, 'n'), 'invalidArguments')
    assert.equal(optStr(a, 'nul'), null)
    assert.equal(optStr(a, 's'), 'x')
    throwsType(() => optStr(a, 'n'), 'invalidArguments')
    assert.equal(optBool(a, 'missing', true), true)
    assert.equal(optBool(a, 'b', false), true)
    throwsType(() => optBool(a, 's', false), 'invalidArguments')
    assert.equal(optUint(a, 'n'), 3)
    assert.equal(optUint(a, 'missing'), null)
    throwsType(() => optUint(a, 'neg'), 'invalidArguments')
    assert.equal(optInt(a, 'neg'), -1)
    assert.equal(optInt(a, 'missing'), null)
    throwsType(() => optInt(a, 'f'), 'invalidArguments')
    assert.deepEqual(optStrList(a, 'l'), ['a'])
    assert.equal(optStrList(a, 'missing'), null)
    throwsType(() => optStrList(a, 's'), 'invalidArguments')
    assert.deepEqual(optObject(a, 'o'), { k: 1 })
    assert.equal(optObject(a, 'missing'), null)
    throwsType(() => optObject(a, 'l'), 'invalidArguments')
    onlyArgs({ s: 1 }, ['s'])
    throwsType(() => onlyArgs({ t: 1 }, ['s']), 'invalidArguments')
  })
})

describe('result references (RFC 8620 §3.7)', () => {
  const doc = {
    list: [
      { ids: ['a', 'b'], id: 'x' },
      { ids: ['c'], id: 'y' },
    ],
    'a/b': { '~': 1 },
  }
  it('evaluates JSON pointers with *', () => {
    assert.deepEqual(evaluatePointer(doc, '/list/*/ids'), ['a', 'b', 'c'])
    assert.deepEqual(evaluatePointer(doc, '/list/*/id'), ['x', 'y'])
    assert.equal(evaluatePointer(doc, '/list/1/id'), 'y')
    assert.equal(evaluatePointer(doc, '/a~1b/~0'), 1)
    assert.equal(evaluatePointer(doc, ''), doc)
    for (const p of ['list', '/list/2', '/list/01', '/nope', '/list/0/ids/x/y'])
      throwsType(() => evaluatePointer(doc, p), 'invalidResultReference')
  })
  it('resolves #arguments and rejects bad references', () => {
    const responses = [['Foo/get', doc, 'c0'] as const]
    assert.deepEqual(
      resolveReferences({ '#ids': { resultOf: 'c0', name: 'Foo/get', path: '/list/0/ids' }, k: 1 }, responses),
      {
        ids: ['a', 'b'],
        k: 1,
      },
    )
    throwsType(() => resolveReferences({ ids: [], '#ids': {} }, responses), 'invalidArguments')
    throwsType(() => resolveReferences({ '#ids': 'x' }, responses), 'invalidResultReference')
    // JSON gives `__proto__` as an own key; copied with `=`, it would replace the arguments' prototype
    throwsType(() => resolveReferences(JSON.parse('{"__proto__": {"ids": ["x"]}}'), responses), 'invalidArguments')
    throwsType(
      () =>
        resolveReferences(
          JSON.parse('{"#__proto__": {"resultOf": "c0", "name": "Foo/get", "path": "/list/0"}}'),
          responses,
        ),
      'invalidArguments',
    )
    throwsType(
      () => resolveReferences({ '#ids': { resultOf: 'c0', name: 'Bar/get', path: '' } }, responses),
      'invalidResultReference',
    )
  })
})

describe('dispatch', () => {
  const log = createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' })
  const methods = new Map<string, MethodSpec>([
    ['T/ok', { capability: CAP.core, handler: async (a) => ({ ...a }) }],
    ['T/mail', { capability: CAP.mail, handler: async () => ({}) }],
    [
      'T/chain',
      {
        capability: CAP.core,
        handler: async (_a, ctx: MethodContext) => {
          ctx.createdIds.set('k', 'server-id')
          await ctx.invoke('T/ok', {
            nested: ctx.resolveId('#k'),
            missing: ctx.resolveId('#zz'),
            plain: ctx.resolveId('p'),
          })
          return { done: true }
        },
      },
    ],
    [
      'T/store',
      {
        capability: CAP.core,
        handler: async () => {
          throw new StoreError('STORE_UNAVAILABLE', 'down', { temporary: true })
        },
      },
    ],
    [
      'T/crash',
      {
        capability: CAP.core,
        handler: async () => {
          throw new Error('boom')
        },
      },
    ],
  ])
  const run = (calls: [string, Record<string, unknown>, string][], signal?: AbortSignal) =>
    dispatch(
      { using: [CAP.core], methodCalls: calls },
      {
        methods,
        capabilities: new Set([CAP.core, CAP.mail]),
        limits: DEFAULT_LIMITS,
        principal: ALICE,
        log,
        signal,
        sessionState: () => 's',
      },
    )

  it('runs calls in order, implicit calls after their parent, errors per call', async () => {
    const r = await run([
      ['T/chain', {}, 'a'],
      ['T/mail', {}, 'b'],
      ['T/store', {}, 'c'],
      ['T/crash', {}, 'd'],
    ])
    assert.deepEqual(r.methodResponses, [
      ['T/chain', { done: true }, 'a'],
      ['T/ok', { nested: 'server-id', missing: '#zz', plain: 'p' }, 'a'],
      ['error', { type: 'unknownMethod', description: 'unknown method T/mail' }, 'b'],
      ['error', { type: 'serverUnavailable', description: 'down' }, 'c'],
      ['error', { type: 'serverFail', description: 'internal error' }, 'd'],
    ])
    assert.equal(r.createdIds, undefined)
    assert.equal(r.sessionState, 's')
  })

  it('logs an aborted call at debug, not as a server failure', async () => {
    const lines: string[] = []
    const ac = new AbortController()
    const quiet = createLogger({ sinks: [textSink((l) => lines.push(l))], level: 'debug' }, { scope: 'boot' })
    const r = await dispatch(
      { using: [CAP.core], methodCalls: [['T/abort', {}, 'a']] },
      {
        methods: new Map([
          [
            'T/abort',
            {
              capability: CAP.core,
              handler: async () => {
                ac.abort(new Error('client went away'))
                throw new Error('aborted')
              },
            },
          ],
        ]),
        capabilities: new Set([CAP.core]),
        limits: DEFAULT_LIMITS,
        principal: ALICE,
        log: quiet,
        signal: ac.signal,
        sessionState: () => 's',
      },
    )
    assert.equal(r.methodResponses[0]?.[0], 'error')
    assert.ok(lines.some((l) => l.startsWith('[DEBUG]') && l.includes('T/abort aborted')))
    assert.ok(!lines.some((l) => l.startsWith('[ERROR]')))
  })

  it('stops when the request is aborted', async () => {
    const ac = new AbortController()
    ac.abort(new Error('gone'))
    await assert.rejects(run([['T/ok', {}, 'a']], ac.signal), /gone/)
  })
})

describe('patches and set results', () => {
  it('applies PatchObjects (RFC 8620 §5.3)', () => {
    const t = { a: { b: 1, c: 2 }, d: 3 }
    assert.deepEqual(applyPatch(t, { 'a/b': null, 'a/x~1y': 4, d: 5 }), { a: { c: 2, 'x/y': 4 }, d: 5 })
    assert.deepEqual(t, { a: { b: 1, c: 2 }, d: 3 })
    throwsType(() => applyPatch(t, { a: {}, 'a/b': 2 }), 'invalidPatch')
    throwsType(() => applyPatch(t, { 'q/r': 1 }), 'invalidPatch')
    assert.deepEqual(patchedProperties({ 'a/b': 1, d: 2, 'x~1y/z': 3 }), ['a', 'd', 'x/y'])
  })

  it('maps store errors to SetErrors and keeps going', async () => {
    const ctx = { log: createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' }) } as MethodContext
    const r = new SetResult()
    const codes = [
      ['STORE_NO_MAILBOX', 'notFound'],
      ['BLOB_NOT_FOUND', 'notFound'],
      ['STORE_OVER_QUOTA', 'overQuota'],
      ['STORE_TOO_BIG', 'tooLarge'],
      ['STORE_EXISTS', 'alreadyExists'],
      ['STORE_NO_PERMISSION', 'forbidden'],
      ['STORE_LIMIT', 'invalidProperties'],
    ] as const
    for (const [code] of codes)
      await r.each('update', code, ctx, async () => {
        throw new StoreError(code, code)
      })
    for (const [code, type] of codes) assert.equal((r.notUpdated[code] as { type: string }).type, type)
    await r.each('destroy', 'x', ctx, async () => {
      throw new SetError('forbidden')
    })
    assert.deepEqual(r.notDestroyed.x, { type: 'forbidden' })
    await assert.rejects(
      r.each('create', 'm', ctx, async () => {
        throw new MethodError('stateMismatch')
      }),
      (e: unknown) => (e as MethodError).type === 'stateMismatch',
    )
    await assert.rejects(
      r.each('create', 'e', ctx, async () => {
        throw new Error('boom')
      }),
      /boom/,
    )
    const json = r.toJSON('acc', '1', '2')
    assert.equal(json.created, null)
    assert.equal(json.destroyed, null)
  })
})
