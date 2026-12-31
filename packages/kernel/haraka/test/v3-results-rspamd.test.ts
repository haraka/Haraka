import assert from 'node:assert/strict'
import http from 'node:http'
import type net from 'node:net'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import {
  injected,
  installCorpusPlugin,
  installPlainPlugin,
  installV3Core,
  linkDependency,
  noRedis,
  redisServer,
  removeRoot,
  sendMessage,
  serve,
  taken,
} from './v3-results-support.ts'

/**
 * The v3 plugins that read the `rspamd` entry (karma's result_awards, the wildduck family's score, action and symbol
 * reads), run unchanged beside the native check and beside v3's own haraka-plugin-rspamd, in the same session against
 * the same scripted Rspamd.
 */
let redis: Awaited<ReturnType<typeof redisServer>> | undefined
let rspamd: http.Server
let reply: object = {}
let rspamdPort = 0

const karmaIni = (redisPort: number) => `[redis]
host=127.0.0.1
port=${redisPort}

[result_awards]
230 = rspamd | action | match | reject | -2
232 = rspamd | score | lt | 0 | 1
235 = rspamd | score | gt | 6 | -1
236 = rspamd | score | gt | 10 | -1
237 = rspamd | is_spam | equals | true | -2 | rspamd detected as spam
238 = rspamd | symbols | match | DMARC_POLICY_ALLOW | 1 | DMARC policy allow
999 = sentinel | fail | equals | done | 0
`

const spam = {
  action: 'add header',
  score: 12,
  required_score: 15,
  symbols: {
    BAYES_SPAM: { name: 'BAYES_SPAM', score: 5 },
    DMARC_POLICY_ALLOW: { name: 'DMARC_POLICY_ALLOW', score: 0.5 },
  },
}
const ham = {
  action: 'no action',
  score: -3,
  required_score: 15,
  symbols: { DMARC_POLICY_ALLOW: { name: 'DMARC_POLICY_ALLOW', score: -0.5 } },
}

before(async () => {
  if (noRedis) return
  redis = await redisServer()
  rspamd = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply))
    })
  })
  await new Promise<void>((resolve) => rspamd.listen(0, '127.0.0.1', resolve))
  rspamdPort = (rspamd.address() as net.AddressInfo).port
  installV3Core()
  linkDependency('haraka-plugin-redis')
  linkDependency('haraka-plugin-karma')
  linkDependency('redis')
  linkDependency('@redis')
  installPlainPlugin('wildduck_reads', 'wildduck-reads.js')
})
after(async () => {
  rspamd?.close()
  await redis?.stop()
  removeRoot()
})

/** One message scanned by `producer`; resolves with what karma and the wildduck reads made of its rspamd entry. */
async function run(producer: 'v3' | 'native', scanned: object) {
  reply = scanned
  if (producer === 'v3') installCorpusPlugin('rspamd')
  const { server } = await serve({
    plugins: ['redis', 'karma', 'rspamd', 'wildduck_reads'],
    files: {
      'redis.ini': `[server]\nhost=127.0.0.1\nport=${redis?.port}\n`,
      'karma.ini': karmaIni(redis?.port ?? 0),
      'rspamd.ini':
        producer === 'v3'
          ? `[main]\nhost=127.0.0.1\nport=${rspamdPort}\n`
          : `[main]\nurl=http://127.0.0.1:${rspamdPort}\n`,
    },
  })
  try {
    const c = injected(server)
    await c.read()
    await c.send('EHLO client.test')
    assert.match(await sendMessage(c), /^250 /)
    await c.send('QUIT')
    const message = taken[0]
    assert.ok(message)
    const karma = await waitFor(() => {
      const k = message.session.get('karma')
      return (k?.awards as string[] | undefined)?.includes('999') && k
    }, 'karma to see the last result')
    return {
      entry: message.txn.get('rspamd') as Record<string, unknown>,
      awards: [...(karma.awards as string[])].filter((a) => a !== '999').sort(),
      score: karma.score,
      reads: message.txn.get('wildduck_reads') as Record<string, unknown>,
      server,
    }
  } finally {
    await server.close()
  }
}

describe('rspamd entry: v3 consumers against the native check and against haraka-plugin-rspamd', {
  skip: noRedis,
}, () => {
  const scans = { spam, ham }
  const seen = {} as Record<'native' | 'v3', Record<keyof typeof scans, Awaited<ReturnType<typeof run>>>>
  before(async () => {
    // Node caches a package it resolved, so the v3 package is installed after the native runs
    for (const producer of ['native', 'v3'] as const) {
      seen[producer] = {} as (typeof seen)['native']
      for (const [name, scanned] of Object.entries(scans)) {
        seen[producer][name as keyof typeof scans] = await run(producer, scanned)
      }
    }
  })

  for (const name of ['spam', 'ham'] as const) {
    it(`${name}: the same score and required_score, and the same karma awards for them`, () => {
      const [native, v3] = [seen.native[name], seen.v3[name]]
      assert.equal(native.entry.score, v3.entry.score)
      assert.equal(native.entry.required_score, v3.entry.required_score)
      const scoreAwards = (r: { awards: string[] }) => r.awards.filter((a) => ['232', '235', '236'].includes(a))
      assert.deepEqual(scoreAwards(native), scoreAwards(v3))
      assert.ok(scoreAwards(native).length > 0)
    })

    it(`${name}: the wildduck family reads the same score`, () => {
      assert.equal(seen.native[name].reads.spam_score, seen.v3[name].reads.spam_score)
    })
  }

  it('is_spam reaches karma: award 237 on spam, none on ham; haraka-plugin-rspamd 1.6.2 never wrote it', () => {
    assert.equal(seen.native.spam.entry.is_spam, true)
    assert.equal(seen.native.ham.entry.is_spam, false)
    assert.ok(seen.native.spam.awards.includes('237'))
    assert.ok(!seen.native.ham.awards.includes('237'))
    assert.equal(seen.v3.spam.entry.is_spam, undefined)
    assert.ok(!seen.v3.spam.awards.includes('237'))
  })

  it('differences that remain: symbols is a list, action keeps its underscores', () => {
    // karma's `symbols | match` reads names from a list; v3's map gave it the scores, so the award never fired
    assert.ok(seen.native.ham.awards.includes('238'))
    assert.ok(!seen.v3.ham.awards.includes('238'))
    // the wildduck family iterates a symbols map: it finds nothing in a list
    assert.deepEqual(seen.v3.spam.reads.spam_tests, ['BAYES_SPAM', 'DMARC_POLICY_ALLOW'])
    assert.deepEqual(seen.native.spam.reads.spam_tests, [])
    assert.equal(seen.v3.spam.reads.blacklisted, 'BAYES_SPAM')
    assert.equal(seen.native.spam.reads.blacklisted, false)
    assert.equal(seen.v3.spam.reads.spam_action, 'add header')
    assert.equal(seen.native.spam.reads.spam_action, 'add_header')
  })
})
