import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  type AcmeManager,
  AcmeThrottledError,
  createAcmeManager,
  RETRY_FAILED_MS,
} from '../../src/onboard/acme/index.ts'
import { hostCertificates } from '../../src/onboard/host-certificates.ts'
import { type AcmeEnv, acmeEnv, settled } from './support/acme-env.ts'

const HOUR = 3_600_000
let env: AcmeEnv
let now = Date.UTC(2026, 11, 30, 21, 0)
const managers: AcmeManager[] = []

beforeEach(async () => {
  env = await acmeEnv()
  now = Date.UTC(2026, 11, 30, 21, 0)
})
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.stop()))
  await env.close()
})

/** A manager over the shared dir, as after a restart when called again. */
async function manager(): Promise<AcmeManager> {
  const m = createAcmeManager({
    directoryUrl: env.acme.directoryUrl,
    dir: env.dir,
    log: env.log,
    pollIntervalMs: 5,
    now: () => now,
  })
  env.mounts.splice(0, env.mounts.length, m.responder)
  managers.push(m)
  await m.start()
  return m
}

const fails = async (m: AcmeManager, name: string) => {
  const [order] = await m.order([name])
  const done = await settled(() => m.getOrder(order.id))
  assert.equal(done.status, 'invalid')
}

describe('failed orders', () => {
  it('doubles the wait after each failure and keeps it across a restart', async () => {
    env.acme.faults.rejectIdentifier = () => true
    const m = await manager()
    assert.equal(m.failure('a.example.test'), null)
    await fails(m, 'a.example.test')
    assert.equal(m.failure('a.example.test')?.retryAt, now + RETRY_FAILED_MS)
    now += RETRY_FAILED_MS
    await fails(m, 'a.example.test')
    assert.equal(m.failure('a.example.test')?.retryAt, now + 2 * RETRY_FAILED_MS)
    await m.stop()

    const restarted = await manager()
    const failure = restarted.failure('a.example.test')
    assert.equal(failure?.retryAt, now + 2 * RETRY_FAILED_MS)
    assert.match(failure?.error ?? '', /rejectedIdentifier/)
    assert.equal(failure?.problem, 'rejectedIdentifier')
  })

  it('refuses a fourth order within the hour, whoever asks', async () => {
    env.acme.faults.rejectIdentifier = () => true
    const m = await manager()
    const first = now
    for (let i = 0; i < 3; i++) {
      await fails(m, 'b.example.test')
      now += 10 * 60_000
    }
    await assert.rejects(m.order(['b.example.test']), (err) => {
      assert.ok(err instanceof AcmeThrottledError)
      assert.equal(err.retryAt, first + HOUR)
      return true
    })
    const attempts = env.acme.seen.filter((s) => s.route === 'newOrder').length
    assert.equal(attempts, 3)

    // another name is not held back
    await fails(m, 'c.example.test')
    // the oldest failure leaves the hour: a name may be ordered again
    now += HOUR
    env.acme.faults.rejectIdentifier = () => false
    const [again] = await m.order(['b.example.test'])
    assert.equal((await settled(() => m.getOrder(again.id))).status, 'valid')
    assert.equal(m.failure('b.example.test'), null)
  })

  it('waits for the time the CA names after a rate limit', async () => {
    const m = await manager()
    env.acme.faults.failures.push({ route: 'newOrder', status: 429, type: 'rateLimited', retryAfter: '7200' })
    await fails(m, 'rl.example.test')
    const failure = m.failure('rl.example.test')
    assert.equal(failure?.problem, 'rateLimited')
    assert.equal(failure?.retryAt, now + 2 * HOUR)
  })

  it('writes the failures where a restart reads them, and a stop mid-order leaves none', async () => {
    env.acme.faults.hang.add('finalize')
    const m = await manager()
    await m.order(['stop.example.test'])
    await m.stop()
    assert.equal(m.failure('stop.example.test'), null)
    env.acme.faults.hang.delete('finalize')
    env.acme.faults.rejectIdentifier = () => true
    const second = await manager()
    await fails(second, 'file.example.test')
    await second.stop()
    const kept = JSON.parse(readFileSync(path.join(env.dir, 'failures.json'), 'utf8')) as Record<string, unknown>
    assert.deepEqual(Object.keys(kept), ['file.example.test'])
  })
})

describe('host certificate rows', () => {
  it('show a failed order as failed, and one that predates the publish as waiting', async () => {
    env.acme.faults.rejectIdentifier = () => true
    const m = await manager()
    await fails(m, 'autoconfig.rows.test')
    const [, autoconfig] = await hostCertificates(m, 'rows.test')
    assert.equal(autoconfig?.status, 'failed')
    assert.equal(autoconfig?.retryAt, new Date(now + RETRY_FAILED_MS).toISOString())
    assert.equal(autoconfig?.problem, 'rejectedIdentifier')

    now += 1000
    const [, after] = await hostCertificates(m, 'rows.test', now)
    assert.equal(after?.status, 'waiting')
    assert.equal(after?.retryAt, autoconfig?.retryAt)
    assert.equal(after?.error, undefined)
  })
})
