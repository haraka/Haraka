// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin params are untyped
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { dnsServiceRef } from '@haraka/core'
import { logger, registry } from '@haraka/legacy'
import { definePlugin } from 'haraka'
import { zoneResolver } from '../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from '../../conformance/outbound/memory-queue.ts'
import { type Sink, type SinkOptions, startSink } from '../../conformance/outbound/sink.ts'
import { createServer } from '../../packages/kernel/haraka/src/create-server.ts'
import { Client, recordSink } from '../../packages/kernel/haraka/test/support.ts'

/**
 * Runs the npm Haraka plugins that register v3 outbound hooks through v4: SMTP in, the outbound runner, a scripted
 * SMTP/LMTP sink. Results land in .work/parity-outbound-hooks.json.
 *
 *   node test/parity/outbound-hooks.ts <npm-root> <redis host:port>
 *
 * <npm-root>/node_modules holds the plugins (npm install haraka-plugin-relay ...); Redis is a throwaway container.
 */

interface Ctx {
  readonly sink: Sink
  readonly redis: string
  readonly extra: Record<string, number>
  readonly notes: Record<string, any>
}

interface Scenario {
  readonly plugin: string
  readonly hooks: string
  /** config/plugins lines after the native relay_all (when relaying). */
  readonly plugins: string
  readonly relaying: boolean
  readonly sink?: SinkOptions
  readonly files: (c: Ctx) => Record<string, string>
  readonly localPlugins?: Record<string, string>
  readonly servers?: Record<string, http.RequestListener>
  readonly rcpts: readonly string[]
  readonly messages?: number
  readonly check: (c: Ctx) => Promise<string[]> | string[]
}

const delivered = (c: Ctx, n: number) =>
  c.sink.messages.length >= n ? [] : [`sink got ${c.sink.messages.length} of ${n} messages`]

const redisCli = (...args: string[]) =>
  spawnSync('docker', ['exec', 'x-outhooks-valkey', 'valkey-cli', ...args], { encoding: 'utf8' }).stdout.trim()

/** A fake Elasticsearch: answers the client's ping and records created documents. */
const fakeEs =
  (docs: string[]): http.RequestListener =>
  (req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      if (req.method !== 'HEAD') docs.push(`${req.method} ${req.url} ${body}`)
      res.writeHead(req.method === 'PUT' ? 201 : 200, {
        'content-type': 'application/json',
        'x-elastic-product': 'Elasticsearch',
      })
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ result: 'created', version: { number: '9.0.0' } }))
    })
  }

const esDocs: string[] = []

