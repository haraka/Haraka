import assert from 'node:assert/strict'
import { Resolver } from 'node:dns/promises'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { compileShaping, parseDuration } from '@haraka/outbound'
import { parse as parseToml } from 'smol-toml'
import * as analyse from '../../bench/bulk/analyse.ts'
import * as inject from '../../bench/bulk/inject.ts'
import {
  type BulkIsp,
  type IspStats,
  main as ispMain,
  type Second,
  type SiteStats,
  startBulkIsp,
} from '../../bench/bulk/isp.ts'
import * as profile from '../../bench/bulk/profile.ts'
import { Sink, tmpDir } from '../support/tmp.ts'

/** One SMTP session: each line after the previous final reply; resolves the replies after EHLO's (code and enhanced code). */
function smtp(port: number, lines: readonly string[], hold?: Promise<void>): Promise<string[]> {
  const script = [...lines]
  const replies: string[] = []
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1')
    let buf = ''
    s.on('data', async (d) => {
      buf += d
      for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (line[3] === '-') continue
        replies.push(line.split(' ').slice(0, 2).join(' '))
        if (replies.length === 2 && hold) await hold
        const next = script.shift()
        if (next === undefined) s.end()
        else s.write(`${next}\r\n`)
      }
    })
    s.on('close', () => resolve(replies.slice(2)))
    s.on('error', reject)
  })
}
const tx = (...rcpts: string[]) => [
  'EHLO t',
  'MAIL FROM:<a@sender.example>',
  ...rcpts.map((r) => `RCPT TO:<${r}>`),
  'DATA',
  'Subject: x\r\n\r\nhi\r\n.',
  'QUIT',
]

