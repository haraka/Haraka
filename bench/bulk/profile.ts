import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { IspSiteSpec } from '../../conformance/outbound/isp-sink.ts'

/**
 * The bulk outbound comparison (docs/BENCHMARKS-BULK.md) in one place: the simulated ISP's sites, each scenario's
 * limits, and both servers' configuration written from them, so Haraka v4 and KumoMTA get the same per-site limits,
 * retry interval and shaping automation.
 */

/** Three provider sites serving 50 recipient domains (`d<i>.<site>.example`, as isp-sink names them). */
export const SITES: readonly IspSiteSpec[] = [
  { name: 'gmail', mx: ['mx1.gmail.example', 'mx2.gmail.example'], domains: 20 },
  { name: 'outlook', mx: ['mx.outlook.example'], domains: 20 },
  { name: 'yahoo', mx: ['mx1.yahoo.example', 'mx2.yahoo.example'], domains: 10 },
]

/** What the ISP does at each site. */
export interface IspLimits {
  /** Recipients per second it accepts (a token bucket holding one second); more get `421 4.7.28`. 0: no limit. */
  readonly rate: number
  /** Open connections; a transaction on one more gets `421 4.7.0`. 0: no limit. */
  readonly connections: number
  /** Share of recipients (percent) answered `451 4.3.0` on their first attempt. */
  readonly deferPct: number
  /** Every recipient gets `451 4.3.0`: fills a deferred queue. */
  readonly deferAll: boolean
}

export interface Scenario {
  readonly name: string
  /** The campaign's recipients, spread evenly over `sites` and then over each site's domains. */
  readonly recipients: number
  readonly sites: readonly string[]
  /** The sender's limits per site, for its one egress source: connections and messages per second (null: none). */
  readonly connections: number
  readonly rate: number | null
  /** Both servers retry a deferred message after this, every time. */
  readonly retry: string
  readonly isp: IspLimits
  /** Three `421 4.7.28` replies from a site within a minute lower its rate to `rate` (or suspend it) for 30 s. */
  readonly automation: { readonly action: 'throttle' | 'suspend'; readonly rate: number }
  /** The ISP throttles the first site to `rate` from `at` seconds after the first delivery, for `for` seconds. */
  readonly event: { readonly at: number; readonly for: number; readonly rate: number } | null
}

const isp = (o: Partial<IspLimits>): IspLimits => ({ rate: 0, connections: 0, deferPct: 0, deferAll: false, ...o })
const allSites = SITES.map((s) => s.name)
const base = {
  sites: allSites,
  connections: 20,
  rate: null,
  retry: '10s',
  automation: { action: 'throttle', rate: 120 },
  event: null,
} as const

export const SCENARIOS: Readonly<Record<string, Scenario>> = {
  /** Per-site rate limits the ISP enforces 20 % above, and a 2 % first-attempt deferral rate. */
  'campaign-shaped': {
    ...base,
    name: 'campaign-shaped',
    recipients: 60_000,
    rate: 300,
    isp: isp({ rate: 360, connections: 30, deferPct: 2 }),
  },
  /** Connection limits only: how fast each server sends a campaign to many domains. */
  'campaign-open': { ...base, name: 'campaign-open', recipients: 60_000, isp: isp({ connections: 30 }) },
  /** One site answers `421 4.7.28` above 150 msg/s for 60 s; the servers throttle themselves to 120 (or suspend it). */
  'reaction-throttle': {
    ...base,
    name: 'reaction-throttle',
    recipients: 60_000,
    sites: ['gmail'],
    rate: 600,
    isp: isp({ rate: 720, connections: 30 }),
    event: { at: 15, for: 60, rate: 150 },
  },
  'reaction-suspend': {
    ...base,
    name: 'reaction-suspend',
    recipients: 60_000,
    sites: ['gmail'],
    rate: 600,
    isp: isp({ rate: 720, connections: 30 }),
    automation: { action: 'suspend', rate: 120 },
    event: { at: 15, for: 60, rate: 150 },
  },
  /** Every attempt is deferred, the retry is a day away: a queue of deferred messages at two sites. */
  deferred: {
    ...base,
    name: 'deferred',
    recipients: 1_000_000,
    sites: ['gmail', 'outlook'],
    retry: '1d',
    isp: isp({ deferAll: true }),
  },
}

