import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import type net from 'node:net'
import path from 'node:path'
import { ID_LENGTH, makeMessage, withMessageId } from '../../bench/smtpgen/message.ts'
import { mergeStats, newStats, percentile, summarise } from '../../bench/smtpgen/stats.ts'
import { runSession, type LoadOptions } from '../../bench/smtpgen/session.ts'
import { defaults, parseLoadArgs, runLoad } from '../../bench/smtpgen/generate.ts'
import { main } from '../../bench/smtpgen/cli.ts'
import { holdIdle } from '../../bench/smtpgen/idle.ts'
import { fakeSmtp, type FakeSmtpOptions } from '../support/fake-smtp.ts'
import { Sink, tmpDir } from '../support/tmp.ts'
import { closedPort } from '@haraka/testing'

const servers: net.Server[] = []
after(() => {
  for (const s of servers) s.close()
})
async function server(opt: FakeSmtpOptions = {}) {
  const f = await fakeSmtp(opt)
  servers.push(f.server)
  return f
}

const session = async (opt: Partial<LoadOptions>, port: number) => {
  const stats = newStats()
  await runSession({ ...defaults, msgs: 2, ...opt, port }, makeMessage(2048, 'x'), stats, performance.now() + 5000)
  return stats
}

describe('messages', () => {
  it('builds text up to 4 KiB and multipart with base64 above', () => {
    const small = makeMessage(2048, 'id1')
    assert.ok(small.length >= 2048 && small.length < 2200)
    assert.match(small.toString(), /Message-ID: <id1@example.net>/)
    const big = makeMessage(100_000)
    assert.match(big.toString(), /multipart\/mixed/)
    assert.ok(Math.abs(big.length - 100_000) < 2000, String(big.length))
    assert.equal(makeMessage(2048, 'a').toString(), makeMessage(2048, 'a').toString())
  })
})

describe('stats', () => {
  it('merges parts and summarises percentiles', () => {
    const a = { ...newStats(), msgs: 2, bytes: 4e6, elapsed: 2, txLat: [1, 2], errText: { ECONNRESET: 1 } }
    const b = { ...newStats(), msgs: 1, elapsed: 1, txLat: [3], errText: { ECONNRESET: 2 } }
    const s = summarise(mergeStats([a, b]))
    assert.equal(s.msgs, 3)
    assert.equal(s.msgs_per_s, 1.5)
    assert.equal(s.MB_per_s, 2)
    assert.deepEqual(s.errText, { ECONNRESET: 3 })
    assert.deepEqual(s.tx_ms, { n: 3, p50: 2, p90: 3, p99: 3, max: 3 })
    assert.equal(percentile([], 50), null)
    assert.equal(summarise(newStats()).msgs_per_s, 0)
  })
})

describe('SMTP session', () => {
  it('runs lockstep, pipelined, STARTTLS and SMTPS sessions', async () => {
    const plain = await server()
    for (const opt of [{}, { pipe: true }, { starttls: true }]) {
      const stats = await session(opt, plain.port)
      assert.equal(stats.msgs, 2, JSON.stringify(opt))
      assert.equal(stats.sessions, 1)
      assert.equal(stats.errors, 0)
    }
    assert.equal((await session({ starttls: true }, plain.port)).tlsLat.length, 1)
    const implicit = await server({ smtps: true })
    assert.equal((await session({ smtps: true }, implicit.port)).msgs, 2)
    assert.equal(plain.messages, 8)
  })

  it('records a bad reply at each step and quits', async () => {
    for (const reject of ['banner', 'ehlo', 'starttls', 'mail', 'rcpt', 'data', 'dot'] as const) {
      const f = await server({ reject })
      const stats = await session({ starttls: reject === 'starttls' }, f.port)
      assert.equal(stats.msgs, 0, reject)
      assert.equal(
        Object.values(stats.badReply).reduce((a, b) => a + b, 0),
        1,
        reject,
      )
    }
    const pipeReject = await server({ reject: 'mail' })
    const piped = await session({ pipe: true }, pipeReject.port)
    assert.ok(Object.keys(piped.badReply).some((k) => k.startsWith('550')))
  })

  it('counts connection errors and a server that hangs up', async () => {
    const refused = await session({}, await closedPort())
    assert.equal(refused.errors, 1)
    assert.deepEqual(refused.errText, { ECONNREFUSED: 1 })
    const hangup = await server({ hangUpOn: 'RCPT' })
    assert.equal((await session({}, hangup.port)).errors, 1)
  })

  it('stops at the deadline', async () => {
    const f = await server()
    const stats = newStats()
    // with no message cap only the deadline ends the session
    const msgs = Number.POSITIVE_INFINITY
    await runSession({ ...defaults, msgs, port: f.port }, makeMessage(100), stats, performance.now() + 50)
    assert.equal(stats.sessions, 1)
  })
})

describe('load generator', () => {
  it('parses key=value options', () => {
    assert.deepEqual(parseLoadArgs(['host=::1', 'port=25', 'pipe=1', 'starttls=true', 'smtps=0', 'out=x.json']), {
      ...defaults,
      host: '::1',
      port: 25,
      pipe: true,
      starttls: true,
      smtps: false,
      out: 'x.json',
    })
    assert.throws(() => parseLoadArgs(['bogus=1']), /unknown option bogus/)
  })

  it('runs in one process and over forked processes', async () => {
    const f = await server()
    const one = await runLoad({ ...defaults, port: f.port, conns: 2, msgs: 3, duration: 0.3 })
    assert.ok(one.msgs > 0)
    assert.equal(one.errors, 0)
    const two = await runLoad({ ...defaults, port: f.port, conns: 2, msgs: 3, duration: 0.3, procs: 2 })
    assert.ok(two.msgs > 0)
    assert.equal(two.opt.procs, 2)
  })

  it('gives each message its own Message-ID of the same width', () => {
    const msg = makeMessage(2048, 'a'.repeat(ID_LENGTH))
    const a = Buffer.concat(withMessageId(msg))
    const b = Buffer.concat(withMessageId(msg))
    assert.equal(a.length, msg.length)
    assert.notEqual(a.toString(), b.toString())
    assert.match(a.toString(), /^Message-ID: <0+[\w.]+@example\.net>\r$/m)
  })

  it('stops at an exact total over every process', async () => {
    const f = await server()
    const one = await runLoad({ ...defaults, port: f.port, conns: 3, msgs: 2, duration: 30, total: 7 })
    assert.equal(one.msgs, 7)
    const two = await runLoad({ ...defaults, port: f.port, conns: 4, msgs: 2, duration: 30, procs: 2, total: 5 })
    assert.equal(two.msgs, 5)
  })

  it('writes the JSON result from the CLI', async () => {
    const f = await server()
    const file = path.join(tmpDir('gen'), 'out.json')
    const out = new Sink()
    assert.equal(await main([`port=${f.port}`, 'conns=1', 'msgs=1', 'duration=0.2', `out=${file}`], out), 0)
    assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).msgs > 0)
    assert.match(out.text, /"msgs_per_s"/)
  })

  it('holds idle sessions after EHLO and counts failures', async () => {
    const f = await server()
    let seen = 0
    const held = await holdIdle(f.port, 120, async (r) => {
      seen = r.ready
    })
    assert.deepEqual(held, { ready: 120, failed: 0 })
    assert.equal(seen, 120)
    assert.deepEqual(await holdIdle(await closedPort(), 2, async () => {}), { ready: 0, failed: 2 })
  })
})
