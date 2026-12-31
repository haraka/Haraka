import assert from 'node:assert/strict'
import http from 'node:http'
import type net from 'node:net'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import {
  injected,
  installCorpusPlugin,
  installModule,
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
 * The v3 plugins that read the `rspamd` entry (karma's result_awards, haraka-plugin-dmarc-perl, and the reads of the
 * wildduck family and zilter), run unchanged beside the native check and beside v3's own haraka-plugin-rspamd, in the
 * same session against the same scripted Rspamd.
 */
let redis: Awaited<ReturnType<typeof redisServer>> | undefined
let rspamd: http.Server
let dmarc: http.Server
let dmarcPort = 0
const dmarcPosts: Record<string, unknown>[] = []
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

const symbol = (name: string, score: number, options?: string[]) => ({
  name,
  score,
  metric_score: score,
  description: `${name} description`,
  ...(options && { options }),
})
const spam = {
  action: 'add header',
  score: 12,
  required_score: 15,
  symbols: {
    BAYES_SPAM: symbol('BAYES_SPAM', 5),
    DMARC_POLICY_ALLOW: symbol('DMARC_POLICY_ALLOW', 0.5),
    R_DKIM_ALLOW: symbol('R_DKIM_ALLOW', -0.2, ['sender.test:s=sel']),
  },
}
const ham = {
  action: 'no action',
  score: -3,
  required_score: 15,
  symbols: {
    DMARC_POLICY_ALLOW: symbol('DMARC_POLICY_ALLOW', -0.5),
    R_SPF_ALLOW: symbol('R_SPF_ALLOW', -0.2, ['+ip4:8.8.4.4']),
  },
}
const empty = { action: 'no action', score: 0, required_score: 15 }

const MESSAGE = 'From: a@sender.test\r\nSubject: results\r\n\r\nbody'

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
  dmarc = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      dmarcPosts.push(JSON.parse(Buffer.concat(chunks).toString()))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result: 'none', disposition: 'none' }))
    })
  })
  await new Promise<void>((resolve) => dmarc.listen(0, '127.0.0.1', resolve))
  dmarcPort = (dmarc.address() as net.AddressInfo).port
  installV3Core()
  linkDependency('email-address-lib', '@haraka/email-address')
  installModule(
    'address-rfc2822',
    `const lib = require('email-address-lib')
exports.parse = (line) => lib.parse(line).map(lib.asLegacy)`,
  )
  installCorpusPlugin('dmarc-perl')
  linkDependency('haraka-plugin-redis')
  linkDependency('haraka-plugin-karma')
  linkDependency('redis')
  linkDependency('@redis')
  installPlainPlugin('wildduck_reads', 'wildduck-reads.js')
  installPlainPlugin('zilter_reads', 'zilter-reads.js')
})
after(async () => {
  rspamd?.close()
  dmarc?.close()
  await redis?.stop()
  removeRoot()
})

/** One message scanned by `producer`; resolves with what karma and the wildduck reads made of its rspamd entry. */
let clients = 0

async function run(producer: 'v3' | 'native', scanned: object) {
  reply = scanned
  if (producer === 'v3') installCorpusPlugin('rspamd')
  const { server } = await serve({
    plugins: ['redis', 'karma', 'rspamd', 'dmarc-perl', 'wildduck_reads', 'zilter_reads'],
    files: {
      'redis.ini': `[server]\nhost=127.0.0.1\nport=${redis?.port}\n`,
      'karma.ini': karmaIni(redis?.port ?? 0),
      'dmarc-perl.ini': `[main]\nhost=127.0.0.1\nport=${dmarcPort}\n`,
      'rspamd.ini':
        producer === 'v3'
          ? `[main]\nhost=127.0.0.1\nport=${rspamdPort}\n`
          : `[main]\nurl=http://127.0.0.1:${rspamdPort}\n`,
    },
  })
  try {
    // each session its own address: karma keeps a reputation history per IP
    const ip = `8.8.8.${++clients}`
    const c = injected(server, ip)
    await c.read()
    await c.send('EHLO client.test')
    dmarcPosts.length = 0
    assert.match(await sendMessage(c, undefined, undefined, MESSAGE), /^250 /)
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
      zilter: message.txn.get('zilter_reads') as Record<string, unknown>,
      dmarcPost: dmarcPosts[0],
      ip,
      server,
    }
  } finally {
    await server.close()
  }
}

