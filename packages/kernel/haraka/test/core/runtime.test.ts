import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { inspect } from 'node:util'
import HarakaNotes from '@haraka/notes'

import {
  bindResults,
  createExtensionPoint,
  createLogger,
  createNotes,
  createScopedLogger,
  createServiceRef,
  defineNote,
  idSlot,
  isLogLevel,
  jsonSink,
  type LogRecord,
  logfmtSink,
  logScope,
  ServiceRegistry,
  textSink,
  textTraceIds,
} from '#core'
import { createResultStore } from '@haraka/testing'

const capture = () => {
  const lines: string[] = []
  return { lines, write: (l: string) => void lines.push(l) }
}

describe('logger', () => {
  it('text lines carry the most specific id, origin and fields; every line of a stack repeats it', () => {
    const c = capture()
    const log = createLogger({ sinks: [textSink(c.write)], level: 'debug' }, { scope: 'boot' })
    log.info('booting')
    const conn = log.child({ conn_id: 'C1' as never, origin: 'smtp' })
    conn.child({ txn_id: 'C1.1' as never }).warn('two\nlines', { a: 1, b: 'x y' })
    const err = new Error('bad')
    conn.error('failed', err)
    const noStack = new Error('flat')
    noStack.stack = undefined
    conn.crit('flat', noStack)
    assert.equal(c.lines[0], '[INFO] [boot] [core] booting')
    assert.equal(c.lines[1], '[WARN] [C1.1] [smtp] two a=1 b="x y"')
    assert.equal(c.lines[2], '[WARN] [C1.1] [smtp] lines')
    assert.equal(c.lines[3], '[ERROR] [C1] [smtp] failed')
    assert.ok(c.lines.slice(4, -1).every((l) => l.startsWith('[ERROR] [C1] [smtp]     at ')))
    assert.equal(c.lines.at(-1), '[CRIT] [C1] [smtp] flat Error: flat')
  })

  it('a text line carries trace_id only while the tracing service has it on', () => {
    const c = capture()
    const log = createLogger({ sinks: [textSink(c.write)] }, { conn_id: 'C2' as never, trace_id: 'ab12' as never })
    log.info('plain', { a: 1 })
    textTraceIds.enabled = true
    try {
      log.info('traced')
      log.info('traced with fields', { a: 1 })
      log.child({ trace_id: undefined }).info('no trace id')
    } finally {
      textTraceIds.enabled = false
    }
    assert.deepEqual(c.lines, [
      '[INFO] [C2] [core] plain a=1',
      '[INFO] [C2] [core] traced trace_id=ab12',
      '[INFO] [C2] [core] traced with fields trace_id=ab12 a=1',
      '[INFO] [C2] [core] no trace id',
    ])
  })

  it('a CR, LF or CRLF in a message, an error message or a field never starts a line without the id', () => {
    const c = capture()
    const l = capture()
    const log = createLogger({ sinks: [textSink(c.write), logfmtSink(l.write)] }, { conn_id: 'C3' as never })
    log.info('user=a\r[INFO] [boot] [core] forged', { f: 'x\ry' })
    const noStack = new Error('bad\n[CRIT] [boot] [core] forged')
    noStack.stack = undefined
    log.error('failed', noStack)
    for (const line of c.lines) assert.match(line, /^\[(INFO|ERROR)\] \[C3\] \[core\] /, line)
    assert.equal(c.lines.length, 4)
    for (const line of [...c.lines, ...l.lines]) assert.doesNotMatch(line, /[\r\n]/)
  })

  it('a control character in a message, an error message or a field is written as ?, C1 controls too', () => {
    const c = capture()
    const l = capture()
    const log = createLogger({ sinks: [textSink(c.write), logfmtSink(l.write)] }, { conn_id: 'C4' as never })
    // ESC and U+009B (CSI) start terminal escape sequences; TAB stays
    log.info('helo evil\x1b[2J\u009b31m\x00\x7fx\tend', { f: 'a\u009bb' })
    const noStack = new Error('e\x1b[0m')
    noStack.stack = undefined
    log.error('failed', noStack)
    assert.deepEqual(c.lines, [
      '[INFO] [C4] [core] helo evil?[2J?31m??x\tend f=a?b',
      '[ERROR] [C4] [core] failed Error: e?[0m',
    ])
    assert.match(l.lines[0] as string, /msg="helo evil\?\[2J\?31m\?\?x\tend" f=a\?b$/)
  })

  it('levels: threshold, isLevelEnabled, setLevel for a logger and its children', () => {
    const records: LogRecord[] = []
    const log = createLogger({ sinks: [{ format: 'json', write: (r) => records.push(r) }] }, { scope: 'boot' })
    const child = log.child({ origin: 'x' })
    const sibling = log.child({ origin: 'y' })
    log.debug('hidden')
    assert.equal(log.isLevelEnabled('debug'), false)
    log.setLevel('data')
    for (const m of [
      'data',
      'protocol',
      'debug',
      'info',
      'notice',
      'warn',
      'error',
      'crit',
      'alert',
      'emerg',
    ] as const) {
      log[m](m)
    }
    assert.equal(records.length, 10)
    assert.equal(child.isLevelEnabled('data'), true)
    // a per-plugin level: the plugin's logger and its children only
    child.setLevel('warn')
    const grandchild = child.child({ conn_id: 'C1' as never })
    assert.equal(child.isLevelEnabled('info'), false)
    assert.equal(grandchild.isLevelEnabled('info'), false)
    assert.equal(log.isLevelEnabled('data'), true)
    assert.equal(sibling.isLevelEnabled('data'), true)
    log.setLevel('error')
    assert.equal(sibling.isLevelEnabled('warn'), false)
    assert.equal(child.isLevelEnabled('warn'), true)
    assert.equal(isLogLevel('info'), true)
    assert.equal(isLogLevel('loud'), false)
  })

  it('json and logfmt sinks', () => {
    const j = capture()
    const l = capture()
    const log = createLogger({ sinks: [jsonSink(j.write), logfmtSink(l.write)] }, { conn_id: 'C9' as never })
    log.info('hi there', { k: 'v', q: 'say "hi"' })
    log.error('oops', Object.assign(new Error('e'), { code: 'E_X' }))
    const rec = JSON.parse(j.lines[0] as string)
    assert.equal(rec.conn_id, 'C9')
    assert.equal(rec.fields.k, 'v')
    assert.equal(JSON.parse(j.lines[1] as string).err.code, 'E_X')
    assert.match(l.lines[0] as string, /^conn_id=C9 time=\d+ level=info msg="hi there" k=v q="say \\"hi\\""$/)
    assert.match(l.lines[1] as string, /err="Error: e"/)
  })

  it('a scoped logger takes the ids of the phase it runs in, else [boot]', async () => {
    const c = capture()
    const log = createScopedLogger({ sinks: [textSink(c.write)] }, { origin: 'plugin' })
    log.info('outside')
    await logScope.run({ conn_id: 'C2' as never, txn_id: 'C2.1' as never }, async () => {
      await new Promise((r) => setImmediate(r))
      log.info('inside')
    })
    createScopedLogger({ sinks: [textSink(c.write)] }).info('default')
    createScopedLogger({ sinks: [textSink(c.write)], level: 'warn' }, { scope: 'config' }).warn('marked')
    assert.deepEqual(c.lines, [
      '[INFO] [boot] [plugin] outside',
      '[INFO] [C2.1] [plugin] inside',
      '[INFO] [boot] [core] default',
      '[WARN] [config] [core] marked',
    ])
    assert.equal(idSlot({}), '-')
  })
})