describe('bench/bulk profile', () => {
  it('spreads recipients over the sites, then over each site’s domains', () => {
    const s = profile.scenario('campaign-open')
    assert.deepEqual(
      [0, 1, 2, 3].map((i) => profile.recipient(s, i)),
      ['u0@d0.gmail.example', 'u1@d0.outlook.example', 'u2@d0.yahoo.example', 'u3@d1.gmail.example'],
    )
    assert.equal(profile.recipient(profile.scenario('reaction-throttle'), 21), 'u21@d1.gmail.example')
    assert.equal(profile.scenario('deferred', 10).recipients, 10)
    assert.throws(() => profile.scenario('nope'), /unknown scenario nope/)
    assert.throws(() => profile.recipient({ ...s, sites: ['nope'] }, 0), /unknown site nope/)
  })

  it('writes a v4 install whose shaping rules and retry schedule v4 accepts', () => {
    const s = profile.scenario('campaign-shaped')
    const files = profile.v4Files(s, { bind: '0.0.0.0', httpPort: 8080, nodes: 'cpus', token: 't' })
    const shaping = compileShaping([JSON.parse(files['config/shaping.json'] as string)])
    const gmail = shaping.sites.find((x) => x.name === 'gmail')
    assert.deepEqual(gmail?.limits.maxMessageRate, { count: 300, perMs: 1000 })
    assert.equal(shaping.default.limits.maxConnections, 20)
    assert.deepEqual(gmail?.automation[0]?.set, { maxMessageRate: { count: 120, perMs: 1000 } })
    assert.match(files['config/outbound.ini'] as string, /schedule = 10s\*100/)
    assert.equal(parseDuration(s.retry), 10_000)
    assert.match(files['config/queue.ini'] as string, /store = sqlite/)
    assert.match(
      files['config/bulk-inject.ini'] as string,
      /secret_sha256 = e3b98a4da31a127d4bde6e43033f66ba274cab0eb7eb1c70ec41402bf6273dd8/,
    )
    const pg = profile.v4Files(profile.scenario('reaction-suspend'), {
      bind: '127.0.0.1',
      httpPort: 1,
      nodes: '0',
      token: 't',
      postgres: 'postgres://h/db',
    })
    assert.match(pg['config/queue.ini'] as string, /store = postgres\n.*\n\[postgres\]\nurl = postgres:\/\/h\/db/)
    const open = compileShaping([JSON.parse(pg['config/shaping.json'] as string)])
    assert.equal(open.sites[0]?.automation[0]?.action, 'suspend')
    assert.equal(pg['config/bulk-events.ini'], undefined)
  })

  it('turns on event export to a file or a webhook', () => {
    const o = { bind: '0.0.0.0', httpPort: 8080, nodes: 'cpus', token: 't' }
    const file = profile.v4Files(profile.scenario('campaign-open'), { ...o, events: { sink: 'file' } })
    assert.equal(file['config/services'], 'outbound\nbulk-inject\nbulk-events\n')
    assert.match(file['config/bulk-events.ini'] as string, /\[file\]\npath = data\/events.ndjson/)
    const hook = profile.v4Files(profile.scenario('campaign-open'), {
      ...o,
      events: { sink: 'webhook', url: 'https://bench.test:2602/events', allow: '10.0.0.5/32' },
    })
    assert.match(
      hook['config/bulk-events.ini'] as string,
      /url = https:\/\/bench.test:2602\/events\nallow = 10.0.0.5\/32/,
    )
  })

  it('writes the same limits as KumoMTA shaping.toml', () => {
    const toml = (name: string) => JSON.parse(JSON.stringify(parseToml(profile.kumoShaping(profile.scenario(name)))))
    const shaped = toml('campaign-shaped')
    assert.equal(shaped.default.connection_limit, 20)
    assert.deepEqual(shaped.default.prohibited_hosts, [])
    assert.equal(shaped['d0.gmail.example'].max_message_rate, '300/s')
    assert.deepEqual(shaped['d0.yahoo.example'].automation[0], {
      regex: '4\\.7\\.28',
      action: { SetConfig: { name: 'max_message_rate', value: '120/s' } },
      trigger: { Threshold: '3/min' },
      duration: '30s',
    })
    assert.equal(toml('reaction-suspend')['d0.gmail.example'].automation[0].action, 'Suspend')
    assert.equal(toml('campaign-open')['d0.gmail.example'].max_message_rate, undefined)
  })

  it('CLI: v4, kumo, json', () => {
    const dir = tmpDir('bulk-profile')
    profile.main(['v4', dir, 'campaign-open', '--nodes', '2', '--postgres', 'postgres://x/y', '--events', 'file'])
    assert.match(fs.readFileSync(path.join(dir, 'config/smtp.ini'), 'utf8'), /nodes = 2/)
    assert.match(fs.readFileSync(path.join(dir, 'config/bulk-events.ini'), 'utf8'), /\[file\]/)
    profile.main([
      'v4',
      dir,
      'campaign-open',
      '--events',
      'webhook',
      '--events-url',
      'https://h/',
      '--events-allow',
      '1.2.3.4/32',
    ])
    assert.match(fs.readFileSync(path.join(dir, 'config/bulk-events.ini'), 'utf8'), /allow = 1.2.3.4\/32/)
    profile.main(['kumo', dir, 'deferred'])
    assert.match(fs.readFileSync(path.join(dir, 'shaping.toml'), 'utf8'), /connection_limit = 20/)
    const out = new Sink()
    profile.main(['json', 'deferred', '--recipients', '5'], out)
    assert.equal(JSON.parse(out.text).recipients, 5)
    assert.throws(() => profile.main(['nope']), /usage/)
  })
})

