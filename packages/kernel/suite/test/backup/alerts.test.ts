import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import type { Server } from 'haraka'
import { createMemoryKv } from 'haraka/ban'
import { createLogger, kvServiceRef } from 'haraka/core'
import { queueStoreRef } from 'haraka/queue'
import { createServer } from 'haraka-suite'
import { type AlertKind, type AlertState, backupNotice, createBackupAlerts } from '../../src/backup/alerts.ts'
import { createMaintenance, type JobStatus, needsAttention } from '../../src/store-maintenance.ts'
import { tmpdir } from './support.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR

function alerts(alertAfterMs = 36 * HOUR) {
  const clock = { t: 1_000_000_000 }
  const sent: string[] = []
  let saved: AlertState | null = null
  let broken = false
  const watch = createBackupAlerts({
    alertAfterMs,
    now: () => clock.t,
    log: createLogger({ sinks: [] }, { scope: 'admin' }),
    state: {
      load: async () => saved,
      async save(s) {
        saved = s
      },
    },
    async send(kind: AlertKind, detail: string) {
      if (broken) throw new Error('queue is down')
      sent.push(`${kind}: ${detail}`)
    },
  })
  const status = (o: Partial<JobStatus>): JobStatus => ({
    lastRunAt: clock.t,
    lastOkAt: null,
    lastError: null,
    intervalMs: DAY,
    ...o,
  })
  return {
    clock,
    sent,
    watch,
    status,
    state: () => saved,
    setBroken(b: boolean) {
      broken = b
    },
  }
}

describe('the failure alert of the scheduled backup', () => {
  it('mails once when a run fails, at most once a day while it keeps failing, and once when it recovers', async () => {
    const a = alerts()
    const ok = a.clock.t
    await a.watch(a.status({ lastOkAt: ok }))
    assert.deepEqual(a.sent, [])
    a.clock.t += DAY
    const failing = a.status({ lastOkAt: ok, lastError: 'the destination refused: 403' })
    await a.watch(failing)
    await a.watch(failing)
    a.clock.t += DAY - 1
    await a.watch(failing)
    assert.deepEqual(a.sent, ['failed: the destination refused: 403'])
    a.clock.t += 1
    await a.watch(failing)
    assert.equal(a.sent.length, 2, 'a day later it is mailed again')
    await a.watch(a.status({ lastOkAt: a.clock.t }))
    await a.watch(a.status({ lastOkAt: a.clock.t }))
    assert.deepEqual(a.sent.slice(2), ['recovered: The backup ran and succeeded.'])
    assert.equal(a.state()?.open, false)
  })

  it('mails when no run has succeeded for alert_after, though none failed', async () => {
    const a = alerts(36 * HOUR)
    await a.watch(a.status({ lastRunAt: null }))
    a.clock.t += 36 * HOUR
    await a.watch(a.status({ lastRunAt: null }))
    assert.deepEqual(a.sent, [])
    a.clock.t += 1
    await a.watch(a.status({ lastRunAt: null }))
    assert.deepEqual(a.sent, ['overdue: No backup has succeeded for more than 36 hours.'])
  })

  it('tries again at the next tick when the mail could not be queued', async () => {
    const a = alerts()
    const failing = a.status({ lastError: 'boom' })
    a.setBroken(true)
    await a.watch(failing)
    assert.deepEqual(a.sent, [])
    a.setBroken(false)
    await a.watch(failing)
    assert.deepEqual(a.sent, ['failed: boom'])
  })

  it('writes a one-line ASCII notice', () => {
    const mail = Buffer.from(
      backupNotice({
        me: 'mx.test',
        to: ['a@x.test', 'b@x.test'],
        kind: 'failed',
        detail: 'bad\r\nBcc: evil@x.test \u00e9',
        date: new Date(0),
        messageId: '<1@mx.test>',
      }),
    ).toString('latin1')
    assert.match(mail, /^Subject: \[mx\.test\] backup failed\r\n/m)
    assert.match(mail, /^To: a@x\.test, b@x\.test\r\n/m)
    assert.doesNotMatch(mail, /^Bcc:/m)
    assert.match(mail, /^bad Bcc: evil@x\.test$/m)
  })
})

