import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createKernel,
  createLogger,
  createNotes,
  type HookTable,
  jsonSink,
  type MessageBody,
  resolveScope,
  ServiceRegistry,
  type Session,
  type Transaction,
  transactionContext,
} from 'haraka/core'
import { createResultStore } from '@haraka/testing'
import { clamavCheck } from '#haraka/clamav/index'
import { learn, rspamdCheck } from 'haraka/rspamd'
import type { SmtpHooks } from '@haraka/smtp'
import { type Container, docker, runDetached } from '../lib/docker.ts'

/** EICAR and GTUBE, built at run time so this file is no test signature itself. */
export const EICAR = `X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-${'STANDARD-ANTIVIRUS-TEST-FILE'}!$H+H*`
export const GTUBE = `XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-${'STANDARD-ANTI-UBE-TEST-EMAIL'}*C.34X`
const PASSWORD = 'haraka-blackbox'

export interface Endpoints {
  readonly rspamd: string
  readonly controller: string
  readonly clamd: { readonly host: string; readonly port: number }
}

export interface Blackbox {
  readonly endpoints: Endpoints
  ready(timeoutMs?: number): Promise<void>
  stop(): Promise<void>
}

const hostPort = (out: string) => {
  const [host = '', port = '0'] = (out.trim().split('\n')[0] ?? '').split(/:(?=\d+$)/)
  return { host: host.replace('0.0.0.0', '127.0.0.1'), port: Number(port) }
}

/**
 * Rspamd (with Redis for Bayes) and clamd as black-box containers on a private network, every port bound to
 * 127.0.0.1 on an OS-chosen port. Named `s-outbound-*`, removed by `stop()`.
 */
export async function startBlackbox(bin = 'docker'): Promise<Blackbox> {
  const net = `s-outbound-mailauth-${process.pid}`
  await docker(['network', 'create', net], bin)
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), 's-outbound-rspamd-'))
  const containers: Container[] = []
  const stop = async () => {
    for (const c of containers.splice(0)) await c.stop()
    await docker(['network', 'rm', net], bin)
    fs.rmSync(conf, { recursive: true, force: true })
  }
  try {
    const redis = await runDetached('s-outbound-redis', ['--network', net, 'redis:7'], bin)
    containers.push(redis)
    fs.writeFileSync(path.join(conf, 'redis.conf'), `servers = "${redis.name}:6379";\n`)
    fs.writeFileSync(path.join(conf, 'worker-controller.inc'), `password = "${PASSWORD}";\n`)
    fs.writeFileSync(path.join(conf, 'classifier-bayes.conf'), 'backend = "redis";\nmin_learns = 1;\n')
    const rspamd = await runDetached(
      's-outbound-rspamd',
      [
        '--network',
        net,
        '-p',
        '127.0.0.1::11333',
        '-p',
        '127.0.0.1::11334',
        '-v',
        `${conf}:/etc/rspamd/local.d:ro`,
        'rspamd/rspamd:latest',
      ],
      bin,
    )
    containers.push(rspamd)
    const clamd = await runDetached('s-outbound-clamav', ['-p', '127.0.0.1::3310', 'clamav/clamav-debian:stable'], bin)
    containers.push(clamd)
    const normal = hostPort(await docker(['port', rspamd.name, '11333/tcp'], bin))
    const controller = hostPort(await docker(['port', rspamd.name, '11334/tcp'], bin))
    const endpoints: Endpoints = {
      rspamd: `http://${normal.host}:${normal.port}`,
      controller: `http://${controller.host}:${controller.port}`,
      clamd: hostPort(await docker(['port', clamd.name, '3310/tcp'], bin)),
    }
    return {
      endpoints,
      async ready(timeoutMs = 300_000) {
        const end = Date.now() + timeoutMs
        for (;;) {
          const rspamdUp = await fetch(`${endpoints.rspamd}/ping`).then(
            (r) => r.ok,
            () => false,
          )
          const clamdUp = /clamd started/.test(await docker(['logs', clamd.name], bin))
          if (rspamdUp && clamdUp) return
          if (Date.now() > end) throw new Error(`containers not ready: rspamd ${rspamdUp}, clamd ${clamdUp}`)
          await new Promise((r) => setTimeout(r, 1000))
        }
      },
      stop,
    }
  } catch (err) {
    await stop()
    throw err
  }
}

type H = SmtpHooks<MessageBody>