describe('rspamd entry: v3 consumers against the native check and against haraka-plugin-rspamd', {
  skip: noRedis,
}, () => {
  const scans = { spam, ham, empty }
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
    it(`${name}: the same entry keys, score, required_score and symbols map as haraka-plugin-rspamd`, () => {
      const [native, v3] = [seen.native[name].entry, seen.v3[name].entry]
      assert.equal(native.score, v3.score)
      assert.equal(native.required_score, v3.required_score)
      assert.deepEqual(native.symbols, v3.symbols)
      assert.deepEqual(native.symbols, scans[name].symbols)
      assert.equal('is_spam' in native, false)
      assert.equal('is_spam' in v3, false)
    })

    it(`${name}: karma awards the same, for the score, is_spam and symbols awards alike`, () => {
      const [native, v3] = [seen.native[name], seen.v3[name]]
      assert.deepEqual(native.awards, v3.awards)
      assert.equal(native.score, v3.score)
      const scoreAwards = native.awards.filter((a) => ['232', '235', '236'].includes(a))
      assert.ok(scoreAwards.length > 0)
      assert.ok(!native.awards.includes('237'))
      assert.ok(!native.awards.includes('238'))
    })

    it(`${name}: the wildduck family and zilter read the same`, () => {
      const [native, v3] = [seen.native[name], seen.v3[name]]
      assert.equal(native.reads.spam_score, v3.reads.spam_score)
      assert.deepEqual(native.reads.spam_tests, v3.reads.spam_tests)
      assert.equal(native.reads.blacklisted, v3.reads.blacklisted)
      assert.equal(native.zilter.spam_score, v3.zilter.spam_score)
      assert.deepEqual(native.zilter.spam_symbols, v3.zilter.spam_symbols)
    })

    it(`${name}: haraka-plugin-dmarc-perl posts the same to its DMARC service`, () => {
      const [native, v3] = [seen.native[name].dmarcPost, seen.v3[name].dmarcPost]
      assert.ok(native)
      const { source_ip: a, ...nativeBody } = native
      const { source_ip: b, ...v3Body } = v3 ?? {}
      assert.equal(a, seen.native[name].ip)
      assert.equal(b, seen.v3[name].ip)
      assert.deepEqual(nativeBody, v3Body)
    })
  }

  it('the consumers see the symbols: the spam names, the blacklist, zilter its entries, dmarc-perl the DKIM and SPF results', () => {
    const native = seen.native
    assert.deepEqual(native.spam.reads.spam_tests, ['BAYES_SPAM', 'DMARC_POLICY_ALLOW', 'R_DKIM_ALLOW'])
    assert.equal(native.spam.reads.blacklisted, 'BAYES_SPAM')
    assert.equal(native.ham.reads.blacklisted, false)
    assert.deepEqual(native.spam.zilter.spam_symbols, [
      { name: 'BAYES_SPAM', score: 5, metric_score: 5 },
      { name: 'DMARC_POLICY_ALLOW', score: 0.5, metric_score: 0.5 },
      { name: 'R_DKIM_ALLOW', score: -0.2, metric_score: -0.2 },
    ])
    assert.deepEqual(native.spam.dmarcPost?.dkim, [{ domain: 'sender.test', selector: 'rspamd', result: 'pass' }])
    assert.deepEqual(native.spam.dmarcPost?.spf, [])
    assert.deepEqual(native.ham.dmarcPost?.dkim, [])
    assert.deepEqual(native.ham.dmarcPost?.spf, [{ result: 'Pass', domain: 'sender.test' }])
  })

  it('a reply without symbols stores an empty map, as haraka-plugin-rspamd does', () => {
    for (const producer of [seen.native, seen.v3]) {
      assert.deepEqual(producer.empty.entry.symbols, {})
      assert.deepEqual(producer.empty.zilter.spam_symbols, [])
      assert.deepEqual(producer.empty.reads.spam_tests, [])
    }
  })

  it('the one difference that remains: action keeps its underscores', () => {
    assert.equal(seen.v3.spam.reads.spam_action, 'add header')
    assert.equal(seen.native.spam.reads.spam_action, 'add_header')
  })
})