const scenarios: Scenario[] = [
  {
    plugin: 'relay',
    hooks: 'get_mx (force_routing)',
    plugins: 'relay',
    relaying: true,
    files: (c) => ({
      'relay.ini': '[relay]\nforce_routing=true\n',
      'relay_dest_domains.ini': `[domains]\nfar.test={"action":"continue","nexthop":"127.0.0.1:${c.sink.port}"}\n`,
    }),
    rcpts: ['user@far.test'],
    check: (c) => delivered(c, 1),
  },
  {
    plugin: 'recipient-routes',
    hooks: 'get_mx (file routes, smtp:// URL)',
    plugins: 'recipient-routes',
    relaying: true,
    files: (c) => ({
      'rcpt_to.routes.ini': `[redis]\nenabled=false\n[routes]\nfar.test=smtp://127.0.0.1:${c.sink.port}\n`,
    }),
    rcpts: ['user@far.test'],
    check: (c) => delivered(c, 1),
  },
  {
    plugin: 'recipient-routes (lmtp)',
    hooks: 'get_mx (per-address lmtp:// route)',
    plugins: 'recipient-routes',
    relaying: true,
    sink: { mode: 'lmtp' },
    files: (c) => ({
      'rcpt_to.routes.ini': `[redis]\nenabled=false\n[routes]\nuser@far.test=lmtp://127.0.0.1:${c.sink.port}\n`,
    }),
    rcpts: ['user@far.test'],
    check: (c) => delivered(c, 1),
  },
  {
    plugin: 'qmail-deliverable',
    hooks: 'get_mx (hmail.todo.notes queue.wants=lmtp, next_hop) after rcpt + queue through outbound.send_trans_email',
    plugins: 'qmail-deliverable',
    relaying: false,
    sink: { mode: 'lmtp' },
    servers: { qmd: (_req, res) => res.end(String(0xf2)) },
    files: (c) => ({
      'qmail-deliverable.ini': `check_mail_from=false\nhost=127.0.0.1\nport=${c.extra.qmd}\n[local.test]\nhost=127.0.0.1\nport=${c.extra.qmd}\nqueue=lmtp\nnext_hop=lmtp://127.0.0.1:${c.sink.port}\n`,
    }),
    rcpts: ['user@local.test'],
    check: (c) => delivered(c, 1),
  },
  {
    plugin: 'limit',
    hooks: 'send_email (DELAY over the outbound limit), delivered/deferred/bounce (decrement)',
    plugins: 'limit',
    relaying: true,
    sink: {
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, enhanced: '5.1.1', lines: ['no such user'] } : undefined),
    },
    files: (c) => {
      const [host, port] = c.redis.split(':')
      return {
        'limit.ini': `[redis]\nhost=${host}\nport=${port}\ndb=4\n[outbound]\nenabled=true\nfar.test=1\ndelay=1\n`,
        'outbound.ini': `[main]\npoll=50ms\nlocal_mx_ok=true\n[tls]\nmode=none\n[relay]\nhost=127.0.0.1\nport=${c.sink.port}\n`,
      }
    },
    rcpts: ['user@far.test'],
    messages: 3,
    check: (c) => {
      const problems = delivered(c, 3)
      const total = redisCli('-n', '4', 'HGET', 'outbound-rate:far.test', 'TOTAL')
      if (total !== '0') problems.push(`outbound-rate:far.test TOTAL is ${total}, want 0`)
      return problems
    },
  },
  {
    plugin: 'outbound-rate-limit',
    hooks: 'send_email, delivered/deferred/bounce',
    plugins: 'outbound-rate-limit',
    relaying: true,
    files: (c) => ({
      'outbound_rate_limit.ini': `[main]\nredis_host=${c.redis}\ndelay=1\n[limits]\nfar.test=1\n`,
      'outbound.ini': `[main]\npoll=50ms\nlocal_mx_ok=true\n[tls]\nmode=none\n[relay]\nhost=127.0.0.1\nport=${c.sink.port}\n`,
    }),
    rcpts: ['user@far.test'],
    check: (c) => {
      const problems = delivered(c, 1)
      // v3 HMailItem has no `domain`: the plugin keys on hmail.domain, so v3 and v4 both count `undefined`
      const total = redisCli('HGET', 'outbound-rate-limit:undefined', 'TOTAL')
      if (total !== '0') problems.push(`outbound-rate-limit:undefined TOTAL is ${total}, want 0`)
      return problems
    },
  },
  {
    plugin: 'elasticsearch',
    hooks: 'delivered, deferred, bounce (log_delivery, log_delay, log_bounce)',
    plugins: 'elasticsearch',
    relaying: true,
    servers: { es: fakeEs(esDocs) },
    files: (c) => ({
      'elasticsearch.ini': `[log]\nconnections=false\n[hosts]\n127.0.0.1=http://127.0.0.1:${c.extra.es}\n`,
      'outbound.ini': `[main]\npoll=50ms\nlocal_mx_ok=true\n[tls]\nmode=none\n[relay]\nhost=127.0.0.1\nport=${c.sink.port}\n`,
    }),
    rcpts: ['user@far.test'],
    check: async (c) => {
      const problems = delivered(c, 1)
      await new Promise((r) => setTimeout(r, 500))
      if (!esDocs.some((d) => d.includes('Delivered')))
        problems.push(`no Delivered document indexed (${esDocs.length} requests)`)
      return problems
    },
  },
  {
    plugin: 'vmta',
    hooks: 'pre_send_trans_email (before_send), queue_outbound',
    // its queue_outbound calls an undefined `outbound` (commented-out require): v3 logs the throw and continues
    plugins: 'vmta on_error=continue',
    relaying: true,
    files: (c) => ({
      'vmta.ini': '',
      'outbound.ini': `[main]\npoll=50ms\nlocal_mx_ok=true\n[tls]\nmode=none\n[relay]\nhost=127.0.0.1\nport=${c.sink.port}\n`,
    }),
    rcpts: ['user@far.test'],
    check: (c) => delivered(c, 1),
  },
]

async function listen(handler: http.RequestListener): Promise<http.Server> {
  const s = http.createServer(handler)
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
  return s
}

