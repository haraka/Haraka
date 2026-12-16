import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { type Container, docker, runDetached } from '../../../../conformance/lib/docker.ts'
import type { Probe, Report, Spec } from './workers-probe.ts'
import { testImage } from '../../../../conformance/lib/test-images.ts'

const exec = promisify(execFile)
const repo = path.resolve(import.meta.dirname, '../../../..')
const IMAGE = testImage('node:24.22.1-bookworm-slim')
const plain = (user: string, pass: string) => Buffer.from(`\0${user}\0${pass}`).toString('base64')
const ALICE = ['alice@suite.test', 'alice-dev-password'] as const

const smtp = (name: string, port: number, tls = false): Probe => ({
  name,
  port,
  tls,
  steps: [
    [null, '^220 '],
    ['EHLO probe.test', '^250 '],
    [`AUTH PLAIN ${plain(...ALICE)}`, '^235 '],
    ['QUIT', '^221 '],
  ],
})
const imap = (name: string, port: number, tls = false): Probe => ({
  name,
  port,
  tls,
  steps: [
    [null, '^\\* OK'],
    [`a LOGIN ${ALICE.join(' ')}`, '^a OK'],
    ['b SELECT INBOX', '^b OK'],
    ['c LOGOUT', '^c OK'],
  ],
})
const pop3 = (name: string, port: number, tls = false): Probe => ({
  name,
  port,
  tls,
  steps: [
    [null, '^\\+OK'],
    [`USER ${ALICE[0]}`, '^\\+OK'],
    [`PASS ${ALICE[1]}`, '^\\+OK'],
    ['STAT', '^\\+OK'],
    ['QUIT', '^\\+OK'],
  ],
})

/** Mail to alice through MX: delivered by whichever worker leases it, read by whichever worker IMAP lands on. */
const mx: Probe = {
  name: 'mx',
  port: 21025,
  steps: [
    [null, '^220 '],
    ['EHLO probe.test', '^250 '],
    ['MAIL FROM:<probe@remote.test>', '^250 '],
    ['RCPT TO:<alice@suite.test>', '^250 '],
    ['DATA', '^354 '],
    ['Subject: probe\r\n\r\nacross the workers\r\n.', '^250 '],
    ['QUIT', '^221 '],
  ],
}

const PROBES: readonly Probe[] = [
  mx,
  smtp('submission', 21587),
  smtp('submissions', 21465, true),
  {
    name: 'lmtp',
    port: 21024,
    steps: [
      [null, '^220 '],
      ['LHLO probe.test', '^250 '],
      ['QUIT', '^221 '],
    ],
  },
  imap('imap', 21143),
  imap('imaps', 21993, true),
  pop3('pop3', 21110),
  pop3('pop3s', 21995, true),
  {
    name: 'managesieve',
    port: 21190,
    steps: [
      [null, '^OK'],
      [`AUTHENTICATE "PLAIN" "${plain(...ALICE)}"`, '^OK'],
      ['LISTSCRIPTS', '^OK'],
      ['LOGOUT', '^OK'],
    ],
  },
]
const HTTP_PORT = 21080
const PORTS = [...PROBES.map((p) => p.port), HTTP_PORT]

/**
 * The suite of examples/suite with `nodes=2` and two store processes, as one Linux container runs it: every worker
 * must bind every port with SO_REUSEPORT (macOS has none; there node:cluster shares the sockets). The ports are fixed
 * inside the container's own network namespace, because port 0 would give each worker a different port.
 */
function suiteConfig(dir: string): void {
  const config = path.join(dir, 'config')
  fs.cpSync(path.join(repo, 'examples/suite/config'), config, { recursive: true })
  const write = (file: string, text: string) => fs.writeFileSync(path.join(config, file), text)
  const smtpIni = fs.readFileSync(path.join(config, 'smtp.ini'), 'utf8')
  write('smtp.ini', smtpIni.replace('nodes=0', 'nodes=2'))
  write(
    'store.ini',
    '[main]\ndriver=sqlite\nblob=pack\n[processes]\ncount=2\n[sqlite]\ndir=data/accounts\n[pack]\ndir=data/blobs\n[search]\ndir=data/search\n',
  )
  write(
    'auth.ini',
    '[main]\nplaintext_without_tls=true\n[directory]\npath=data/directory.sqlite\n[bootstrap]\naccounts=config/accounts.json\noperator=admin@suite.test\npassword=admin-dev-password\n',
  )
  write('queue.ini', '[main]\ndir=data/queue\n')
  // the network-free container has no DNS for SPF, DKIM and DMARC
  write('plugins', '')
}