describe('the backup job in the store maintenance', () => {
  function setup(extra: { fail?: boolean } = {}) {
    const clock = { t: 1_000_000_000 }
    const runs: number[] = []
    const watched: (JobStatus | undefined)[] = []
    const o = { fail: extra.fail ?? false }
    const maintenance = createMaintenance({
      log: createLogger({ sinks: [] }, { scope: 'admin' }),
      kv: () => createMemoryKv({ now: () => clock.t, monotonic: () => clock.t }),
      now: () => clock.t,
      schedule: true,
      gc: { intervalMs: 0, run: async () => ({ removed: 0, bytes: 0 }) },
      sweep: null,
      backup: {
        intervalMs: DAY,
        alertAfterMs: 36 * HOUR,
        async run() {
          runs.push(clock.t)
          if (o.fail) throw new Error('disk full')
          return { date: '2026-12-01', bytes: 10, pruned: 1 }
        },
        async watch(status) {
          watched.push(status)
        },
      },
    })
    return { clock, runs, watched, maintenance, o }
  }

  it('runs when due, reports its status, and is watched after every tick', async () => {
    const s = setup()
    assert.deepEqual((await s.maintenance.status()).backup, {
      lastRunAt: null,
      lastOkAt: null,
      lastError: null,
      intervalMs: DAY,
      alertAfterMs: 36 * HOUR,
    })
    await s.maintenance.tick()
    s.clock.t += HOUR
    await s.maintenance.tick()
    assert.equal(s.runs.length, 1)
    assert.equal(s.watched.length, 2)
    assert.equal((await s.maintenance.status()).backup?.lastOkAt, s.runs[0])
    s.clock.t += DAY
    await s.maintenance.tick()
    assert.equal(s.runs.length, 2)
  })

  it('records a failed run, and the admin to-do counts it', async () => {
    const s = setup({ fail: true })
    await s.maintenance.tick()
    const status = await s.maintenance.status()
    assert.equal(status.backup?.lastError, 'disk full')
    assert.equal(needsAttention(status, s.clock.t), true)
  })

  it('counts no success within alert_after as needing attention, and a quiet job within it as fine', () => {
    const job = { lastRunAt: 1, lastOkAt: 1, lastError: null, intervalMs: DAY, alertAfterMs: 36 * HOUR }
    const idle = { lastRunAt: 1, lastOkAt: 1, lastError: null, intervalMs: 0 }
    assert.equal(needsAttention({ gc: idle, sweep: idle, backup: job }, 1 + 36 * HOUR), false)
    assert.equal(needsAttention({ gc: idle, sweep: idle, backup: job }, 2 + 36 * HOUR), true)
  })
})

describe('the scheduled backup of a server', () => {
  const clock = { t: 1_000_000 }
  const tmp = tmpdir('haraka-backup-alert-')
  let server: Server
  const dest = path.join(tmp.path, 'blocked', 'dest')
  before(async () => {
    const root = tmp.path
    const config = path.join(root, 'config')
    fs.mkdirSync(config)
    fs.writeFileSync(path.join(root, 'blocked'), 'a file where the destination should be')
    const files: Record<string, string> = {
      me: 'mx.test\n',
      services: 'auth\nstore\n',
      'http.ini': '[main]\nport=0\n',
      'smtp.ini': '[main]\nnodes=0\n',
      'auth.ini': `[main]\nscrypt_cost=10\nscram_iterations=4096\n[directory]\npath=${root}/data/directory.sqlite\n[bootstrap]\noperator=root@example.test\npassword=root-password-1\n`,
      'store.ini': `[main]\ndriver=sqlite\nblob=fs\nsearch=none\n[sqlite]\ndir=${root}/data/accounts\n[fs]\ndir=${root}/data/blobs\n[processes]\ncount=0\n`,
      'queue.ini': `[main]\ndir=${root}/queue\nfsync=false\n`,
      'backup.ini': `[backup]\ndest=${path.join(root, 'blocked', 'dest')}\ninterval=1s\nalert_after=36h\n`,
    }
    for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(config, f), t)
    server = await createServer({
      config: { dir: config, watch: false },
      log: { sinks: [{ format: 'json', write: () => undefined }] },
      // the scheduler's claim on a tick lasts a minute of the kv's clock
      services: [{ ref: kvServiceRef, impl: createMemoryKv({ now: () => clock.t, monotonic: () => clock.t }) }],
    })
    await server.listen()
  })
  after(async () => {
    await server?.close()
    tmp.remove()
  })

  const subjects = async () => {
    const queue = server.services.get(queueStoreRef)
    const { items } = await queue.list({}, { limit: 100 })
    return Promise.all(items.map(async (i) => /^Subject: (.*)$/m.exec(await text(await queue.body(i.id)))?.[1] ?? ''))
  }

  it('mails the operators once while it fails, and once when it works again', async () => {
    await waitFor(async () => (await subjects()).length === 1, 'the failure mail', { intervalMs: 100 })
    assert.deepEqual(await subjects(), ['[mx.test] backup failed'])
    await new Promise((resolve) => setTimeout(resolve, 2500))
    assert.equal((await subjects()).length, 1, 'no second mail within a day')
    clock.t += 61_000
    fs.rmSync(path.join(tmp.path, 'blocked'))
    fs.mkdirSync(dest, { recursive: true })
    await waitFor(async () => (await subjects()).length === 2, 'the recovery mail', {
      intervalMs: 100,
      timeoutMs: 20_000,
    })
    assert.deepEqual((await subjects()).sort(), ['[mx.test] backup failed', '[mx.test] backup recovered'])
    assert.match(fs.readFileSync(path.join(dest, 'latest.txt'), 'utf8'), /^\d{4}-\d{2}-\d{2}\n$/)
  })
})