export function scenario(name: string, recipients?: number): Scenario {
  const s = SCENARIOS[name]
  if (!s) throw new Error(`unknown scenario ${name}: ${Object.keys(SCENARIOS).join(', ')}`)
  return recipients ? { ...s, recipients } : s
}

const siteOf = (name: string): IspSiteSpec => {
  const s = SITES.find((x) => x.name === name)
  if (!s) throw new Error(`unknown site ${name}`)
  return s
}

/** Recipient `i` of a scenario: the sites take turns, then each site's domains. */
export function recipient(s: Scenario, i: number): string {
  const site = siteOf(s.sites[i % s.sites.length] as string)
  return `u${i}@d${Math.floor(i / s.sites.length) % site.domains}.${site.name}.example`
}

export const SENDER = { domain: 'sender.example', from: 'news@sender.example', envelope: 'bounces@sender.example' }
const ruleText = '4\\.7\\.28'

/** Haraka v4's install: the haraka daemon with outbound and bulk-inject, the SQLite (or Postgres) queue, fsync on. */
export function v4Files(
  s: Scenario,
  o: {
    readonly bind: string
    readonly httpPort: number
    readonly nodes: string
    readonly token: string
    readonly postgres?: string
    /** Delivery event export (`@haraka/bulk-events`) to an NDJSON file, or to a webhook at `url` (`allow`: its CIDR). */
    readonly events?:
      | { readonly sink: 'file' }
      | { readonly sink: 'webhook'; readonly url: string; readonly allow: string }
  },
): Record<string, string> {
  const sites = Object.fromEntries(
    SITES.map((site) => [
      site.name,
      {
        mx_suffix: [`.${site.name}.example`],
        ...(s.rate && { max_message_rate: `${s.rate}/s` }),
        automation: [
          {
            match: ruleText,
            threshold: 3,
            window: '1m',
            action: s.automation.action,
            ...(s.automation.action === 'throttle' && { max_message_rate: `${s.automation.rate}/s` }),
            duration: '30s',
          },
        ],
      },
    ]),
  )
  const shaping = {
    version: 1,
    default: { max_connections: s.connections, max_deliveries_per_connection: 100 },
    sites,
  }
  const queue = o.postgres
    ? `[main]\nstore = postgres\nfsync = true\n[postgres]\nurl = ${o.postgres}\n[bodies]\ndir = data/bodies\n`
    : '[main]\nstore = sqlite\nfsync = true\n[sqlite]\ndir = data/queue\n'
  const events =
    o.events?.sink === 'webhook'
      ? `[main]\ndir = data/events\n[webhook]\nurl = ${o.events.url}\nallow = ${o.events.allow}\n`
      : '[main]\ndir = data/events\n[file]\npath = data/events.ndjson\n'
  return {
    'package.json': '{"name":"bench-bulk","private":true}\n',
    'config/services': `outbound\nbulk-inject\n${o.events ? 'bulk-events\n' : ''}`,
    ...(o.events && { 'config/bulk-events.ini': events }),
    'config/plugins': '',
    'config/me': 'haraka-v4.bench.test\n',
    'config/log.ini': '[main]\nlevel = warn\nformat = text\n',
    'config/smtp.ini': `[main]\nnodes = ${o.nodes}\n`,
    'config/http.ini': `[main]\nhost = ${o.bind}\nport = ${o.httpPort}\n`,
    'config/queue.ini': queue,
    // the site limits govern: the per-domain and total caps are out of their way
    'config/outbound.ini': [
      '[main]',
      'max_connections = 5000',
      'max_per_destination = 5000',
      'local_mx_ok = true',
      '[tls]',
      'mta_sts = false',
      '[pool]',
      'idle = 30s',
      '[retry]',
      `schedule = ${s.retry}*100`,
      '[shaping]',
      'enabled = true',
      '',
    ].join('\n'),
    'config/shaping.json': `${JSON.stringify(shaping, null, 2)}\n`,
    'config/bulk-inject.ini': [
      '[main]',
      'max_recipients = 1000',
      'max_body = 16MiB',
      'rate = 1000000000',
      '[store]',
      'path = data/bulk-inject.sqlite',
      '[token:bench]',
      `secret_sha256 = ${createHash('sha256').update(o.token).digest('hex')}`,
      `domains = ${SENDER.domain}`,
      '',
    ].join('\n'),
  }
}

