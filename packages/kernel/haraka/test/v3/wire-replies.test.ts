import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createServer } from 'haraka'
import { legacyReplyTable, type LegacyVerdict, type RespondHook } from '@haraka/smtp'
import type { HookInfo } from 'haraka/core'
import { carried, smtpReplies } from '../../../../../tools/docs-gen/hooks.ts'
import { createHookTable } from '../../src/hook-table.ts'
import { registry } from '../../src/v3/index.ts'
import { Client } from '../support.ts'

/**
 * The replies a v3 plugin's verdict writes to the SMTP socket, against the reply table that docs/reference/generated/hooks.md
 * prints: the page and the wire both come from `legacyReplyTable`, and this test runs the real server to hold them to it.
 */

const HOOKS = Object.keys(legacyReplyTable) as RespondHook[]
const VERDICTS: LegacyVerdict[] = [
  'CONT',
  'OK',
  'DENY',
  'DENYSOFT',
  'DENYDISCONNECT',
  'DENYSOFTDISCONNECT',
  'DISCONNECT',
]

// The plugin answers each hook with the verdict the test puts in server.notes.plan
const PLUGIN = `
const verdicts = { CONT, OK, DENY, DENYSOFT, DENYDISCONNECT, DENYSOFTDISCONNECT, DISCONNECT }
for (const hook of ${JSON.stringify(HOOKS)}) {
  exports['hook_' + hook] = function (next, connection) {
    const plan = server.notes.plan
    if (hook === 'ehlo' && plan.relay) connection.relaying = true
    next(hook === plan.hook ? verdicts[plan.verdict] : hook === 'rcpt' ? OK : undefined)
  }
}
`

let root: string
let port = 0
let close: () => Promise<void>
const table = createHookTable(() => undefined as never, {}) as unknown as Record<string, HookInfo<never>>

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-wire-replies-'))
  fs.mkdirSync(path.join(root, 'plugins'))
  fs.writeFileSync(path.join(root, 'plugins', 'wire_plan.js'), PLUGIN)
  const cfg = path.join(root, 'config')
  fs.mkdirSync(cfg)
  const files: Record<string, string> = {
    plugins: 'wire_plan\n',
    me: 'mx.test\n',
    'http.ini': '[main]\nenabled=false\n',
    'smtp.ini': '[main]\nnodes=0\nmax_message_bytes=200\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
  }
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg, name), text)
  process.env.HARAKA = root
  process.env.HARAKA_TEST_ROOT = root
  const server = await createServer({
    config: { dir: cfg, watch: false },
    log: { sinks: [{ format: 'json', write: () => undefined }], level: 'emerg' },
  })
  port = (await server.listen())[0]?.info.port ?? 0
  close = () => server.close()
})

after(async () => {
  await close()
  delete process.env.HARAKA
  delete process.env.HARAKA_TEST_ROOT
  fs.rmSync(root, { recursive: true, force: true })
})

/** The command sequence that reaches `hook`, each earlier step accepted. */
async function reach(c: Client, hook: RespondHook, greeting: string): Promise<string> {
  let reply = greeting
  const step = async (line: string) => {
    reply = await Promise.race([c.send(line), c.closed.then(() => 'closed')])
    return /^2/.test(reply)
  }
  if (hook === 'connect' || hook === 'lookup_rdns') return reply
  if (hook === 'helo') {
    await step('HELO client.test')
    return reply
  }
  if (!(await step('EHLO client.test')) || hook === 'ehlo') return reply
  const command = { vrfy: 'VRFY user@test.com', noop: 'NOOP', unrecognized_command: 'XFOO' }[hook as 'vrfy']
  if (command !== undefined) {
    await step(command)
    return reply
  }
  if (!(await step('MAIL FROM:<sender@remote.test>')) || hook === 'mail') return reply
  if (!(await step('RCPT TO:<user@test.com>')) || hook === 'rcpt' || hook === 'rcpt_ok') return reply
  await step('DATA')
  if (hook === 'data') return reply
  c.write(`Subject: hi\r\n\r\n${hook === 'max_data_exceeded' ? 'x'.repeat(300) : 'hello'}\r\n.\r\n`)
  return Promise.race([c.read(), c.closed.then(() => 'closed')])
}

async function wire(hook: RespondHook, verdict: LegacyVerdict): Promise<{ code: number; closes: boolean }> {
  const notes = registry.server.notes as { plan?: unknown }
  notes.plan = { hook, verdict, relay: hook === 'queue_outbound' }
  const c = await Client.connect(port)
  const reply = await reach(c, hook, await c.read())
  const code = Number(reply.slice(0, 3))
  if (code === 354) c.write('.\r\n')
  const closes = await Promise.race([c.closed.then(() => true), c.send('NOOP').then(() => false)])
  c.close()
  return { code, closes }
}

describe('the code a v3 verdict writes, hook by hook', () => {
  for (const hook of HOOKS) {
    const replies = smtpReplies(hook, carried(table[hook] as HookInfo<never>))
    it(hook, async () => {
      for (const verdict of VERDICTS) {
        const rule = replies[verdict] ?? legacyReplyTable[hook].CONT
        // no reply of its own: the next phase runs, or the core's default (rDNS, enqueue)
        if (rule.code === null) continue
        const closes = rule.effects.includes('close') || (rule.effects.includes('loop') && rule.code === 421)
        assert.deepEqual(await wire(hook, verdict), { code: rule.code, closes }, `${hook} ${verdict}`)
      }
    })
  }
})
