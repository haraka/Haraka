import assert from 'node:assert/strict'
import dnsPromises from 'node:dns/promises'
import fs from 'node:fs'
import path from 'node:path'
import { waitFor } from '@haraka/testing'
import * as tlds from '@haraka/tld'
import { dnsServiceRef } from '#core'
import { zoneResolver } from '../../../../../../conformance/outbound/fake-dns.ts'
import { createServer } from '../../../src/create-server.ts'
import { definePlugin } from '../../../src/define.ts'
import { spfCheck } from '../../../src/mailauth/index.ts'
import { createRedisClient } from '../../../src/redis/index.ts'
import { GOOD_IP, type Observed, scenarios, zone } from './scenarios.ts'

/**
 * Runs the scenarios against one producer of the `spf` results (`native`, or `v3` for haraka-plugin-spf) with the
 * unmodified v3 plugins karma, known-senders and headers, and prints what they ended up with as JSON. A v3 plugin
 * keeps module state (its redis client) for the life of a process, so each producer runs in a process of its own.
 */

/** haraka-plugin-spf resolves through node:dns/promises; the native check reads the same zone through the DNS service. */
function serveZone(): void {
  const entry = (name: string) => (zone as Record<string, { TXT?: string[]; fail?: object }>)[name.toLowerCase()]
  const failure = (code: string) => Object.assign(new Error(code), { code })
  dnsPromises.resolveTxt = (async (name: string) => {
    const e = entry(name)
    if (e === undefined) throw failure('ENOTFOUND')
    if (e.fail) throw failure('ESERVFAIL')
    return (e.TXT ?? []).map((t) => [t])
  }) as never
  dnsPromises.resolve = (async () => {
    throw failure('ENOTFOUND')
  }) as never
}

const keep = (entry: Record<string, unknown> | undefined, keys: string[]) =>
  entry && Object.fromEntries(keys.flatMap((k) => (k in entry ? [[k, entry[k]]] : [])))

type Results = { get(plugin: string): Record<string, unknown> | undefined }

/** karma awards 001 and 002 for a geoip distance over 8000 */
const SENTINEL_AWARD = '002'

async function run(variant: 'native' | 'v3'): Promise<[string, Observed][]> {
  const port = Number(process.env.SPF_CONSUMERS_REDIS_PORT)
  const password = process.env.SPF_CONSUMERS_REDIS_PASSWORD as string
  // inside the repository, so the v3 plugins find their dependencies in its node_modules
  const work = path.join(import.meta.dirname, '..', '..', '..', '..', '..', '..', '.work')
  fs.mkdirSync(work, { recursive: true })
  const root = fs.mkdtempSync(path.join(work, `spf-consumers-${variant}-`))
  // an install that depends on haraka-plugin-spf gets it instead of the built-in `spf`
  const dependencies = variant === 'v3' ? { 'haraka-plugin-spf': '*' } : {}
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'install', private: true, dependencies }))
  const dir = path.join(root, 'config')
  fs.mkdirSync(dir)
  const files: Record<string, string> = {
    plugins: 'no-ptr\nredis\nspf\nkarma\nknown-senders\nheaders\ngeoip\ncapture\n',
    'smtp.ini': '[main]\nhost_list=rcpt.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
    'http.ini': '[main]\nenabled=false\n',
    'log.ini': '[main]\nlevel=emerg\n',
    'redis.ini': `[server]\nhost=127.0.0.1\nport=${port}\n[pubsub]\nhost=127.0.0.1\nport=${port}\n[opts]\npassword=${password}\n`,
    'headers.ini': '[check]\nfrom_phish=true\n[phish_targets]\npaypal=paypal.com\n',
  }
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text)
  process.env.HARAKA = root

  const queued: { txn: Record<string, Record<string, unknown> | undefined>; session: Results }[] = []
  const capture = definePlugin({
    name: 'capture',
    hooks: {
      queue(ctx) {
        const txn = (plugin: string) =>
          structuredClone(ctx.txn.results.get(plugin)) as Record<string, unknown> | undefined
        queued.push({
          txn: { spf: txn('spf'), 'known-senders': txn('known-senders'), headers: txn('headers') },
          session: ctx.session.results as Results,
        })
        return { id: 'test' }
      },
    },
  })
  // the sentinel's result is published after the spf one on the same connection, so karma has handled spf by then
  const sentinel = definePlugin({
    name: 'geoip',
    hooks: {
      queue(ctx) {
        ctx.results.add({ distance: 9000 })
      },
    },
  })
  // the host resolver would ask the network for the PTR of the client address
  const noPtr = definePlugin({ name: 'no-ptr', hooks: { lookup_rdns: () => 'NXDOMAIN' } })
  const redis = createRedisClient({ host: '127.0.0.1', port, password })
  const server = await createServer({
    config: { dir },
    plugins: variant === 'native' ? [spfCheck, noPtr, sentinel, capture] : [noPtr, sentinel, capture],
    services: [{ ref: dnsServiceRef as never, impl: zoneResolver(zone) }],
  } as never)
  const observed: [string, Observed][] = []
  try {
    await tlds.ready
    for (const s of scenarios) {
      await redis.command(['FLUSHALL'])
      for (const d of Object.keys(zone).concat('nospf.com')) await redis.command(['HSET', 'rcpt.com', d, '3'])
      queued.length = 0
      const conn = server.inject('mx', { ip: s.ip ?? GOOD_IP, port: 4321 })
      const reply = async () =>
        Buffer.from(await conn.read())
          .toString()
          .trim()
      await reply()
      for (const line of [
        `EHLO ${s.helo ?? 'client.test'}`,
        `MAIL FROM:<${s.from}>`,
        'RCPT TO:<ann@rcpt.com>',
        'DATA',
      ]) {
        conn.write(`${line}\r\n`)
        await reply()
      }
      const from = s.headerFrom ?? `Bob <${s.from || 'bob@sender.com'}>`
      conn.write(`From: ${from}\r\nTo: ann@rcpt.com\r\nSubject: x\r\n\r\nhi\r\n.\r\n`)
      assert.match(await reply(), /^250 /, s.name)
      const { txn, session } = queued[0] as (typeof queued)[number]
      const karma = () => session.get('karma')
      await waitFor(
        () => (karma()?.awards as string[] | undefined)?.includes(SENTINEL_AWARD),
        'the karma award of the sentinel',
      )
      const k = karma() as { score: unknown; awards: string[] }
      const headers = txn.headers as { pass: string[]; fail: string[] }
      observed.push([
        s.name,
        {
          spf: keep(txn.spf, ['mfrom', 'domain', 'scope', 'result', 'pass']),
          sessionSpf: keep(session.get('spf'), ['scope', 'result', 'domain', 'pass']),
          karma: { score: k.score, awards: [...k.awards].sort() },
          knownSenders: keep(txn['known-senders'], ['sender', 'auth', 'pass', 'count']),
          phish: headers.fail.some((f) => f.startsWith('from_phish'))
            ? 'fail'
            : headers.pass.includes('from_phish')
              ? 'pass'
              : undefined,
        },
      ])
      await conn.end()
    }
  } finally {
    await server.close()
    await redis.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
  return observed
}

const variant = process.argv[2]
if (variant !== 'native' && variant !== 'v3') throw new Error('usage: run.ts native|v3')
serveZone()
process.stdout.write(JSON.stringify(await run(variant)))
process.exit(0)