const q = (v: string) => JSON.stringify(v)

/** KumoMTA's shaping.toml (`policy-extras.shaping` with automation): one domain block per site, rolled up to its MX. */
export function kumoShaping(s: Scenario): string {
  const lines = [
    '["default"]',
    `connection_limit = ${s.connections}`,
    'max_deliveries_per_connection = 100',
    'enable_tls = "OpportunisticInsecure"',
    'idle_timeout = "30s"',
    // the default refuses loopback MX addresses, where a local dry run's ISP listens
    'prohibited_hosts = []',
  ]
  const action =
    s.automation.action === 'throttle'
      ? `{SetConfig={name="max_message_rate", value=${q(`${s.automation.rate}/s`)}}}`
      : '"Suspend"'
  for (const site of SITES) {
    const domain = q(`d0.${site.name}.example`)
    lines.push('', `[${domain}]`)
    if (s.rate) lines.push(`max_message_rate = ${q(`${s.rate}/s`)}`)
    lines.push(
      '',
      `[[${domain}.automation]]`,
      `regex = ${q(ruleText)}`,
      `action = ${action}`,
      'trigger = {Threshold="3/min"}',
      'duration = "30s"',
    )
  }
  return `${lines.join('\n')}\n`
}

/** Writes `files` under `dir`. */
export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
}

/**
 * `node bench/bulk/profile.ts v4 <dir> <scenario> [--bind 0.0.0.0] [--http-port 8080] [--nodes cpus] [--token t]
 * [--postgres <url>] [--events file | --events webhook --events-url <https url> --events-allow <cidr>]` writes a v4
 * install; `kumo <dir> <scenario>` KumoMTA's shaping.toml; `json <scenario>` prints the
 * scenario (with `--recipients`, a smaller one).
 */
export function main(argv: string[], out: { write(t: string): unknown } = process.stdout): void {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      bind: { type: 'string', default: '0.0.0.0' },
      'http-port': { type: 'string', default: '8080' },
      nodes: { type: 'string', default: 'cpus' },
      token: { type: 'string', default: 'bench-token' },
      postgres: { type: 'string' },
      events: { type: 'string' },
      'events-url': { type: 'string', default: '' },
      'events-allow': { type: 'string', default: '' },
      recipients: { type: 'string' },
    },
  })
  const [cmd, a, b] = positionals
  const pick = (name: string | undefined) => scenario(name as string, Number(values.recipients) || undefined)
  if (cmd === 'json') {
    out.write(`${JSON.stringify(pick(a))}\n`)
  } else if (cmd === 'v4') {
    const files = v4Files(pick(b), {
      bind: values.bind,
      httpPort: Number(values['http-port']),
      nodes: values.nodes,
      token: values.token,
      ...(values.postgres && { postgres: values.postgres }),
      ...(values.events === 'file' && { events: { sink: 'file' } }),
      ...(values.events === 'webhook' && {
        events: { sink: 'webhook', url: values['events-url'], allow: values['events-allow'] },
      }),
    })
    writeFiles(a as string, files)
  } else if (cmd === 'kumo') {
    writeFiles(a as string, { 'shaping.toml': kumoShaping(pick(b)) })
  } else {
    throw new Error('usage: profile.ts v4|kumo <dir> <scenario> | json <scenario>')
  }
}

if (import.meta.main) main(process.argv.slice(2))
