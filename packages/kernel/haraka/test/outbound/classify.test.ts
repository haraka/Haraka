import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Reply } from '#core'
import {
  classifyReply,
  compileBouncePack,
  parseDuration,
  parseSchedule,
  permanentStatus,
  planRetry,
  retryClass,
  shippedBounceRules,
} from '../../src/outbound/index.ts'

const reply = (code: number, enhanced: string | undefined, text: string) =>
  ({ code, ...(enhanced && { enhanced }), lines: [text] }) as Reply

/** The retry class of a deferral, by the category the shipped packs (or `rules`) give its reply. */
const retry = (r: Reply, rules = shippedBounceRules()) => retryClass(classifyReply(rules, r).category, r)

describe('retryClass', () => {
  it('backs off on a rate limit or a reputation block, waits out a greylist, else follows the schedule', () => {
    assert.equal(retry(reply(450, '4.2.0', 'Greylisted, see http://postgrey')), 'greylist')
    assert.equal(retry(reply(451, '4.7.1', 'Please try again in 300 seconds')), 'greylist')
    assert.equal(retry(reply(421, '4.7.0', 'Too many connections')), 'backoff')
    assert.equal(retry(reply(451, '4.7.28', 'rate')), 'backoff')
    assert.equal(retry(reply(452, '4.5.3', 'Too many recipients')), 'backoff')
    assert.equal(retry(reply(451, '4.7.0', '[TSS04] Messages from 192.0.2.1 temporarily deferred')), 'backoff')
    assert.equal(retry(reply(451, '4.4.3', 'DNS')), 'schedule')
    assert.equal(retry(reply(451, '4.4.1', 'connect failed')), 'schedule')
    assert.equal(retry(reply(451, '4.4.2', 'timeout')), 'schedule')
    assert.equal(retry(reply(451, '4.7.10', 'tls')), 'schedule')
    assert.equal(retry(reply(451, '4.5.0', 'protocol')), 'schedule')
    assert.equal(retry(reply(451, undefined, 'local error')), 'schedule')
  })

  it('backs off on any 421: the server closed the connection to shed load', () => {
    assert.equal(retry(reply(421, '4.4.1', 'connect failed')), 'backoff')
    assert.equal(retry(reply(421, '4.3.2', 'Service not available')), 'backoff')
  })

  it('follows the category, not the old status-code rules: a plain 4.7.0 or "temporarily deferred" is the schedule', () => {
    assert.equal(retry(reply(451, '4.7.0', 'Temporary server error. Please try again later. PRX6')), 'schedule')
    assert.equal(retry(reply(450, '4.0.0', 'temporarily deferred')), 'schedule')
  })

  it('takes the operator packs', () => {
    const local = compileBouncePack({ version: 1, rules: [{ category: 'rate_limit', match: 'over quota' }] }, 'l').rules
    assert.equal(retry(reply(451, '4.3.0', 'over quota'), [...local, ...shippedBounceRules()]), 'backoff')
  })
})

describe('planRetry', () => {
  const base = { scheduleMs: [60_000, 300_000], queuedAt: 0, maxAgeMs: 3_600_000, now: 1000, random: () => 0.5 }

  it('takes the schedule delay for the attempt', () => {
    assert.equal(planRetry({ ...base, attempt: 1, retry: 'schedule' }).nextAttemptAt, 61_000)
    assert.equal(planRetry({ ...base, attempt: 2, retry: 'schedule' }).nextAttemptAt, 301_000)
  })

  it('jitters by up to 10%', () => {
    assert.equal(planRetry({ ...base, attempt: 1, retry: 'schedule', random: () => 0 }).nextAttemptAt, 55_000)
    assert.equal(planRetry({ ...base, attempt: 1, retry: 'schedule', random: () => 1 }).nextAttemptAt, 67_000)
  })

  it('waits at least the minimum of the retry class', () => {
    assert.equal(planRetry({ ...base, attempt: 1, retry: 'greylist' }).nextAttemptAt, 301_000)
    assert.equal(planRetry({ ...base, attempt: 1, retry: 'backoff' }).nextAttemptAt, 601_000)
  })

  it('gives up past the schedule or the maximum age', () => {
    assert.equal(planRetry({ ...base, attempt: 3, retry: 'schedule' }).nextAttemptAt, null)
    assert.equal(planRetry({ ...base, attempt: 1, retry: 'schedule', maxAgeMs: 30_000 }).nextAttemptAt, null)
    assert.equal(planRetry({ ...base, attempt: 1, retry: 'schedule', random: undefined }).nextAttemptAt !== null, true)
  })
})

describe('schedule parsing', () => {
  it('parses durations', () => {
    assert.equal(parseDuration('250ms'), 250)
    assert.equal(parseDuration('30'), 30_000)
    assert.equal(parseDuration('5m'), 300_000)
    assert.equal(parseDuration('2h'), 7_200_000)
    assert.equal(parseDuration('1d'), 86_400_000)
    assert.ok(Number.isNaN(parseDuration('soon')))
  })

  it('expands repeats', () => {
    assert.deepEqual(parseSchedule(['1m', '5m*2', ' 1h '], parseDuration), [60_000, 300_000, 300_000, 3_600_000])
    assert.throws(() => parseSchedule(['1m*0'], parseDuration), /bad retry schedule/)
    assert.throws(() => parseSchedule(['later'], parseDuration), /bad retry schedule/)
  })

  it('turns a temporary status into a permanent one for a failure DSN', () => {
    assert.equal(permanentStatus('4.4.1', '5.0.0'), '5.4.1')
    assert.equal(permanentStatus('5.1.1', '5.0.0'), '5.1.1')
    assert.equal(permanentStatus(undefined, '5.0.0'), '5.0.0')
  })
})