/** One message through `data_post` with the rspamd and clamav checks on the real kernel. */
export async function scanMessage(e: Endpoints, raw: string) {
  const lines: string[] = []
  const log = createLogger({ sinks: [jsonSink((l) => lines.push(l))], level: 'info' }, { scope: 'worker:0' })
  const services = new ServiceRegistry()
  const session = {
    id: 'BB1',
    remote: { ip: '198.51.100.7', port: 1, host: null, isPrivate: false, isLocal: false },
    hello: { verb: 'EHLO', host: 'client.test' },
    auth: null,
    traceId: 'bb',
    scope: resolveScope({ listener: 'smtp' }),
    results: createResultStore(log),
  } as unknown as Session
  const bytes = Buffer.from(raw)
  const body = {
    size: bytes.length,
    stream: () => new Blob([bytes]).stream(),
  } as unknown as MessageBody
  const txn = {
    id: 'BB1.1',
    session: 'BB1',
    mailFrom: { address: 'a@example.test' },
    rcpts: [{ address: { address: 'b@dest.test' } }],
    body,
    notes: createNotes('transaction'),
    results: createResultStore(log),
    relaying: false,
    scope: session.scope,
    traceId: 'bb',
  } as unknown as Transaction
  const bind = (definition: unknown, config: unknown, position: number) => ({
    binding: {
      plugin: (definition as { name: never }).name,
      scope: { kind: 'server' as const, name: '*' },
      args: {},
      position,
      legacy: false,
    },
    definition: definition as never,
    config,
  })
  const kernel = createKernel<H>({
    hooks: { data_post: { kind: 'decide', context: transactionContext(() => session) } } as unknown as HookTable<H>,
    plugins: [
      bind(
        clamavCheck,
        { main: { host: e.clamd.host, port: e.clamd.port, socket: null, timeout: 60_000, max_size: 1 << 24 } },
        0,
      ),
      bind(
        rspamdCheck,
        {
          main: {
            url: e.rspamd,
            controller_url: e.controller,
            password: PASSWORD,
            timeout: 60_000,
            max_size: 1 << 24,
            headers: false,
            learn: true,
          },
        },
        1,
      ),
    ],
    services,
    log,
  })
  const out = await kernel.decide('data_post', txn)
  return { out, rspamd: txn.results.get('rspamd'), clamav: txn.results.get('clamav'), lines }
}

const message = (body: string) =>
  `From: <a@example.test>\r\nTo: <b@dest.test>\r\nSubject: black box\r\nMessage-ID: <bb@example.test>\r\n\r\n${body}\r\n`

/** The checks a real Rspamd and clamd must pass; returns the problems. */
export async function runScenario(e: Endpoints): Promise<{ problems: string[]; report: Record<string, unknown> }> {
  const problems: string[] = []
  const clean = await scanMessage(e, message('Hello, see you tomorrow.'))
  const virus = await scanMessage(e, message(EICAR))
  const spam = await scanMessage(e, message(GTUBE))
  if (clean.clamav?.result !== 'clean') problems.push(`clean message: clamav ${clean.clamav?.result}`)
  if (clean.out.decision?.action === 'reject') problems.push('clean message rejected')
  if (virus.clamav?.result !== 'virus' || virus.out.decision?.action !== 'reject') problems.push('EICAR not rejected')
  if (spam.rspamd?.action !== 'reject' || spam.out.decision?.action !== 'reject') problems.push('GTUBE not rejected')
  const cfg = {
    url: e.rspamd,
    controller_url: e.controller,
    password: PASSWORD,
    timeout: 60_000,
    max_size: 0,
    headers: false,
    learn: true,
  }
  const learned = await learn(
    cfg,
    'spam',
    new Blob([message('buy now cheap pills http://spam.test/ lots of words here to learn from')]).stream(),
  ).catch((err: Error) => ({
    error: err.message,
  }))
  if (!('success' in learned) || !learned.success) problems.push(`learnspam: ${JSON.stringify(learned)}`)
  return {
    problems,
    report: {
      clean: { rspamd: clean.rspamd?.action, score: clean.rspamd?.score, clamav: clean.clamav?.result },
      eicar: { clamav: virus.clamav?.virus, decision: virus.out.decidedBy?.plugin },
      gtube: { rspamd: spam.rspamd?.action, decision: spam.out.decidedBy?.plugin },
      learnspam: learned,
    },
  }
}

/** `node conformance/mailauth/blackbox.ts`: Rspamd + Redis + clamd containers, the scenario, then cleanup. */
export async function main(bin = 'docker'): Promise<number> {
  const box = await startBlackbox(bin)
  try {
    await box.ready()
    const { problems, report } = await runScenario(box.endpoints)
    process.stdout.write(`${JSON.stringify({ report, problems }, null, 2)}\n`)
    return problems.length ? 1 : 0
  } finally {
    await box.stop()
  }
}

if (import.meta.main) process.exitCode = await main()