describe('bench/bulk ISP', () => {
  let isp: BulkIsp
  let clock = 1_000_000
  before(async () => {
    isp = await startBulkIsp({ addresses: {}, dnsHost: '127.0.0.1', controlHost: '127.0.0.1', now: () => clock })
  })
  after(() => isp.close())
  const port = (site: string) => isp.sink.sites.get(site)?.port as number
  const control = (p = '', init?: RequestInit) => fetch(`http://127.0.0.1:${isp.controlPort}/${p}`, init)
  const post = async (p: string, body = '') => (await control(p, { method: 'POST', body })).json() as Promise<IspStats>

  it('serves the sites’ MX and address records', async () => {
    const r = new Resolver()
    r.setServers([`127.0.0.1:${isp.dns.port}`])
    assert.deepEqual(
      (await r.resolveMx('d3.gmail.example')).map(({ exchange, priority }) => ({ exchange, priority })),
      [
        { exchange: 'mx1.gmail.example', priority: 10 },
        { exchange: 'mx2.gmail.example', priority: 11 },
      ],
    )
    assert.deepEqual(await r.resolve4('mx.outlook.example'), ['127.0.0.1'])
  })

  it('accepts, counts duplicates and seconds, and resets', async () => {
    await post('reset')
    assert.deepEqual(await smtp(port('gmail'), tx('a@d0.gmail.example', 'b@d0.gmail.example')), [
      '250 2.1.0',
      '250 2.1.5',
      '250 2.1.5',
      '354 go',
      '250 2.0.0',
      '221 2.0.0',
    ])
    clock += 1500
    await smtp(port('gmail'), tx('a@d0.gmail.example'))
    const s = (await (await control()).json()) as IspStats
    assert.equal(s.count, 3)
    assert.equal(s.sites.gmail?.duplicates, 1)
    assert.equal(s.sites.gmail?.connections, 2)
    assert.deepEqual(
      s.sites.gmail?.series.map((x) => x.slice(0, 4)),
      [
        [0, 2, 0, 0],
        [1, 1, 0, 0],
      ],
    )
    assert.equal(s.first, 1_000_000)
    assert.equal((await post('reset')).count, 0)
  })

  it('defers a share of recipients once, or every one', async () => {
    await post('limits', JSON.stringify({ site: 'yahoo', deferPct: 100 }))
    assert.deepEqual((await smtp(port('yahoo'), tx('x@d0.yahoo.example'))).slice(1, 3), ['451 4.3.0', '503 5.5.1'])
    assert.equal((await smtp(port('yahoo'), tx('x@d0.yahoo.example')))[1], '250 2.1.5')
    await post('limits', JSON.stringify({ site: 'yahoo', deferPct: 0, deferAll: true }))
    assert.equal((await smtp(port('yahoo'), tx('x@d0.yahoo.example')))[1], '451 4.3.0')
    const s = await post('limits', JSON.stringify({ site: 'yahoo', deferAll: false }))
    assert.equal(s.sites.yahoo?.deferred, 2)
    assert.equal(s.changes.length, 3)
  })

  it('refuses past its rate, and past its connections', async () => {
    await post('limits', JSON.stringify({ rate: 1, connections: 1 }))
    await post('reset')
    const r = await smtp(port('outlook'), tx('a@d0.outlook.example', 'b@d0.outlook.example'))
    assert.deepEqual(r.slice(1, 3), ['250 2.1.5', '421 4.7.28'])
    let release = () => {}
    const held = smtp(port('outlook'), ['EHLO t', 'QUIT'], new Promise((r) => (release = r)))
    await new Promise((r) => setTimeout(r, 50))
    assert.equal((await smtp(port('outlook'), tx('c@d0.outlook.example')))[0], '421 4.7.0')
    release()
    await held
    const s = await post('limits', JSON.stringify({ rate: 0, connections: 0 }))
    assert.equal(s.sites.outlook?.refusedRate, 1)
    assert.equal(s.sites.outlook?.refusedConnections, 1)
    assert.equal(s.sites.outlook?.peak, 2)
  })

  it('control: a bad body is 400, another method 405', async () => {
    assert.equal((await control('limits', { method: 'POST', body: '{' })).status, 400)
    assert.equal((await control('', { method: 'PUT' })).status, 405)
  })

  it('CLI: a webhook counting event lines, a host record, and its ports', async () => {
    const out = new Sink()
    const fixtures = path.join(import.meta.dirname, '../../conformance/outbound/fixtures')
    const cli = await ispMain(
      [
        ...['--sites', 'gmail=127.0.0.1', '--smtp-port', '0', '--dns-port', '0'],
        ...['--control-host', '127.0.0.1', '--control-port', '0', '--events-port', '0'],
        ...['--tls-cert', path.join(fixtures, 'mx.pem'), '--tls-key', path.join(fixtures, 'mx.key')],
        ...['--host-record', 'bench.test=127.0.0.9'],
      ],
      out,
    )
    try {
      const ready = JSON.parse(out.text)
      assert.equal(ready.control, cli.controlPort)
      assert.equal(Object.keys(ready.ports).length, 3)
      const r = new Resolver()
      r.setServers([`127.0.0.1:${ready.dns}`])
      assert.deepEqual(await r.resolve4('bench.test'), ['127.0.0.9'])
      const status = await new Promise<number>((resolve, reject) => {
        const req = https.request(
          { host: '127.0.0.1', port: ready.events, method: 'POST', path: '/events', rejectUnauthorized: false },
          (res) => resolve(res.statusCode as number),
        )
        req.on('error', reject)
        req.end('{"a":1}\n{"a":2}\n')
      })
      assert.equal(status, 204)
      assert.deepEqual(cli.stats().events, { batches: 1, lines: 2 })
      cli.reset()
      assert.deepEqual(cli.stats().events, { batches: 0, lines: 0 })
    } finally {
      await cli.close()
    }
  })
})

