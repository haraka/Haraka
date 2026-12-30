// biome-ignore-all lint/suspicious/noExplicitAny: v3 plugin notes are untyped
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { registry } from '#v3'
import { waitFor } from '@haraka/testing'
import { definePlugin } from 'haraka'
import { createServer } from '../src/create-server.ts'
import type { Server } from '../src/server.ts'
import { Client, memoryQueue, recordSink } from './support.ts'

/**
 * haraka/Haraka#3858: v3 runs `reset_transaction` when the connection goes away with an open transaction, then
 * `disconnect` (Haraka 3.5.4 connection.js:695-704, `disconnect()`, called by `fail()` on end, close, error and timeout,
 * and by QUIT). It runs only when a transaction exists and not again for one a reset is already running for.
 */
const PLUGINS: Record<string, string> = {
  'span_probe.js': `
const events = () => (server.notes.events ??= [])
// an OpenTelemetry-style span: opened in mail, ended in queue_ok or reset_transaction, whichever comes first
const open = new Set()
const ends = () => (server.notes.ends ??= {})
const endSpan = (hook, connection) => {
  const uuid = connection.transaction?.uuid ?? null
  events().push({ hook, uuid })
  if (uuid !== null && open.delete(uuid)) ends()[uuid] = (ends()[uuid] ?? 0) + 1
}
exports.hook_mail = function (next, connection) {
  open.add(connection.transaction.uuid)
  events().push({ hook: 'mail', uuid: connection.transaction.uuid })
  next()
}
exports.hook_queue = function (next) { next(OK, 'queued by probe') }
exports.hook_queue_ok = function (next, connection) { endSpan('queue_ok', connection); next() }
exports.hook_reset_transaction = function (next, connection) { endSpan('reset_transaction', connection); next() }
exports.hook_disconnect = function (next, connection) {
  events().push({ hook: 'disconnect', uuid: connection.transaction?.uuid ?? null })
  next()
}
exports.spans_open = () => open.size
`,
  'slow_ok.js': `
exports.hook_queue_ok = function (next) {
  if (server.notes.slow !== true) return next()
  setTimeout(() => { server.notes.slowDone = true; next() }, 300)
}
`,
  'hang_reset.js': `
exports.register = function () { this.timeout = 0.3 }
exports.hook_reset_transaction = function (next) {
  if (server.notes.hang !== true) return next()
}
`,
}

interface Event {
  hook: string
  uuid: string | null
}

async function boot(smtpIni: string, native: ReturnType<typeof definePlugin>) {
  const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')
  fs.mkdirSync(work, { recursive: true })
  const root = fs.mkdtempSync(path.join(work, 'resetdisc-'))
  fs.mkdirSync(path.join(root, 'config'))
  fs.mkdirSync(path.join(root, 'plugins'))
  for (const [f, src] of Object.entries(PLUGINS)) fs.writeFileSync(path.join(root, 'plugins', f), src)
  const config = {
    services: 'smtp\n',
    plugins: 'span_probe\nslow_ok\nhang_reset\nnative_probe\n',
    'smtp.ini': `[main]\nhost_list=example.com\n${smtpIni}[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n`,
    'http.ini': '[main]\nenabled=false\n',
  }
  for (const [f, text] of Object.entries(config)) fs.writeFileSync(path.join(root, 'config', f), text)
  process.env.HARAKA = root
  process.env.HARAKA_TEST_ROOT = root
  const server: Server = await createServer({
    config: { dir: path.join(root, 'config') },
    plugins: [native],
    queue: memoryQueue(),
    log: { sinks: [recordSink()] },
  })
  const port = (await server.listen())[0]?.info.port as number
  return { server, port, root }
}

const notes = registry.server.notes as Record<string, any>

const record = (hook: string, uuid: string | undefined) => {
  notes.events ??= []
  notes.events.push({ hook, uuid: uuid ?? null })
}

/** v4-native handlers share the v3 plugins' event list, so the order across both kinds is one sequence. */
const nativeProbe = definePlugin({
  name: 'native_probe',
  hooks: {
    reset_transaction: (ctx) => {
      record('native_reset', ctx.session.transaction?.id)
    },
    disconnect: (ctx) => {
      record('native_disconnect', ctx.session.transaction?.id)
    },
  },
})

