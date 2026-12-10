// biome-ignore-all lint/suspicious/noExplicitAny: v3 plugin records are untyped
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, it } from 'node:test'
import { createServer, type Server } from 'haraka'
import { memoryQueue, recordSink } from './support.ts'

/**
 * haraka/Haraka#3710's test/rcpt_expand.js, through unmodified v3 plugins: `next(OK, [Address, ...])` from a rcpt hook
 * accepts the recipient as those targets, each checked by the rcpt hooks.
 */
const PLUGINS: Record<string, string> = {
  'relay_ip.js': `
exports.hook_connect = function (next, connection) {
  if (connection.remote.ip === '192.0.2.77') connection.relaying = true
  next()
}
`,
  'test_aliases.js': `
class OtherAddress {
  constructor(fields) { Object.assign(this, fields) }
}
exports.hook_rcpt = function (next, connection, [r]) {
  if (r.host === 'text.test') return next(OK, ['first line', 'second line'])
  const targets = globalThis.expand.aliases[r.address]
  if (!targets) return next()
  next(OK, targets.map((t) => {
    if (typeof t !== 'string') return t
    if (t.startsWith('other:')) return new OtherAddress(new r.constructor('<' + t.slice(6) + '>').toJSON())
    return new r.constructor('<' + t + '>')
  }))
}
`,
  'test_mailbox.js': `
exports.hook_rcpt = function (next, connection, [r]) {
  if (r.host !== 'example.com') return next()
  const answer = globalThis.expand.mailboxes[r.address]
  if (!answer) return next(OK)
  next(answer[0] === 'DENY' ? DENY : DENYSOFT, answer[1])
}
exports.hook_rcpt_ok = function (next, connection, r) {
  globalThis.expand.rcptOk.push(r.address)
  next(globalThis.expand.rcptOkDeny ? DENY : undefined)
}
exports.hook_data = function (next, connection) {
  globalThis.expand.rcptTo = connection.transaction.rcpt_to.map((r) => r.address)
  next()
}
`,
}

interface Expand {
  aliases: Record<string, unknown[]>
  mailboxes: Record<string, [string, string?]>
  rcptOk: string[]
  rcptOkDeny?: boolean
  rcptTo?: string[]
}
const expand = () => (globalThis as unknown as { expand: Expand }).expand

// one temp dir for the file: v3 plugins resolve from the first install root a process uses
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-expand-'))
after(() => {
  delete process.env.HARAKA
  delete (globalThis as { expand?: unknown }).expand
  fs.rmSync(root, { recursive: true, force: true })
})

/** An install in `dir` under the temp dir, with the plugins also where v3 plugins resolve from (the first install). */
async function serve(dir: string, connectionIni = ''): Promise<Server> {
  const install = path.join(root, dir)
  const cfg = path.join(install, 'config')
  fs.mkdirSync(cfg, { recursive: true })
  for (const plugins of [path.join(install, 'plugins'), path.join(root, 'one', 'plugins')]) {
    fs.mkdirSync(plugins, { recursive: true })
    for (const [f, text] of Object.entries(PLUGINS)) fs.writeFileSync(path.join(plugins, f), text)
  }
  fs.writeFileSync(path.join(cfg, 'plugins'), 'relay_ip\ntest_aliases\ntest_mailbox\n')
  fs.writeFileSync(path.join(cfg, 'me'), 'mx.test\n')
  fs.writeFileSync(path.join(cfg, 'http.ini'), '[main]\nenabled=false\n')
  fs.writeFileSync(path.join(cfg, 'services'), 'smtp\n')
  fs.writeFileSync(path.join(cfg, 'connection.ini'), connectionIni)
  fs.writeFileSync(
    path.join(cfg, 'smtp.ini'),
    '[main]\nnodes=0\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
  )
  process.env.HARAKA = install
  const server = await createServer({
    config: { dir: cfg, watch: false },
    queue: memoryQueue(),
    log: { sinks: [recordSink()] },
  })
  await server.listen()
  return server
}