describe('bench/bulk inject', () => {
  interface Body {
    readonly recipients: { readonly email: string }[]
    readonly content: Record<string, unknown>
  }
  const seen: { url: string; auth: string | undefined; body: Body }[] = []
  let fail: number[] = []
  let server: http.Server
  let url: string
  before(async () => {
    server = http.createServer(async (req, res) => {
      let body = ''
      for await (const c of req) body += c
      const status = fail.shift() ?? 200
      if (status !== 200) return void res.writeHead(status).end('no')
      const b = JSON.parse(body) as Body
      seen.push({ url: req.url as string, auth: req.headers.authorization, body: b })
      const n = b.recipients.length
      // the first batch answers last, so concurrent batches' counts overlap
      if (b.recipients[0]?.email.startsWith('u0@')) await new Promise((r) => setTimeout(r, 50))
      // u3, u4 and u12 are refused inside a 200 answer
      const no = b.recipients.filter((r) => /^u(3|4|12)@/.test(r.email)).length
      res.writeHead(200).end(
        JSON.stringify(
          req.url?.includes('inject/v1')
            ? { success_count: n - no, errors: no ? ['bad recipient'] : [] }
            : {
                queued: n - no,
                recipients: b.recipients.map((r) =>
                  /^u4@/.test(r.email)
                    ? { status: 'failed', error: 'queue busy' }
                    : /^u3@/.test(r.email)
                      ? { status: 'suppressed', reason: 'bounce' }
                      : { status: 'queued' },
                ),
              },
        ),
      )
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
  })
  after(() => new Promise((r) => server.close(r)))

  it('sends v4 batches with the token, retrying 429 and 503', async () => {
    seen.length = 0
    fail = [429, 503]
    const r = await inject.inject({
      server: 'v4',
      url: `${url}/api/v1/inject`,
      token: 'tok',
      scenario: profile.scenario('campaign-open', 5),
      batch: 2,
      concurrency: 2,
    })
    assert.equal(r.queued, 3)
    assert.equal(r.refused, 2)
    assert.deepEqual(r.refusals.toSorted(), ['failed: queue busy', 'suppressed: bounce'])
    assert.equal(r.retries, 2)
    assert.deepEqual(r.errors, [])
    assert.equal(seen[0]?.auth, 'Bearer tok')
    const all = seen.flatMap((s) => s.body.recipients)
    assert.equal(all.length, 5)
    assert.deepEqual(
      all.find((x) => x.email === 'u0@d0.gmail.example'),
      {
        email: 'u0@d0.gmail.example',
        substitutions: { name: 'u0' },
      },
    )
    assert.equal(seen[0]?.body.content.subject, inject.SUBJECT)
  })

  it('sends KumoMTA batches; failures are recorded', async () => {
    seen.length = 0
    fail = [500]
    const out = new Sink()
    const r = await inject.main(
      [
        '--server',
        'kumomta',
        '--url',
        `${url}/api/inject/v1`,
        '--scenario',
        'deferred',
        '--recipients',
        '4',
        '--from',
        '10',
        '--count',
        '3',
        '--batch',
        '1',
        '--concurrency',
        '1',
      ],
      out,
    )
    assert.deepEqual(JSON.parse(out.text).queued, 1)
    assert.deepEqual(r.errors, ['500 no'])
    assert.deepEqual(r.refusals, ['failed: bad recipient'])
    assert.deepEqual(seen[0]?.body.recipients, [{ email: 'u11@d5.outlook.example', name: 'u11' }])
    assert.equal(seen[0]?.body.content.text_body, inject.TEXT)
    assert.equal(seen[0]?.auth, undefined)
    const down = await inject.inject({
      server: 'v4',
      url: 'http://127.0.0.1:1/',
      scenario: profile.scenario('deferred', 1),
      batch: 1,
      concurrency: 1,
    })
    assert.equal(down.errors.length, 1)
    assert.equal(inject.queued('v4', {}), 0)
    seen.length = 0
    const cli = await inject.main(
      ['--url', `${url}/api/v1/inject`, '--token', 't', '--scenario', 'campaign-open', '--count', '1'],
      new Sink(),
    )
    assert.equal(cli.queued, 1)
    assert.equal(seen[0]?.auth, 'Bearer t')
  })
})

const sec = (s: number, accepted: number, refused = 0, deferred = 0): Second => [s, accepted, refused, deferred, 1]

function stats(series: Second[], o: Partial<IspStats> = {}): IspStats {
  const site = {
    limits: { rate: 0, connections: 0, deferPct: 0, deferAll: false },
    accepted: 0,
    refusedRate: 2,
    refusedConnections: 1,
    deferred: 4,
    duplicates: 0,
    connections: 5,
    peak: 10,
    first: 0,
    last: 0,
    series,
  }
  const base = { reset: 0, now: 0, count: 100, first: 1000, last: 11_000, sites: { gmail: site } }
  return { ...base, events: { batches: 0, lines: 0 }, changes: [], ...o }
}

describe('bench/bulk analyse', () => {
  it('campaign: drain, rates against the configured one, connection peak', () => {
    const s = { ...profile.scenario('campaign-shaped'), sites: ['gmail', 'outlook'] }
    const inject = { recipients: 100, queued: 100, start: 1000, per_s: 50 }
    const m = analyse.campaign(stats([sec(0, 10), sec(1, 300), sec(2, 330, 10, 20), sec(3, 290), sec(4, 5)]), s, inject)
    assert.deepEqual(m.problems, [])
    assert.equal(m.inject_msgs_per_s, 50)
    assert.equal(m.drain_s, 10)
    assert.equal(m.delivered_msgs_per_s, 10)
    assert.equal(m.refused_421, 3)
    assert.equal(m.deferred_451, 4)
    assert.equal(m.rate_max_ratio, 1.2)
    assert.equal(m.rate_p95_ratio, 1.2)
    assert.equal(m.conn_peak_ratio, 0.5)
    const brief = analyse.campaign(stats([sec(0, 3), sec(1, 2)]), s, inject)
    assert.equal(brief.rate_max_ratio, 0)
    const none = analyse.campaign(stats([], { last: null }), profile.scenario('campaign-open'), { ...inject, start: 0 })
    assert.equal(none.delivered_msgs_per_s, 0)
    assert.equal(none.rate_max_ratio, undefined)
  })

  it('exactly once: every recipient queued, each arrived once', () => {
    const twice = stats([])
    const dup = { ...twice, sites: { gmail: { ...(twice.sites.gmail as SiteStats), duplicates: 2 } } }
    assert.deepEqual(analyse.exactlyOnce(stats([]), { recipients: 100, queued: 100 }), [])
    assert.deepEqual(analyse.exactlyOnce(dup, { recipients: 100, queued: 100 }), [
      '2 deliveries of recipients that had already arrived',
      '98 recipients arrived, 100 were queued',
    ])
    assert.deepEqual(analyse.exactlyOnce(stats([]), { recipients: 101, queued: 99 }), [
      '2 of 101 recipients not queued',
      '100 recipients arrived, 99 were queued',
    ])
  })

  it('reaction: rate before, time to back off, refusals, time to recover', () => {
    const s = profile.scenario('reaction-throttle')
    const series = [
      ...Array.from({ length: 10 }, (_, k) => sec(k, 600)),
      sec(10, 300, 300),
      sec(11, 100, 200),
      sec(12, 120),
      sec(13, 120),
      sec(14, 130),
      sec(20, 600),
    ]
    const changes = [
      { at: 10_000, change: { rate: 150 } },
      { at: 16_000, change: { rate: 720 } },
    ]
    const m = analyse.reaction(stats(series, { changes }), s)
    assert.deepEqual(m, {
      pre_msgs_per_s: 600,
      reaction_s: 2,
      refused_421: 500,
      during_msgs_per_s: 770 / 6,
      recovery_s: 4,
      duplicates: 0,
      problems: [],
    })
    const busy = [...series.slice(0, 10), ...Array.from({ length: 8 }, (_, k) => sec(10 + k, 300, 300))]
    const never = analyse.reaction(stats(busy, { changes }), s)
    assert.equal(never.reaction_s, null)
    assert.equal(never.recovery_s, null)
    assert.throws(() => analyse.reaction(stats([]), s), /no event/)
    const base = stats(series, { changes })
    const twice = { ...base, sites: { gmail: { ...(base.sites.gmail as SiteStats), duplicates: 1 } } }
    assert.deepEqual(analyse.reaction(twice, s).problems, ['1 deliveries of recipients that had already arrived'])
    assert.equal(analyse.busySeconds([]).length, 0)
  })

  it('CLI: campaign, reaction and summary', () => {
    const dir = tmpDir('bulk-analyse')
    const file = path.join(dir, 'isp.json')
    fs.writeFileSync(
      file,
      JSON.stringify(
        stats([sec(0, 1)], {
          changes: [
            { at: 0, change: {} },
            { at: 1000, change: {} },
          ],
        }),
      ),
    )
    const out = new Sink()
    const injectFile = path.join(dir, 'inject.json')
    fs.writeFileSync(injectFile, JSON.stringify({ recipients: 100, queued: 100, start: 0, per_s: 1 }))
    analyse.main(['campaign', file, 'campaign-open', injectFile], out)
    analyse.main(['reaction', file, 'reaction-suspend'], out)
    const [c, r] = out.text
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    assert.equal(c.delivered, 100)
    assert.equal(r.pre_msgs_per_s, 0)
    assert.throws(() => analyse.main(['nope', file]), /usage/)
    const samples = path.join(dir, 'samples.jsonl')
    fs.writeFileSync(
      samples,
      `${JSON.stringify({ server: 'kumomta', row: 'campaign-open', rep: 0, metrics: { drain_s: 3 } })}\n${JSON.stringify({ server: 'haraka-v4', row: 'campaign-open', rep: 0, metrics: {}, error: 'x' })}\n`,
    )
    analyse.main(['summary', samples, path.join(dir, 'summary.md')])
    const md = fs.readFileSync(path.join(dir, 'summary.md'), 'utf8')
    assert.match(md, /^# Bulk outbound/)
    assert.match(md, /drain_s/)
  })
})