async function runScenario(npmRoot: string, redis: string, sc: Scenario) {
  const work = fs.mkdtempSync(path.join(path.resolve(import.meta.dirname, '..', '..', '.work'), 'outhooks-org-'))
  const sink = await startSink(sc.sink ?? {})
  const servers: http.Server[] = []
  const extra: Record<string, number> = {}
  for (const [name, h] of Object.entries(sc.servers ?? {})) {
    const s = await listen(h)
    servers.push(s)
    extra[name] = (s.address() as AddressInfo).port
  }
  const notes = registry.server.notes as Record<string, any>
  const c: Ctx = { sink, redis, extra, notes }
  const lines: string[] = []
  const log = recordSink()
  const v3Log: string[] = []
  logger.sink = (line) => void v3Log.push(line)
  let server: Awaited<ReturnType<typeof createServer>> | undefined
  const problems: string[] = []
  try {
    fs.mkdirSync(path.join(work, 'config'))
    fs.symlinkSync(path.join(npmRoot, 'node_modules'), path.join(work, 'node_modules'))
    const files: Record<string, string> = {
      services: 'smtp\noutbound\n',
      plugins: `${sc.relaying ? 'relay_all\n' : ''}${sc.plugins}\n`,
      'smtp.ini': '[main]\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      'http.ini': '[main]\nenabled=false\n',
      'outbound.ini': '[main]\npoll=50ms\nlocal_mx_ok=true\n[tls]\nmode=none\n',
      ...sc.files(c),
    }
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(work, 'config', f), text)
    process.env.HARAKA = work
    process.env.HARAKA_TEST_ROOT = work
    const relay = definePlugin({ name: 'relay_all', hooks: { connect: (ctx) => void ctx.session.setRelaying(true) } })
    server = await createServer({
      config: { dir: path.join(work, 'config') },
      plugins: [relay],
      queue: memoryQueue(),
      services: [{ ref: dnsServiceRef, impl: zoneResolver({}) }],
      log: { sinks: [log], level: 'info' },
    })
    const port = (await server.listen())[0]?.info.port as number
    for (let m = 0; m < (sc.messages ?? 1); m++) {
      const cl = await Client.connect(port)
      lines.push(await cl.read())
      lines.push(await cl.send('EHLO client.test'))
      lines.push(await cl.send('MAIL FROM:<sender@src.test>'))
      for (const r of sc.rcpts) lines.push(await cl.send(`RCPT TO:<${r}>`))
      lines.push(await cl.send('DATA'))
      cl.write(`Subject: outbound hooks ${sc.plugin} ${m}\r\nX-VMTA: none\r\n\r\nbody\r\n.\r\n`)
      lines.push(await cl.read())
      lines.push(await cl.send('QUIT'))
      cl.close()
    }
    for (let i = 0; i < 150 && sink.messages.length < (sc.messages ?? 1); i++)
      await new Promise((r) => setTimeout(r, 20))
    await new Promise((r) => setTimeout(r, 200))
    problems.push(...(await sc.check(c)))
  } catch (err) {
    problems.push(`harness: ${(err as Error).message}`)
  } finally {
    await server?.close()
    await sink.close()
    for (const s of servers) s.close()
    for (const k of Object.keys(notes)) delete notes[k]
    fs.rmSync(work, { recursive: true, force: true })
  }
  const crit = [
    ...log.records.filter((r) => r.level === 'crit' || r.level === 'error').map((r) => r.msg),
    ...v3Log.filter((l) => /^\[(ERROR|CRIT)\]/.test(l)),
  ].slice(0, 5)
  return {
    plugin: sc.plugin,
    hooks: sc.hooks,
    ok: problems.length === 0,
    smtp: lines.map((l) => l.slice(0, 3)).join(' '),
    delivered: sink.messages.length,
    problems,
    errors: crit,
    outbound: log.records
      .map((r) => r.msg)
      .filter((m) => /delivered|deferred|bounced|routing|delayed/.test(m))
      .slice(0, 5),
  }
}

if (import.meta.main) {
  const [npmRoot, redis] = process.argv.slice(2)
  if (!npmRoot || !redis) throw new Error('usage: outbound-hooks.ts <npm-root> <redis host:port>')
  const results = []
  for (const sc of scenarios) {
    const r = await runScenario(path.resolve(npmRoot), redis, sc)
    process.stdout.write(`${r.ok ? 'ok  ' : 'FAIL'} ${r.plugin}: ${r.problems.join('; ')}\n`)
    results.push(r)
  }
  fs.writeFileSync(
    path.join(import.meta.dirname, '..', '..', '.work', 'parity-outbound-hooks.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  )
  process.exit(0)
}