describe('notes', () => {
  it('typed keys over one plain object shared with legacy code', () => {
    const legacy = new HarakaNotes({ old: 1 })
    const notes = createNotes('session', legacy)
    const count = defineNote<number>('count', 'session', () => 0)
    const bare = defineNote<string>('bare', 'session')
    assert.equal(notes.get(count), undefined)
    assert.equal(notes.ensure(count), 0)
    notes.set(count, 2)
    assert.equal(legacy.count, 2)
    assert.equal(notes.ensure(count), 2)
    assert.throws(() => notes.ensure(bare), /no init/)
    assert.equal(notes.delete(count), true)
    assert.equal(notes.delete(count), false)
    assert.throws(() => notes.get(defineNote('t', 'transaction')), /transaction-scoped/)
    assert.equal(notes.legacy, legacy)
    assert.equal(createNotes('server').legacy.constructor, HarakaNotes)
  })

  it('property access reads and writes the legacy store', () => {
    const legacy = new HarakaNotes({ old: 1 })
    const notes = createNotes('session', legacy)
    assert.equal(notes.old, 1)
    notes.foo = 'x'
    assert.equal(legacy.foo, 'x')
    assert.equal(notes.foo, 'x')
    legacy.bar = 2
    assert.equal(notes.bar, 2)
    assert.equal(notes.missing, undefined)
    assert.ok('foo' in notes)
    assert.ok(!('missing' in notes))
    assert.deepEqual(Object.keys(notes), ['old', 'foo', 'bar'])
    assert.deepEqual({ ...notes }, { old: 1, foo: 'x', bar: 2 })
    assert.equal(JSON.stringify(notes), '{"old":1,"foo":"x","bar":2}')
    assert.ok(delete notes.foo)
    assert.ok(!('foo' in legacy))
    assert.deepEqual(Object.keys(legacy), ['old', 'bar'])
  })

  it('typed keys and property access share the store', () => {
    const notes = createNotes('transaction')
    const tag = defineNote<string>('tag', 'transaction')
    notes.tag = 'plain'
    assert.equal(notes.get(tag), 'plain')
    notes.set(tag, 'typed')
    assert.equal(notes.tag, 'typed')
    assert.ok(notes.delete(tag))
    assert.equal(notes.tag, undefined)
  })

  it('string paths behave as haraka-notes does', () => {
    const notes = createNotes('session')
    notes.set('a.b.c', 1)
    assert.deepEqual(notes.a, { b: { c: 1 } })
    assert.equal(notes.get('a.b.c'), 1)
    assert.equal(notes.get(['a', 'b']), notes.get('a.b'))
    assert.equal(notes.get('a.x.y'), undefined)
    assert.equal(notes.get(''), undefined)
    notes.set('a.b.c', 2, true)
    assert.equal(notes.get('a.b.c'), 1)
    notes.set('a.b.d', undefined)
    assert.ok(!('d' in (notes.get('a.b') as object)))
    assert.throws(() => notes.set('a.__proto__.x', 1), /not allowed/)
    assert.throws(() => notes.get('constructor.name'), /not allowed/)
  })

  it('method names are reserved as plain keys', () => {
    const notes = createNotes('session')
    for (const name of ['get', 'set', 'ensure', 'delete', 'legacy']) {
      assert.throws(
        () => {
          notes[name] = 1
        },
        new RegExp(`"${name}" is reserved`),
      )
      assert.throws(() => delete notes[name], /reserved/)
      assert.ok(name in notes)
      assert.ok(!Object.keys(notes).includes(name))
    }
    assert.equal(typeof notes.get, 'function')
  })

  it('prints as its store', () => {
    const notes = createNotes('session', new HarakaNotes({ a: 1 }))
    assert.equal(inspect(notes), inspect(notes.legacy))
  })
})