/** The reply to each RCPT; DATA is sent when any was accepted, so `rcptTo` is what the transaction kept. */
async function send(server: Server, rcpts: readonly string[], ip = '192.0.2.9'): Promise<string[]> {
  const c = server.inject('mx', { ip, port: 1 })
  await c.read()
  const out: string[] = []
  for (const l of ['EHLO x', 'MAIL FROM:<from@example.org>', ...rcpts.map((r) => `RCPT TO:<${r}>`)]) {
    c.write(`${l}\r\n`)
    out.push((await c.read()).toString().trimEnd())
  }
  if (out.slice(2).some((l) => l.startsWith('250'))) {
    c.write('DATA\r\n')
    await c.read()
  }
  await c.end()
  return out.slice(2)
}

describe('rcpt answered OK with targets (haraka/Haraka#3710)', () => {
  let server: Server
  const rcptTo = () => expand().rcptTo
  const rcpt = async (...to: string[]) => (await send(server, to)).at(-1) as string

  before(async () => {
    server = await serve('one')
  })
  after(() => server.close())
  beforeEach(() => {
    ;(globalThis as unknown as { expand: Expand }).expand = {
      aliases: {},
      mailboxes: { 'gone@example.com': ['DENY', 'no such user'], 'full@example.com': ['DENYSOFT'] },
      rcptOk: [],
    }
  })

  it('accepts the recipient as its targets when every target is accepted', async () => {
    expand().aliases['list@example.com'] = ['a@example.com', 'b@example.com']
    assert.match(await rcpt('list@example.com'), /^250 .*<list@example\.com>/)
    assert.deepEqual(rcptTo(), ['a@example.com', 'b@example.com'])
    assert.deepEqual(expand().rcptOk, ['list@example.com'])
  })

  it('refuses the recipient and drops every target when one is refused, without naming it', async () => {
    expand().aliases['list@example.com'] = ['a@example.com', 'gone@example.com', 'c@example.com']
    const out = await send(server, ['first@example.com', 'list@example.com'])
    assert.match(out[1] as string, /^550 .*recipient <list@example\.com> denied$/)
    assert.doesNotMatch(out[1] as string, /gone@|no such user/)
    assert.deepEqual(rcptTo(), ['first@example.com'])
  })

  it('defers the recipient when a target is deferred', async () => {
    expand().aliases['list@example.com'] = ['a@example.com', 'full@example.com']
    assert.match(await rcpt('list@example.com'), /^450 /)
  })

  it('refuses a target that no plugin accepts', async () => {
    expand().aliases['list@example.com'] = ['a@example.com', 'nobody@example.org']
    assert.match(await rcpt('list@example.com'), /^550 .*I cannot deliver mail for <list@example\.com>/)
  })

  it('accepts targets no plugin accepts for a relaying client', async () => {
    expand().aliases['list@example.com'] = ['a@example.net', 'b@example.org']
    assert.match((await send(server, ['list@example.com'], '192.0.2.77'))[0] as string, /^250 /)
    assert.deepEqual(rcptTo(), ['a@example.net', 'b@example.org'])
  })

  it('expands a target that is itself expanded, in place', async () => {
    expand().aliases['team@example.com'] = ['lead@example.com', 'dev@example.com']
    expand().aliases['lead@example.com'] = ['boss@example.com']
    assert.match(await rcpt('team@example.com'), /^250 /)
    assert.deepEqual(rcptTo(), ['boss@example.com', 'dev@example.com'])
  })

  it('keeps the mailbox of an alias that includes itself, checked by the other plugins', async () => {
    expand().aliases['a@example.com'] = ['a@example.com', 'b@example.net']
    assert.match((await send(server, ['a@example.com'], '192.0.2.77'))[0] as string, /^250 /)
    assert.deepEqual(rcptTo(), ['a@example.com', 'b@example.net'])
    expand().aliases['gone@example.com'] = ['gone@example.com']
    assert.match(await rcpt('gone@example.com'), /^550 /)
  })

  it('skips an address seen before, so a loop ends', async () => {
    expand().aliases['a@example.com'] = ['b@example.com', 'c@example.com']
    expand().aliases['b@example.com'] = ['a@example.com', 'c@example.com']
    assert.match(await rcpt('a@example.com'), /^250 /)
    assert.deepEqual(rcptTo(), ['c@example.com'])
  })

  it('refuses a recipient that expands to an empty list, or whose expansion leaves nothing', async () => {
    expand().aliases['empty@example.com'] = []
    assert.match(await rcpt('empty@example.com'), /^550 .*I cannot deliver mail for <empty@example\.com>/)
    expand().aliases['a@example.com'] = ['b@example.com']
    expand().aliases['b@example.com'] = ['a@example.com']
    assert.match(await rcpt('a@example.com'), /^550 /)
  })

  it('accepts a recipient the message already has without adding it again, in any domain case', async () => {
    expand().aliases['list@example.com'] = ['a@example.com', 'b@example.com']
    expand().aliases['nest@example.com'] = ['list@example.com', 'c@example.com']
    expand().aliases['dup@example.com'] = ['a@EXAMPLE.com']
    const out = await send(server, ['list@example.com', 'nest@example.com', 'dup@example.com', 'a@EXAMPLE.com'])
    assert.deepEqual(
      out.map((l) => l.slice(0, 3)),
      ['250', '250', '250', '250'],
    )
    assert.deepEqual(rcptTo(), ['a@example.com', 'b@example.com', 'c@example.com'])
  })

  it('defers a recipient that expands to more than max.rcpt_targets, nested aliases counted', async () => {
    expand().aliases['big@example.com'] = ['a', 'b', 'c', 'd', 'e', 'f'].map((u) => `${u}@example.com`)
    assert.match(await rcpt('big@example.com'), /^451 .*Local error with <big@example\.com>, try later/)
    expand().aliases['nested@example.com'] = ['x@example.com', 'y@example.com', 'z@example.com']
    expand().aliases['x@example.com'] = ['a@example.com', 'b@example.com', 'c@example.com']
    assert.match(await rcpt('nested@example.com'), /^451 /)
  })

  it('defers a recipient whose targets include one that is not an address', async () => {
    expand().aliases['list@example.com'] = ['a@example.com', null]
    assert.match(await rcpt('list@example.com'), /^451 /)
  })

  it('takes an Address from another copy of the class', async () => {
    expand().aliases['list@example.com'] = ['other:a@example.com']
    assert.match(await rcpt('list@example.com'), /^250 /)
    assert.deepEqual(rcptTo(), ['a@example.com'])
  })

  it('keeps an array of strings as reply text, not targets', async () => {
    assert.match(await rcpt('x@text.test'), /^250 /)
    assert.deepEqual(rcptTo(), ['x@text.test'])
  })

  it('runs rcpt_ok for the recipient the client sent, and unwinds the targets if it refuses', async () => {
    expand().aliases['list@example.com'] = ['a@example.com', 'b@example.com']
    expand().rcptOkDeny = true
    const out = await send(server, ['list@example.com', 'z@example.org'], '192.0.2.77')
    assert.match(out[0] as string, /^550 /)
    assert.deepEqual(expand().rcptOk, ['list@example.com', 'z@example.org'])
  })
})

describe('max.rcpt_targets=0', () => {
  it('turns expansion off', async () => {
    const server = await serve('off', '[max]\nrcpt_targets=0\n')
    try {
      ;(globalThis as unknown as { expand: Expand }).expand = {
        aliases: { 'list@example.com': ['a@example.com'] },
        mailboxes: {},
        rcptOk: [],
      }
      assert.match((await send(server, ['list@example.com']))[0] as string, /^451 /)
    } finally {
      await server.close()
    }
  })
})