const events = () => (notes.events ?? []) as Event[]
const names = () => events().map((e) => e.hook)
const reset = () => {
  for (const k of Object.keys(notes)) delete notes[k]
}

async function teardown(started: { server: Server; root: string }) {
  await started.server.close()
  delete process.env.HARAKA
  delete process.env.HARAKA_TEST_ROOT
  reset()
  fs.rmSync(started.root, { recursive: true, force: true })
}

const open = async (port: number) => {
  const c = await Client.connect(port)
  await c.read()
  await c.send('EHLO c.test')
  return c
}

describe('reset_transaction runs when the connection ends with an open transaction (#3858)', () => {
  let started: Awaited<ReturnType<typeof boot>>
  before(async () => {
    started = await boot('', nativeProbe)
  })
  after(() => teardown(started))

  const opened = async () => {
    reset()
    const c = await open(started.port)
    assert.match(await c.send('MAIL FROM:<a@b.test>'), /^250/)
    assert.match(await c.send('RCPT TO:<x@example.com>'), /^250/)
    return c
  }
  const uuidOf = (hook: string) => events().find((e) => e.hook === hook)?.uuid as string

  it('a client that closes the socket after RCPT TO: once, with its transaction, before disconnect', async () => {
    const c = await opened()
    c.close()
    await waitFor(() => names().includes('disconnect'), 'disconnect hook')
    const uuid = uuidOf('mail')
    assert.deepEqual(
      events().filter((e) => e.hook !== 'native_disconnect' && e.hook !== 'native_reset'),
      [
        { hook: 'mail', uuid },
        { hook: 'reset_transaction', uuid },
        { hook: 'disconnect', uuid: null },
      ],
    )
    assert.deepEqual(notes.ends, { [uuid]: 1 })
  })

  it('a native plugin sees its session transaction in reset_transaction, before disconnect', async () => {
    const c = await opened()
    c.close()
    await waitFor(() => names().includes('native_disconnect'), 'native disconnect hook')
    const uuid = uuidOf('mail')
    assert.deepEqual(
      events().filter((e) => e.hook.startsWith('native_')),
      [
        { hook: 'native_reset', uuid },
        { hook: 'native_disconnect', uuid: null },
      ],
    )
  })

  it('a client that closes in the middle of DATA', async () => {
    const c = await opened()
    assert.match(await c.send('DATA'), /^354/)
    c.write('Subject: cut\r\n\r\npart')
    c.close()
    await waitFor(() => names().includes('disconnect'), 'disconnect hook')
    const uuid = uuidOf('mail')
    assert.deepEqual(
      events().filter((e) => !e.hook.startsWith('native_')),
      [
        { hook: 'mail', uuid },
        { hook: 'reset_transaction', uuid },
        { hook: 'disconnect', uuid: null },
      ],
    )
    assert.deepEqual(notes.ends, { [uuid]: 1 })
  })

  it('a client that closes after a completed message: reset_transaction does not run again', async () => {
    reset()
    const c = await open(started.port)
    await c.send('MAIL FROM:<a@b.test>')
    await c.send('RCPT TO:<x@example.com>')
    await c.send('DATA')
    assert.match(await c.send('Subject: done\r\n\r\nbody\r\n.'), /^250/)
    await waitFor(() => names().filter((n) => n === 'reset_transaction').length === 1, 'the reset after the message')
    c.close()
    await waitFor(() => names().includes('disconnect'), 'disconnect hook')
    const uuid = uuidOf('mail')
    assert.deepEqual(
      events().filter((e) => !e.hook.startsWith('native_')),
      [
        { hook: 'mail', uuid },
        { hook: 'queue_ok', uuid },
        { hook: 'reset_transaction', uuid },
        { hook: 'disconnect', uuid: null },
      ],
    )
    assert.deepEqual(notes.ends, { [uuid]: 1 })
  })

  it('QUIT with an open transaction: reset_transaction, then disconnect', async () => {
    const c = await opened()
    assert.match(await c.send('QUIT'), /^221/)
    await waitFor(() => names().includes('disconnect'), 'disconnect hook')
    const uuid = uuidOf('mail')
    assert.deepEqual(
      events().filter((e) => !e.hook.startsWith('native_')),
      [
        { hook: 'mail', uuid },
        { hook: 'reset_transaction', uuid },
        { hook: 'disconnect', uuid: null },
      ],
    )
    assert.deepEqual(notes.ends, { [uuid]: 1 })
    c.close()
  })

  it('RSET, then closing: the reset ran once, for the RSET', async () => {
    const c = await opened()
    assert.match(await c.send('RSET'), /^250/)
    c.close()
    await waitFor(() => names().includes('disconnect'), 'disconnect hook')
    assert.equal(names().filter((n) => n === 'reset_transaction').length, 1)
  })

  it('a plugin that never calls next() in reset_transaction delays disconnect by its timeout at most', async () => {
    const c = await opened()
    notes.hang = true
    const closedAt = Date.now()
    c.close()
    await waitFor(() => names().includes('disconnect'), 'disconnect hook')
    const took = Date.now() - closedAt
    notes.hang = false
    assert.ok(took >= 250 && took < 5_000, `${took} ms`)
    const uuid = uuidOf('mail')
    assert.deepEqual(
      events().filter((e) => !e.hook.startsWith('native_')),
      [
        { hook: 'mail', uuid },
        { hook: 'reset_transaction', uuid },
        { hook: 'disconnect', uuid: null },
      ],
    )
  })

  it('a client that leaves while queue_ok handlers still run: reset_transaction runs once', async () => {
    reset()
    notes.slow = true
    const c = await open(started.port)
    await c.send('MAIL FROM:<a@b.test>')
    await c.send('RCPT TO:<x@example.com>')
    await c.send('DATA')
    assert.match(await c.send('Subject: s\r\n\r\nb\r\n.'), /^250/)
    c.close()
    await waitFor(() => names().includes('disconnect'), 'disconnect hook')
    await waitFor(() => notes.slowDone === true, 'the slow queue_ok handler')
    await new Promise((resolve) => setImmediate(resolve))
    notes.slow = false
    assert.equal(names().filter((n) => n === 'reset_transaction').length, 1)
  })

  it('the span of every transaction ends once, whichever way the transaction ends', async () => {
    reset()
    const finished = async (c: Client) => {
      await c.send('MAIL FROM:<a@b.test>')
      await c.send('RCPT TO:<x@example.com>')
      await c.send('DATA')
      await c.send('Subject: s\r\n\r\nb\r\n.')
    }
    const rset = await open(started.port)
    await finished(rset)
    await rset.send('MAIL FROM:<a@b.test>')
    await rset.send('RSET')
    await rset.send('MAIL FROM:<a@b.test>')
    await rset.send('EHLO again')
    await rset.send('MAIL FROM:<a@b.test>')
    rset.close()
    const quit = await open(started.port)
    await quit.send('MAIL FROM:<a@b.test>')
    await quit.send('QUIT')
    await waitFor(() => names().filter((n) => n === 'disconnect').length === 2, 'two disconnects')
    const mails = events()
      .filter((e) => e.hook === 'mail')
      .map((e) => e.uuid as string)
    assert.equal(mails.length, 5)
    assert.deepEqual(
      Object.fromEntries(mails.map((u) => [u, 1])),
      notes.ends,
      'every transaction ended its span exactly once',
    )
    const resets = events()
      .filter((e) => e.hook === 'reset_transaction')
      .map((e) => e.uuid)
    assert.deepEqual([...resets].sort(), [...mails].sort(), 'reset_transaction ran once per transaction')
    quit.close()
  })
})

describe('an idle timeout with an open transaction runs reset_transaction (#3858)', () => {
  let started: Awaited<ReturnType<typeof boot>>
  before(async () => {
    started = await boot('idle_timeout=400ms\n', nativeProbe)
  })
  after(() => teardown(started))

  it('reset_transaction, then disconnect', async () => {
    reset()
    const c = await open(started.port)
    await c.send('MAIL FROM:<a@b.test>')
    await c.send('RCPT TO:<x@example.com>')
    await waitFor(() => names().includes('disconnect'), 'disconnect hook after the idle timeout')
    const uuid = events().find((e) => e.hook === 'mail')?.uuid as string
    assert.deepEqual(
      events().filter((e) => !e.hook.startsWith('native_')),
      [
        { hook: 'mail', uuid },
        { hook: 'reset_transaction', uuid },
        { hook: 'disconnect', uuid: null },
      ],
    )
    assert.deepEqual(notes.ends, { [uuid]: 1 })
    c.close()
  })
})