describe('results', () => {
  it('bindResults binds the calling plugin', () => {
    const store = createResultStore(createLogger({ sinks: [] }, { scope: 'boot' }))
    store.add('p', { score: 6 })
    const bound = bindResults(store, 'b')
    bound.add({ pass: 'ok' })
    bound.incr({ n: 1 })
    bound.push({ l: 1 })
    assert.equal(bound.has('pass', 'ok'), true)
    assert.equal(bound.get()?.n, 1)
    assert.deepEqual(bound.get()?.l, [1])
    assert.equal(bound.of('p')?.score, 6)
  })
})

describe('services', () => {
  it('provides, finds and refuses duplicates or missing refs', () => {
    const reg = new ServiceRegistry()
    const ref = createServiceRef<number>('n')
    assert.equal(reg.find(ref), undefined)
    assert.throws(() => reg.get(ref), { code: 'SERVICE_MISSING' })
    reg.provide(ref, 1)
    assert.equal(reg.get(ref), 1)
    assert.throws(() => reg.provide(ref, 2), { code: 'SERVICE_DUPLICATE' })
  })

  it('extension points are reachable only from plugins that extend the owner', () => {
    const reg = new ServiceRegistry()
    const point = createExtensionPoint<{ add(x: string): void }>('auth.mechs')
    assert.throws(() => reg.extensionPoint('m', ['auth'], point), { code: 'EXTENSION_POINT_MISSING' })
    const api = { add() {} }
    reg.publish('auth', point, api)
    assert.throws(() => reg.publish('other', point, api), { code: 'EXTENSION_POINT_DUPLICATE' })
    assert.equal(reg.extensionPoint('m', ['auth'], point), api)
    assert.throws(() => reg.extensionPoint('m', [], point), { code: 'EXTENSION_POINT_DENIED' })
  })
})