const probe = async (name: string, spec: Spec): Promise<Report> => {
  const { stdout } = await exec(
    'docker',
    ['exec', name, 'node', `${repo}/packages/kernel/haraka/test/workers-probe.ts`, JSON.stringify(spec)],
    {
      maxBuffer: 16 << 20,
    },
  )
  return JSON.parse(stdout) as Report
}

const until = <T>(what: string, fn: () => Promise<T | undefined>): Promise<T> =>
  waitFor(fn, what, { timeoutMs: 60_000, intervalMs: 250 })

describe('nodes=2 on Linux (SO_REUSEPORT): every listener in every worker', () => {
  let work: string
  let container: Container
  const logs = async () => {
    const { stdout, stderr } = await exec('docker', ['logs', container.name], { maxBuffer: 64 << 20 })
    return stdout + stderr
  }
  /** Waits until alice's INBOX holds `count` messages. */
  const inbox = async (count: number) => {
    let last = ''
    try {
      await until(`${count} messages in INBOX`, async () => {
        const r = await probe(container.name, {
          probes: [
            {
              ...imap('delivered', 21143),
              steps: [...imap('', 0).steps.slice(0, 2), ['b SELECT INBOX', `^\\* ${count} EXISTS`]],
            },
          ],
          rounds: 1,
          http: { port: HTTP_PORT, paths: [] },
        })
        last = r.failures.join('\n')
        return r.failures.length === 0 ? r : undefined
      })
    } catch (err) {
      throw new Error(`${(err as Error).message}: ${last}`)
    }
  }
  const spec = (rounds: number): Spec => ({
    probes: PROBES,
    rounds,
    http: {
      port: HTTP_PORT,
      paths: [
        ['/.well-known/jmap', 200, 'urn:ietf:params:jmap:core'],
        ['/mail/config-v1.1.xml?emailaddress=alice%40suite.test', 200, 'clientConfig'],
        ['/api/v1/livez', 200],
        ['/.well-known/oauth-protected-resource', 200],
      ],
    },
  })

  before(async () => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'x-workers-linux-'))
    suiteConfig(work)
    container = await runDetached('x-workers', [
      '--network',
      'none',
      '-v',
      `${repo}:${repo}:ro`,
      '-v',
      `${work}/config:/cfg:ro`,
      '-w',
      '/srv',
      IMAGE,
      'sh',
      '-c',
      `mkdir -p /srv/data && cp -r /cfg /srv/config && exec node ${repo}/packages/kernel/suite/src/cli.ts -c /srv`,
    ])
  })
  after(async () => {
    if (process.env.X_WORKERS_KEEP) console.log(await logs())
    await container?.stop()
    fs.rmSync(work, { recursive: true, force: true })
  })

  it('serves on every port from both workers, survives a killed worker and gets it back', async () => {
    const up = await until('two ready workers', async () => {
      const text = await logs()
      return (text.match(/worker \d ready/g)?.length ?? 0) >= 2 ? text : undefined
    })
    const first = await probe(container.name, spec(6))
    assert.deepEqual(first.failures, [], up)
    const pids = Object.values(first.workers)
    assert.equal(pids.length, 2)
    for (const port of PORTS) assert.deepEqual(new Set(first.listening[port]), new Set(pids), `port ${port}`)
    assert.equal(first.storeProcesses.length, 2, 'one set of store processes for both workers')
    assert.doesNotMatch(await logs(), /exited code=|EADDRINUSE/)

    // no delivery in flight when worker 1 dies: one would be delivered again (at least once), and the count below off
    await inbox(6)
    await docker(['exec', container.name, 'node', '-e', `process.kill(${first.workers['1']}, 'SIGKILL')`])
    const during = await probe(container.name, spec(3))
    assert.deepEqual(during.failures, [])
    const back = await until('worker 1 restarted', async () => {
      const r = await probe(container.name, { probes: [], rounds: 0, http: { port: HTTP_PORT, paths: [] } })
      const pid = r.workers['1']
      return pid !== undefined && pid !== first.workers['1'] && PORTS.every((p) => r.listening[p]?.includes(pid))
        ? r
        : undefined
    })
    assert.equal(back.workers['2'], first.workers['2'])
    const again = await probe(container.name, spec(4))
    assert.deepEqual(again.failures, [])
    // every message the mx probes sent (6 + 3 + 4 rounds) is in one mailbox, whichever worker took and delivered it
    await inbox(13)
    // IDLE sessions on both workers each see a message whichever worker delivered it
    const idle = await probe(container.name, {
      probes: [],
      rounds: 0,
      http: { port: HTTP_PORT, paths: [] },
      idle: { port: 21143, login: ALICE.join(' '), mail: mx },
    })
    assert.deepEqual(idle.failures, [])
    assert.equal(idle.idleWorkers?.length, 2)
  })
})
