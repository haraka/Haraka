import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiClient, ApiError } from '../../src/admin-ui/api.ts'
import { AuthClient } from '../../src/admin-ui/auth.ts'
import { DirectoryApi, kindsPage, type Principal, type PrincipalQuery } from '../../src/admin-ui/directory.ts'
import { describeError, formatTime, relativeTime } from '../../src/admin-ui/format.ts'
import { parsePrometheus, summarize } from '../../src/admin-ui/metrics.ts'
import {
  accessOf,
  allowed,
  attention,
  canManageDomains,
  heldPostsLabel,
  home,
  pendingBadge,
  sections,
} from '../../src/admin-ui/nav.ts'
import { type DkimKey, type DnsRecord, recordLabel, sortKeys, zoneFile, zoneValue } from '../../src/admin-ui/onboard.ts'
import {
  actionsFor,
  affected,
  CATEGORIES,
  categoriesText,
  confirmText,
  groupName,
  rowTarget,
  targetFromForm,
} from '../../src/admin-ui/bulk.ts'
import { allowanceText, limitsText, overrideFromForm, overrideScope, warmupText } from '../../src/admin-ui/outbound.ts'
import { qrPath } from '../../src/admin-ui/qr.ts'
import { jobFailing, jobText, StorageApi, usageRows } from '../../src/admin-ui/storage.ts'
import {
  addressText,
  changeValue,
  explainRows,
  filterFromForm,
  itemState,
  lastError,
  pendingRecipients,
  replyText,
} from '../../src/admin-ui/queue.ts'
import {
  mailboxText,
  policyFromForm,
  RetentionApi,
  type RunReport,
  runSummary,
  scopeText,
} from '../../src/admin-ui/retention.ts'
import { formatRoute, parseRoute } from '../../src/admin-ui/routes.ts'
import { dnsCounts, dnsSummary, dnsWarnings, type DomainStatus, domainSeverity } from '../../src/admin-ui/dns-status.ts'
import { OPERATOR_REQUIRED, type QueueItem, queueQuery } from '../../src/admin-ui/server-api.ts'
import { Store } from '../../src/admin-ui/store.ts'
import { webmailLink } from '../../src/admin-ui/webmail-link.ts'
import {
  addressList,
  banTarget,
  domainName,
  emailAddress,
  formatBytes,
  parseCount,
  parseDuration,
  parseSize,
  passwordProblem,
  quotaFrom,
  totpCode,
} from '../../src/admin-ui/validate.ts'
import { creationOptions, credentialJson, fromB64url, requestOptions, toB64url } from '../../src/admin-ui/webauthn.ts'

test('domain names', () => {
  assert.equal(domainName(' Example.COM. '), 'example.com')
  assert.equal(domainName('mail.xn--bcher-kva.example'), 'mail.xn--bcher-kva.example')
  assert.equal(domainName('a.xn--p1ai'), 'a.xn--p1ai')
  assert.equal(domainName('BÜCHER.example'), 'xn--bcher-kva.example')
  assert.equal(domainName('例え.テスト'), 'xn--r8jz45g.xn--zckzah')
  for (const bad of [
    '',
    'localhost',
    '-a.com',
    'a-.com',
    'a..com',
    'a.123',
    'a_b.com',
    'xn--a.example',
    `${'a'.repeat(64)}.com`,
  ])
    assert.equal(domainName(bad), null, bad)
  assert.equal(domainName(`${'a.'.repeat(127)}com`), null)
})

test('addresses and address lists', () => {
  assert.equal(emailAddress(' Alice@Example.COM '), 'Alice@example.com')
  for (const bad of [
    'alice',
    '@example.com',
    'a b@example.com',
    '.a@example.com',
    'a.@example.com',
    'a..b@example.com',
    'a@b',
    `${'a'.repeat(65)}@example.com`,
  ])
    assert.equal(emailAddress(bad), null, bad)
  assert.deepEqual(addressList('a@example.com, b@example.com;\nnope a@example.com'), {
    ok: ['a@example.com', 'b@example.com'],
    bad: ['nope'],
  })
  assert.deepEqual(addressList('  '), { ok: [], bad: [] })
})

test('sizes, counts, durations', () => {
  assert.equal(parseSize(''), null)
  assert.equal(parseSize('1024'), 1024)
  assert.equal(parseSize('2 GB'), 2 * 1024 ** 3)
  assert.equal(parseSize('1.5GiB'), 1.5 * 1024 ** 3)
  assert.equal(parseSize('500m'), 500 * 1024 ** 2)
  assert.equal(parseSize('10 KB'), 10240)
  assert.equal(parseSize('3T'), 3 * 1024 ** 4)
  assert.equal(parseSize('12b'), 12)
  assert.ok(Number.isNaN(parseSize('lots')))
  assert.equal(formatBytes(null), 'unlimited')
  assert.equal(formatBytes(undefined), 'unlimited')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(2 * 1024 ** 3), '2 GB')
  assert.equal(formatBytes(5 * 1024 ** 5), '5120 TB')
  assert.equal(parseCount(''), null)
  assert.equal(parseCount('42'), 42)
  assert.ok(Number.isNaN(parseCount('4.2')))
  assert.equal(parseDuration('90'), 90)
  assert.equal(parseDuration('15m'), 900)
  assert.equal(parseDuration('2H'), 7200)
  assert.equal(parseDuration('1d'), 86_400)
  assert.equal(parseDuration('1w'), 604_800)
  assert.equal(parseDuration('0'), null)
  assert.equal(parseDuration('soon'), null)
})

test('ban targets', () => {
  for (const ok of [
    '192.0.2.1',
    '192.0.2.0/24',
    '2001:db8::1',
    '2001:DB8::/32',
    '::1',
    '::ffff:192.0.2.1',
    '1:2:3:4:5:6:7:8',
  ])
    assert.equal(banTarget(ok), ok.toLowerCase(), ok)
  for (const bad of [
    '',
    '256.1.1.1',
    '192.0.2.0/33',
    '2001:db8::/129',
    'a/b/c',
    '1::2::3',
    'host.example',
    '1:2:3:4:5:6:7',
    '::ffff:999.1.1.1',
    '12345::',
    '192.0.2.0/x',
  ])
    assert.equal(banTarget(bad), null, bad)
})

test('passwords and TOTP codes', () => {
  assert.match(passwordProblem('short', 'short') ?? '', /at least 8/)
  assert.match(passwordProblem('long enough', 'other') ?? '', /differ/)
  assert.equal(passwordProblem('long enough', 'long enough'), null)
  assert.equal(passwordProblem('abc', 'abc', 3), null)
  assert.equal(totpCode('123 456'), '123456')
  assert.equal(totpCode('12345'), null)
})

test('times', () => {
  assert.equal(formatTime(Date.UTC(2026, 10, 29, 4, 5)), '2026-11-29 04:05 UTC')
  assert.equal(formatTime('2026-01-02T03:04:00Z'), '2026-01-02 03:04 UTC')
  assert.equal(formatTime(null), '—')
  assert.equal(formatTime(''), '—')
  assert.equal(formatTime('not a date'), 'not a date')
  const now = 1_000_000_000_000
  assert.equal(relativeTime(now + 10_000, now), 'just now')
  assert.equal(relativeTime(now + 4 * 60_000, now), 'in 4 min')
  assert.equal(relativeTime(now - 3 * 3_600_000, now), '3 h ago')
  assert.equal(relativeTime(now - 2 * 86_400_000, now), '2 d ago')
})

test('a request that gets no answer is a network error, not the browser message', async () => {
  const offline = () => Promise.reject(new TypeError('Failed to fetch'))
  const api = new ApiClient({ base: '/api/v1', csrf: () => null, fetch: offline })
  await assert.rejects(api.get('/queue'), (e: ApiError) => e.type === 'network' && e.message === 'network')
  await assert.rejects(new AuthClient('/auth', offline).session(), (e: ApiError) => e.type === 'network')
})

test('describeError', () => {
  assert.equal(describeError(new Error('boom')), 'boom')
  assert.equal(describeError('plain'), 'plain')
  assert.match(
    describeError(new ApiError(409, 'conflict', 'domain exists')),
    /^That already exists\. \(domain exists\)$/,
  )
  assert.match(describeError(new ApiError(403, 'csrf', 'missing token')), /cross-site request\. Reload/)
  assert.match(describeError(new ApiError(401, OPERATOR_REQUIRED, 'operator credentials required')), /admin token/)
  assert.equal(describeError(new ApiError(418, 'teapot', 'short and stout')), 'short and stout (418)')
  assert.equal(describeError(new ApiError(500, 'http-500')), 'The server answered 500.')
  assert.equal(
    describeError(new ApiError(0, 'network')),
    'Cannot reach the server. Check your connection and try again.',
  )
  assert.equal(
    describeError(new ApiError(404, 'not-found')),
    'Not found. It may have been deleted, or it belongs to another tenant.',
  )
})

test('ApiError.from reads problem details, core JSON and text', async () => {
  const problem = await ApiError.from(
    new Response('{"type":"conflict","status":409,"detail":"x"}', {
      status: 409,
      headers: { 'content-type': 'application/problem+json' },
    }),
  )
  assert.deepEqual(
    [problem.status, problem.type, problem.detail, problem.message],
    [409, 'conflict', 'x', 'conflict: x'],
  )
  const core = await ApiError.from(
    new Response('{"error":"not found"}', { status: 404, headers: { 'content-type': 'application/json' } }),
  )
  assert.deepEqual([core.type, core.detail], ['http-404', 'not found'])
  const bad = await ApiError.from(
    new Response('{oops', { status: 400, headers: { 'content-type': 'application/json' } }),
  )
  assert.deepEqual([bad.type, bad.detail], ['http-400', '{oops'])
  const text = await ApiError.from(new Response('nope\n', { status: 401 }))
  assert.deepEqual([text.type, text.detail, text.message], ['http-401', 'nope', 'http-401: nope'])
  const empty = await ApiError.from(new Response(null, { status: 502 }))
  assert.equal(empty.detail, undefined)
})

const METRICS = `# HELP haraka_sessions_total SMTP sessions opened
# TYPE haraka_sessions_total counter
haraka_sessions_total 7
# TYPE haraka_sessions_active gauge
haraka_sessions_active 2
# HELP haraka_session_duration_seconds SMTP session length
# TYPE haraka_session_duration_seconds histogram
haraka_session_duration_seconds_bucket{le="0.5"} 3
haraka_session_duration_seconds_bucket{le="+Inf"} 7
haraka_session_duration_seconds_sum 1.5
haraka_session_duration_seconds_count 7
# TYPE haraka_transactions_total counter
haraka_transactions_total{outcome="queued"} 5
haraka_transactions_total{outcome="rejected"} 2
haraka_decisions_total{plugin="core",hook="rcpt",reason="default",code=""} 6
haraka_decisions_total{plugin="dnsbl",hook="connect",reason="listed \\"zen\\"\\nx",code="554"} 2
haraka_decisions_total{plugin="greylist",hook="rcpt",reason="new",code="451"} 3 1700000000
# a comment
not a sample line!
weird_inf -Inf
weird_pinf +Inf
`

test('parsePrometheus and summarize', () => {
  const families = parsePrometheus(METRICS)
  const by = new Map(families.map((f) => [f.name, f]))
  assert.equal(by.get('haraka_sessions_total')?.help, 'SMTP sessions opened')
  assert.equal(by.get('haraka_sessions_active')?.type, 'gauge')
  assert.equal(by.get('haraka_session_duration_seconds')?.samples.length, 4)
  assert.equal(by.get('haraka_session_duration_seconds')?.samples[1]?.value, 7)
  const dnsbl = by.get('haraka_decisions_total')?.samples[1]
  assert.equal(dnsbl?.labels.reason, 'listed "zen"\nx')
  assert.equal(by.get('haraka_decisions_total')?.type, 'untyped')
  assert.equal(by.get('weird_inf')?.samples[0]?.value, Number.NEGATIVE_INFINITY)
  assert.equal(by.get('weird_pinf')?.samples[0]?.value, Number.POSITIVE_INFINITY)
  assert.deepEqual(summarize(families), {
    sessionsTotal: 7,
    sessionsActive: 2,
    transactions: { queued: 5, rejected: 2 },
    messagesIn: 5,
    rejected: 2,
    tempfailed: 3,
    pluginErrors: null,
  })
  assert.deepEqual(summarize(parsePrometheus('x 1\nharaka_transactions_total{} 1')), {
    sessionsTotal: null,
    sessionsActive: null,
    transactions: { '': 1 },
    messagesIn: 0,
    rejected: null,
    tempfailed: null,
    pluginErrors: null,
  })
  assert.equal(summarize([]).messagesIn, null)
  assert.equal(
    summarize(parsePrometheus('haraka_plugin_errors_total{plugin="a"} 2\nharaka_decisions_total 1')).pluginErrors,
    2,
  )
})

test('routes', () => {
  assert.equal(parseRoute(''), null)
  assert.equal(parseRoute('#/nowhere'), null)
  assert.deepEqual(parseRoute('#/queue'), { view: 'queue', id: null, sub: null, item: null })
  assert.deepEqual(parseRoute('#/domains/example.com/setup'), {
    view: 'domains',
    id: 'example.com',
    sub: 'setup',
    item: null,
  })
  assert.deepEqual(parseRoute('#/domains/example.com/dns/ptr%3A192.0.2.1'), {
    view: 'domains',
    id: 'example.com',
    sub: 'dns',
    item: 'ptr:192.0.2.1',
  })
  assert.deepEqual(parseRoute('#accounts/a%2Fb'), { view: 'accounts', id: 'a/b', sub: null, item: null })
  assert.deepEqual(parseRoute('#/queue/%E0%A4%A'), { view: 'queue', id: '%E0%A4%A', sub: null, item: null })
  assert.equal(
    formatRoute({ view: 'domains', id: 'a.test', sub: 'dns', item: 'dkim:s1' }),
    '#/domains/a.test/dns/dkim%3As1',
  )
  assert.equal(formatRoute({ view: 'domains', id: 'a.test', item: 'x' }), '#/domains/a.test')
  assert.equal(formatRoute({ view: 'domains', id: 'a b', sub: 'setup' }), '#/domains/a%20b/setup')
  assert.equal(formatRoute({ view: 'me' }), '#/me')
  assert.equal(formatRoute({ view: 'me', sub: 'x' }), '#/me')
})

test('role-based navigation', () => {
  const op = accessOf({ roles: ['operator'], tenant: null })
  const ta = accessOf({ roles: ['tenant-admin'], tenant: 'acme' })
  const orphan = accessOf({ roles: ['tenant-admin'], tenant: null })
  const user = accessOf({ tenant: 'acme' })
  assert.deepEqual(
    sections(op).map((s) => s.view),
    [
      'dashboard',
      'domains',
      'accounts',
      'groups',
      'aliases',
      'tenants',
      'queue',
      'bulk',
      'egress',
      'shaping',
      'bans',
      'certificates',
      'retention',
      'suppression',
      'me',
    ],
  )
  assert.deepEqual(
    sections(ta).map((s) => s.view),
    ['domains', 'accounts', 'groups', 'aliases', 'me'],
  )
  assert.deepEqual(
    sections(user).map((s) => s.view),
    ['me'],
  )
  assert.equal(orphan.tenantAdmin, false)
  assert.equal(home(op), 'dashboard')
  assert.equal(home(ta), 'domains')
  assert.equal(home(user), 'me')
  assert.equal(allowed('queue', ta), false)
  assert.equal(allowed('egress', ta), false)
  assert.equal(allowed('bulk', ta), false)
  assert.equal(allowed('shaping', ta), false)
  assert.equal(allowed('accounts', ta), true)
  assert.equal(canManageDomains(op), true)
  assert.equal(canManageDomains(ta), false)
})

const rec = (r: Partial<DnsRecord>): DnsRecord => ({
  id: 'x',
  type: 'TXT',
  name: 'example.com',
  value: 'v',
  ttl: 300,
  purpose: '',
  required: true,
  ...r,
})

test('zone file lines and record labels', () => {
  const long = 'p'.repeat(300)
  assert.equal(zoneValue(rec({ value: `a "q" \\ ${long}` })).split('" "').length, 2)
  assert.equal(zoneValue(rec({ value: '' })), '""')
  assert.equal(zoneValue(rec({ type: 'MX', value: '10 mail.example.com' })), '10 mail.example.com.')
  assert.equal(zoneValue(rec({ type: 'CNAME', value: 'mail.example.com.' })), 'mail.example.com.')
  assert.equal(zoneValue(rec({ type: 'A', value: '192.0.2.1' })), '192.0.2.1')
  assert.equal(
    zoneFile([rec({ value: 'v=spf1 mx -all' }), rec({ type: 'MX', value: '10 mx.example.com' })]),
    'example.com. 300 IN TXT "v=spf1 mx -all"\nexample.com. 300 IN MX 10 mx.example.com.',
  )
  assert.equal(recordLabel('dkim:s1'), 'DKIM (s1)')
  assert.equal(recordLabel('mx'), 'MX')
  assert.equal(recordLabel('spf-lookups'), 'SPF lookups')
  assert.equal(recordLabel('a:mail.example.com'), 'A (mail.example.com)')
  assert.equal(recordLabel('custom'), 'custom')
  const key = (selector: string, state: DkimKey['state'], createdAt: string): DkimKey => ({
    selector,
    state,
    createdAt,
    algorithm: 'rsa-sha256',
    record: rec({}),
  })
  assert.deepEqual(
    sortKeys([
      key('r', 'retired', '1'),
      key('p1', 'pending', '1'),
      key('a', 'active', '0'),
      key('p2', 'pending', '2'),
    ]).map((k) => k.selector),
    ['a', 'p2', 'p1', 'r'],
  )
})

const item = (over: Partial<QueueItem>): QueueItem => ({
  id: 'q1',
  traceId: 't',
  tenant: null,
  destination: { class: 'remote', domain: 'example.net', transport: 'smtp', relay: null },
  mailFrom: { user: 'a', host: 'example.com', original: '<a@example.com>' },
  rcpts: [],
  origin: { session: null, txn: null, remoteIp: null },
  size: 10,
  queuedAt: 0,
  nextAttemptAt: 0,
  attempts: 0,
  priority: 0,
  ...over,
})

test('queue helpers', () => {
  assert.equal(addressText('x@y'), 'x@y')
  assert.equal(addressText(null), '')
  assert.equal(addressText({ user: 'a', host: 'example.com' }), 'a@example.com')
  assert.equal(addressText({ user: 'postmaster', host: '' }), 'postmaster')
  assert.equal(addressText({ original: '<b@example.org>' }), 'b@example.org')
  assert.equal(addressText({ user: '', host: '', original: '<>' }), '<>')
  assert.equal(itemState(item({}), 10), 'ready')
  assert.equal(itemState(item({}), 10, 'leased'), 'leased')
  assert.equal(itemState(item({ attempts: 1, nextAttemptAt: 100 }), 10), 'deferred')
  assert.equal(itemState(item({ attempts: 1, nextAttemptAt: 5 }), 10), 'ready')
  assert.equal(itemState(item({ quarantined: { reason: 'crash', at: 1 } }), 10), 'quarantined')
  const deferred = item({
    rcpts: [
      { address: { user: 'd', host: 'x.net' }, status: 'delivered', attempts: 1 },
      {
        address: { user: 'e', host: 'x.net' },
        status: 'deferred',
        attempts: 1,
        lastReply: { code: 451, enhanced: '4.4.3', lines: ['DNS', 'failed'] },
      },
      {
        address: { user: 'f', host: 'x.net' },
        status: 'pending',
        attempts: 0,
        lastReply: { code: 421, lines: ['later'] },
      },
    ],
  })
  assert.equal(lastError(deferred), '451 4.4.3 DNS failed')
  assert.deepEqual(pendingRecipients(deferred), ['e@x.net', 'f@x.net'])
  assert.equal(lastError(item({ quarantined: { reason: 'crashed 5 times', at: 1 } })), 'crashed 5 times')
  assert.equal(lastError(item({})), '')
  assert.deepEqual(
    filterFromForm(
      { class: ' remote ', domain: 'X.NET', from: '', rcpt: 'b@x.net', state: 'deferred', olderThanMinutes: '10' },
      1_000_000,
    ),
    {
      class: 'remote',
      domain: 'x.net',
      rcpt: 'b@x.net',
      state: 'deferred',
      olderThan: 400_000,
    },
  )
  assert.deepEqual(filterFromForm({ state: 'bogus', olderThanMinutes: 'x' }, 0), {})
  assert.deepEqual(filterFromForm({ from: 'a@b.c', state: 'leased' }, 0), { from: 'a@b.c', state: 'leased' })
  assert.equal(queueQuery({}), '')
  assert.equal(
    queueQuery({ domain: 'x.net', olderThan: 5, state: 'ready' }, { limit: '10' }, 'c1'),
    '?domain=x.net&state=ready&older_than=5&limit=10&cursor=c1',
  )
})

test('QR code path', () => {
  const qr = qrPath('otpauth://totp/Haraka:alice%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Haraka')
  // version 5 (37 modules) at ECC M for this length, plus 4 modules of quiet zone each side
  assert.equal((qr.size - 8 - 17) % 4, 0)
  assert.ok(qr.size >= 29)
  // the top-left finder pattern: a 7-module dark run on its first row
  assert.ok(qr.d.startsWith('M4 4h7v1h-7z'))
  assert.equal(qrPath('a').size, 21 + 8)
})

test('Store notifies subscribers until they leave', () => {
  const s = new Store({ n: 0, m: 'x' })
  const seen: number[] = []
  const off = s.subscribe(() => seen.push(s.get().n))
  s.set({ n: 1 })
  s.set((st) => ({ n: st.n + 1 }))
  off()
  s.set({ n: 9 })
  assert.deepEqual(seen, [1, 2])
  assert.deepEqual(s.get(), { n: 9, m: 'x' })
})

test('quota fields', () => {
  assert.deepEqual(quotaFrom({ storage: '1 GB', messages: '10', mailboxes: '' }), {
    storage: 1024 ** 3,
    messages: 10,
    mailboxes: null,
  })
  assert.deepEqual(quotaFrom({}), { storage: null, messages: null, mailboxes: null })
  assert.match(quotaFrom({ storage: 'big' }) as string, /Storage quota/)
  assert.match(quotaFrom({ mailboxes: '1.5' }) as string, /whole numbers/)
})

test('explain rows, replies and change values', () => {
  const rows = explainRows({
    id: 'q',
    decisions: [
      { decision: { action: 'accept' }, decidedBy: { plugin: 'core', hook: 'rcpt', reason: 'default' } },
      {
        decision: { action: 'reject' },
        decidedBy: { plugin: 'dnsbl', hook: 'connect', reason: 'listed' },
        reply: { code: 554, enhanced: '5.7.1', lines: ['go', 'away'] },
      },
    ],
    changes: [],
  })
  assert.deepEqual(rows, [
    { hook: 'rcpt', plugin: 'core', action: 'accept', reason: 'default', reply: '' },
    { hook: 'connect', plugin: 'dnsbl', action: 'reject', reason: 'listed', reply: '554 5.7.1 go away' },
  ])
  assert.equal(replyText({ code: 250, lines: ['ok'] }), '250 ok')
  assert.equal(changeValue(undefined), '—')
  assert.equal(changeValue('x'), 'x')
  assert.equal(changeValue({ a: 1 }), '{"a":1}')
})

test('WebAuthn JSON ⇄ browser buffers', () => {
  const bytes = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255])
  assert.equal(toB64url(bytes), 'AAH6-_z9_v8')
  assert.deepEqual([...fromB64url('AAH6-_z9_v8')], [...bytes])
  assert.equal(toB64url(bytes.buffer), 'AAH6-_z9_v8')
  assert.equal(toB64url(new DataView(bytes.buffer, 2, 2)), '-vs')
  const created = creationOptions({
    challenge: 'AAE',
    rp: { id: 'localhost', name: 'Haraka' },
    user: { id: 'cDE', name: 'a@b.c', displayName: 'A' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    timeout: 1000,
    attestation: 'none',
    authenticatorSelection: {},
    excludeCredentials: [{ type: 'public-key', id: 'AQI' }],
  })
  assert.deepEqual([...created.challenge], [0, 1])
  assert.deepEqual([...created.user.id], [112, 49])
  assert.deepEqual([...(created.excludeCredentials[0]?.id ?? [])], [1, 2])
  const req = requestOptions({
    challenge: 'AQ',
    rpId: 'localhost',
    timeout: 1,
    userVerification: 'required',
    allowCredentials: [],
  })
  assert.deepEqual([...req.challenge], [1])
  const json = credentialJson({
    id: 'id1',
    response: { clientDataJSON: new Uint8Array([1]).buffer, signature: new Uint8Array([2]).buffer, userHandle: null },
  })
  assert.deepEqual(json, { id: 'id1', response: { clientDataJSON: 'AQ', signature: 'Ag' } })
})

test('DNS warnings: red for failing required checks, amber for advice, each linking to the check', () => {
  const check = (id: string, status: string, required: boolean) =>
    ({ id, status, required, found: [], message: `${id} ${status}` }) as DomainStatus['checks'][number]
  const domains: DomainStatus[] = [
    { domain: 'a.test', tenant: 'acme', checkedAt: '', ok: true, checks: [check('dmarc', 'warn', true)] },
    {
      domain: 'b.test',
      tenant: null,
      checkedAt: '',
      ok: false,
      checks: [check('tls-rpt', 'missing', false), check('ptr:192.0.2.1', 'wrong', true), check('spf', 'ok', true)],
    },
    { domain: 'c.test', tenant: null, checkedAt: '', ok: true, checks: [] },
  ]
  const w = dnsWarnings(domains)
  assert.deepEqual(
    w.map((x) => `${x.severity} ${x.domain} ${x.label} ${x.href}`),
    [
      'error b.test Reverse DNS (PTR) (192.0.2.1) #/domains/b.test/dns/ptr%3A192.0.2.1',
      'warn a.test DMARC #/domains/a.test/dns/dmarc',
      'warn b.test TLS-RPT #/domains/b.test/dns/tls-rpt',
    ],
  )
  assert.deepEqual(domains.map(domainSeverity), ['warn', 'error', null])
  assert.deepEqual(dnsCounts(domains), { failing: 1, warning: 1 })
  assert.deepEqual(dnsSummary(domains), {
    dot: 'dot-error',
    value: '1 to fix',
    meta: '1 OK · 1 failing · 1 with advice',
  })
  // no check has run yet (a fresh install): nothing is OK yet
  for (const none of [null, []])
    assert.deepEqual(dnsSummary(none), { dot: 'dot-muted', value: '—', meta: 'Not checked yet' })
  const ok = [{ domain: 'c.test', tenant: null, checkedAt: '', ok: true, checks: [] }]
  assert.deepEqual(dnsSummary(ok), { dot: 'dot-ok', value: 'All OK', meta: '1 OK · 0 failing · 0 with advice' })
  assert.deepEqual(dnsSummary([domains[0] as DomainStatus]), {
    dot: 'dot-warn',
    value: 'Advice',
    meta: '0 OK · 0 failing · 1 with advice',
  })
})

test('the navigation badge: each to-do count on its section, named for screen readers; nothing where none waits', () => {
  const todo = {
    lists: 2,
    heldLists: [],
    dns: 1,
    certificates: 0,
    blocklists: 0,
    password: 0,
    video: 0,
    videoPages: [],
    total: 3,
  }
  assert.deepEqual(pendingBadge('groups', todo), { count: 2, label: '2 held posts to decide' })
  // the same words on a list's row in the Groups page
  assert.equal(heldPostsLabel(1), '1 held post to decide')
  assert.deepEqual(pendingBadge('domains', todo), { count: 1, label: '1 domain with DNS problems' })
  assert.equal(pendingBadge('certificates', todo), null)
  assert.equal(pendingBadge('queue', todo), null)
  assert.deepEqual(
    pendingBadge('certificates', {
      lists: 0,
      heldLists: [],
      dns: 0,
      certificates: 3,
      blocklists: 0,
      password: 0,
      video: 0,
      videoPages: [],
      total: 3,
    }),
    {
      count: 3,
      label: '3 failed certificate orders',
    },
  )
})

test('Domains counts its DNS problems and the blocklist listings of the sending addresses together', () => {
  const none = {
    lists: 0,
    heldLists: [],
    dns: 0,
    certificates: 0,
    blocklists: 0,
    password: 0,
    video: 0,
    videoPages: [],
    total: 0,
  }
  // quickstart's generated password, until its owner changes it
  assert.deepEqual(pendingBadge('me', { ...none, password: 1, total: 1 }), {
    count: 1,
    label: 'Change the generated admin password',
  })
  assert.deepEqual(pendingBadge('domains', { ...none, blocklists: 1, total: 1 }), {
    count: 1,
    label: '1 listing of a sending address on a DNS blocklist',
  })
  assert.deepEqual(pendingBadge('domains', { ...none, dns: 2, blocklists: 3, total: 5 }), {
    count: 5,
    label: '2 domains with DNS problems, 3 listings of sending addresses on DNS blocklists',
  })
})

test('the dashboard banner: a row per list with held posts, then each other to-do count, each linking where it is dealt with', () => {
  const none = {
    lists: 0,
    heldLists: [],
    dns: 0,
    certificates: 0,
    blocklists: 0,
    password: 0,
    video: 0,
    videoPages: [],
    total: 0,
  }
  assert.deepEqual(attention(none), [])
  const todo = {
    lists: 4,
    heldLists: [
      { list: 'p-1', address: 'announce@example.com', held: 3 },
      { list: 'p/2', address: 'dev@example.com', held: 1 },
    ],
    dns: 2,
    certificates: 1,
    blocklists: 1,
    password: 1,
    total: 9,
    video: 0,
    videoPages: [],
  }
  assert.deepEqual(attention(todo), [
    { label: 'announce@example.com: 3 held for moderation', href: '#/groups/p-1/held' },
    { label: 'dev@example.com: 1 held for moderation', href: '#/groups/p%2F2/held' },
    { label: '2 domains with DNS problems', href: '#/domains' },
    { label: '1 listing of a sending address on a DNS blocklist', href: '#/domains' },
    { label: '1 failed certificate order', href: '#/certificates' },
    { label: 'Change the generated admin password', href: '#/me' },
  ])
})

test('the dashboard banner names the pages that ask for video calls, and links nowhere: installing the provider is the fix', () => {
  const none = { lists: 0, heldLists: [], dns: 0, certificates: 0, blocklists: 0, password: 0, total: 0 }
  const one = attention({ ...none, video: 1, videoPages: [{ slug: 'alice-intro', owner: 'alice@example.com' }] })
  assert.deepEqual(one, [
    {
      label: '1 booking page asks for video calls but no video provider is loaded',
      href: null,
      detail: 'alice-intro (alice@example.com)',
    },
  ])
  const two = attention({
    ...none,
    video: 2,
    videoPages: [
      { slug: 'alice-intro', owner: 'alice@example.com' },
      { slug: 'bob-call', owner: 'bob@example.com' },
    ],
  })
  assert.equal(two[0]?.label, '2 booking pages ask for video calls but no video provider is loaded')
  assert.equal(two[0]?.detail, 'alice-intro (alice@example.com), bob-call (bob@example.com)')
  // nothing else in the banner counts them
  assert.equal(pendingBadge('dashboard', { ...none, video: 1, videoPages: [], total: 1 }), null)
})

test('the webmail link shows when the webmail answers at its URL', async () => {
  const installed = async (url: string) =>
    url === '/webmail/config.json' ? Response.json({ title: 'Webmail' }) : new Response('', { status: 404 })
  assert.equal(await webmailLink('/webmail/', installed), '/webmail/')
  assert.equal(await webmailLink('/webmail', installed), '/webmail')
  assert.equal(await webmailLink('/mail/', installed), null)
  assert.equal(await webmailLink('', installed), null)
  assert.equal(
    await webmailLink('/webmail/', async () => {
      throw new TypeError('Failed to fetch')
    }),
    null,
  )
})

test('retention forms and text', async () => {
  assert.deepEqual(policyFromForm({ scope: 'install', mailbox: 'Trash', days: '30' }), {
    scope: { type: 'install' },
    mailbox: { type: 'role', role: 'Trash' },
    days: 30,
    archive: false,
  })
  assert.deepEqual(policyFromForm({ scope: 'tenant', target: ' t1 ', mailbox: 'all', days: '7', archive: 'on' }), {
    scope: { type: 'tenant', tenant: 't1' },
    mailbox: { type: 'all' },
    days: 7,
    archive: true,
  })
  assert.deepEqual(
    policyFromForm({ scope: 'principal', target: 'a@b', mailbox: 'name', mailboxValue: 'Lists/x', days: '1' }),
    {
      scope: { type: 'principal', principal: 'a@b' },
      mailbox: { type: 'name', name: 'Lists/x' },
      days: 1,
      archive: false,
    },
  )
  assert.match(policyFromForm({ scope: 'tenant', mailbox: 'all', days: '1' }) as string, /Name the tenant/)
  assert.match(policyFromForm({ scope: 'install', mailbox: 'name', days: '1' }) as string, /mailbox name/)
  assert.match(policyFromForm({ scope: 'install', mailbox: 'all', days: '0.5' }) as string, /whole number/)
  assert.deepEqual((policyFromForm({ days: '3' }) as { mailbox: unknown }).mailbox, { type: 'role', role: '' })
  assert.equal(scopeText({ type: 'install' }), 'Everyone')
  assert.equal(scopeText({ type: 'tenant', tenant: 't' }), 'Tenant t')
  assert.equal(scopeText({ type: 'principal', principal: 'p1', name: 'a@b' }), 'a@b')
  assert.equal(scopeText({ type: 'principal', principal: 'p1' }), 'p1')
  assert.equal(mailboxText({ type: 'all' }), 'All mailboxes')
  assert.equal(mailboxText({ type: 'role', role: '\\Trash' }), 'Trash (special use)')
  assert.equal(mailboxText({ type: 'name', name: 'X' }), 'X')
  const r = { dryRun: false, messages: 3, bytes: 2048, accounts: 2, archived: 1, held: 1, tombstones: 4, errors: ['x'] }
  assert.equal(
    runSummary(r as unknown as RunReport),
    'Deleted 3 messages (2 KB) in 2 accounts, 1 archived, 1 account on hold skipped, 4 tombstones trimmed, 1 error',
  )
  const answer = (status: number) =>
    new RetentionApi(
      new ApiClient({ base: '/api/v1', csrf: () => null, fetch: async () => new Response('', { status }) }),
    )
  assert.equal(await answer(404).status(), null)
  await assert.rejects(answer(500).status(), (e: ApiError) => e.status === 500)
  const following = (...answers: unknown[]) => {
    const asked: string[] = []
    const api = new RetentionApi(
      new ApiClient({
        base: '/api/v1',
        csrf: () => null,
        fetch: async (input, init) => {
          asked.push(`${init?.method} ${String(input)}`)
          return Response.json(answers.shift())
        },
      }),
    )
    return { api, asked }
  }
  const running = { id: 'r1', status: 'running' }
  const done = following(running, running, { ...r, id: 'r1', status: 'done' })
  assert.equal((await done.api.run(false)).messages, 3)
  assert.deepEqual(done.asked, [
    'POST /api/v1/retention/runs',
    'GET /api/v1/retention/runs/r1',
    'GET /api/v1/retention/runs/r1',
  ])
  await assert.rejects(
    following(running, { id: 'r1', status: 'failed', error: 'archive away' }).api.run(true),
    /the retention run failed: archive away/,
  )
})

test('egress and shaping text', () => {
  assert.equal(overrideScope({ source: 'ip1', site: 'google' }), 'ip1 → google')
  assert.equal(overrideScope({ source: null, site: 'google' }), 'every source → google')
  assert.equal(overrideScope({ source: 'ip1', site: null }), 'ip1 → every site')
  assert.equal(limitsText({}), '—')
  assert.equal(
    limitsText({ maxConnections: 2, maxMessageRate: '10/min', other: 1 }),
    'connections 2, message rate 10/min, other 1',
  )
  assert.equal(warmupText(null), 'Done')
  assert.equal(warmupText({ day: 2, lastDay: 30, perHour: null, perDay: null }), 'Day 2 of 30: no cap')
  assert.equal(warmupText({ day: 2, lastDay: 30, perHour: null, perDay: 500 }), 'Day 2 of 30: 500/day')
  const sent = { hour: 0, day: 0 }
  assert.equal(allowanceText({ warmup: null, allowance: null, sent }), 'No cap')
  assert.equal(
    allowanceText({ warmup: { day: 1, lastDay: 2, perHour: 5, perDay: null }, allowance: null, sent }),
    'No cap',
  )
  assert.equal(
    allowanceText({
      warmup: { day: 1, lastDay: 2, perHour: null, perDay: 9 },
      allowance: { hour: null, day: 4 },
      sent,
    }),
    '4 left of 9 today',
  )
  assert.equal(
    allowanceText({ warmup: { day: 1, lastDay: 2, perHour: null, perDay: 9 }, allowance: null, sent }),
    '0 left of 9 today',
  )
})

test('the add-override form keeps only what the action takes', () => {
  const form = {
    source: 'ip1',
    site: ' google ',
    maxConnections: '2',
    maxMessageRate: '100/m',
    maxConnectionRate: '',
    reason: ' slow ',
    duration: '',
  }
  assert.deepEqual(overrideFromForm({ ...form, action: 'throttle' }), {
    action: 'throttle',
    duration: '1h',
    source: 'ip1',
    site: 'google',
    reason: 'slow',
    max_connections: 2,
    max_message_rate: '100/m',
  })
  assert.deepEqual(overrideFromForm({ ...form, action: 'suspend_site', duration: '1d' }), {
    action: 'suspend_site',
    duration: '1d',
    site: 'google',
    reason: 'slow',
  })
  assert.deepEqual(overrideFromForm({ action: 'suspend_source', source: 'ip1', site: 'x' }), {
    action: 'suspend_source',
    duration: '1h',
    source: 'ip1',
  })
  assert.deepEqual(overrideFromForm({}), { action: 'throttle', duration: '1h' })
})

test('bulk queue: names, counts, actions and confirmations', () => {
  const g = { key: 'promo', ready: 1, deferred: 2, leased: 3, quarantined: 4, oldest: 0, nextAttempt: null }
  assert.deepEqual(
    (['suspend', 'retry', 'rebind', 'bounce'] as const).map((a) => affected(a, g)),
    [10, 2, 3, 3],
  )
  assert.equal(groupName('site', null), '(no MX site)')
  assert.equal(groupName('pool', null), '(no egress pool)')
  assert.equal(groupName('campaign', 'promo'), 'promo')
  assert.deepEqual(actionsFor('campaign', null), [])
  assert.deepEqual(actionsFor('tenant', 't1'), ['retry', 'rebind', 'bounce'])
  assert.equal(actionsFor('site', 'google').length, 5)
  assert.deepEqual(targetFromForm({ domain: ' X.Test ', tenant: '', campaign: 'p', by: 'site' }), {
    domain: 'x.test',
    campaign: 'p',
  })
  assert.deepEqual(rowTarget('pool', 'bulk', { campaign: 'p' }), { campaign: 'p', pool: 'bulk' })
  assert.equal(confirmText('bounce', 'campaign', 'promo', 1234), 'Bounce 1,234 items of campaign promo?')
  assert.equal(confirmText('retry', 'domain', 'x.test', 1), 'Retry now 1 item of domain x.test?')
  assert.equal(confirmText('rebind', 'pool', 'bulk', 2, 'warm'), 'Move 2 items of egress pool bulk to pool warm?')
  assert.equal(
    confirmText('rebind', 'pool', 'bulk', 2, null),
    'Move 2 items of egress pool bulk to the default pool selection?',
  )
  assert.equal(confirmText('suspend', 'site', 'google', 5), 'Suspend MX site google (5 queued)?')
  assert.equal(
    confirmText('bounce', 'campaign', 'promo', 3, undefined, 'invalid_recipient'),
    'Bounce up to 3 items of campaign promo failing with invalid_recipient?',
  )
  const c = { ...g, categories: { rate_limit: 7, dns: 1 } }
  assert.equal(affected('bounce', c, 'rate_limit'), 2, 'at most the deferred items')
  assert.equal(affected('retry', c, 'dns'), 1)
  assert.equal(affected('retry', g, 'dns'), 0)
  assert.equal(affected('suspend', c, 'dns'), 10)
  assert.deepEqual(actionsFor('campaign', 'promo', 'dns'), ['retry', 'rebind', 'bounce'])
  assert.equal(categoriesText(c.categories), 'rate_limit 7, dns 1')
  assert.equal(categoriesText(undefined), '—')
  assert.ok(CATEGORIES.includes('reputation'))
})

test('findAddress reads every page of the search for the exact name or address', async () => {
  const p = (name: string, emails: string[] = []) => ({ id: name, name, emails }) as unknown as Principal
  const pages: Record<string, { items: Principal[]; next: string | null }> = {
    '': { items: [p('hal@x.test'), p('sal')], next: 'c1' },
    c1: { items: [p('al', ['Al@x.test'])], next: null },
  }
  const asked: string[] = []
  const api = new ApiClient({
    base: 'https://admin.test/api/v1',
    csrf: () => null,
    fetch: async (url) => {
      const q = new URL(url).searchParams
      asked.push(q.get('after') ?? '')
      return Response.json(pages[q.get('after') ?? ''])
    },
  })
  const directory = new DirectoryApi(api)
  assert.equal((await directory.findAddress('al@X.test'))?.id, 'al')
  assert.deepEqual(asked, ['', 'c1'])
  assert.equal((await directory.findAddress('hal@x.test'))?.id, 'hal@x.test')
  assert.equal(await directory.findAddress('nobody@x.test'), undefined)
})

test('kindsPage: pages of several kinds at once, until each kind is done', async () => {
  const p = (name: string) => ({ id: name, name, emails: [] }) as unknown as Principal
  const asked: string[] = []
  const principals = async (q: PrincipalQuery = {}) => {
    asked.push(`${q.kind}:${q.after ?? ''}`)
    if (q.kind === 'group') return q.after ? { items: [p('g2')], next: null } : { items: [p('g1')], next: 'g' }
    return { items: [p('l1')], next: null }
  }
  const first = await kindsPage(principals, ['group', 'list'], 2, undefined)
  assert.deepEqual(
    first.items.map((x) => x.id),
    ['g1', 'l1'],
  )
  const second = await kindsPage(principals, ['group', 'list'], 2, first.next ?? undefined)
  assert.deepEqual([second.items.map((x) => x.id), second.next], [['g2'], null])
  assert.deepEqual(asked, ['group:', 'list:', 'group:g'])
})

test("the storage client reads an account's usage and the store jobs from their routes", async () => {
  const seen: string[] = []
  const api = new StorageApi(
    new ApiClient({
      base: '/api/v1',
      csrf: () => null,
      fetch: async (input) => {
        seen.push(input)
        return Response.json(
          input.endsWith('/maintenance')
            ? {
                gc: { lastRunAt: 1, lastOkAt: 1, lastError: null },
                sweep: { lastRunAt: null, lastOkAt: null, lastError: null },
              }
            : { used: 1, limit: null, mail: { bytes: 1, messages: 1 }, files: { bytes: 0, nodes: 0 }, maxNodes: null },
        )
      },
    }),
  )
  assert.equal((await api.usage('p/1')).used, 1)
  assert.equal((await api.maintenance()).gc.lastOkAt, 1)
  assert.deepEqual(seen, ['/api/v1/store/usage/p%2F1', '/api/v1/store/maintenance'])
})

test('usage rows: the pool against its limit, then mail and files, each in a size and a count', () => {
  const usage = {
    used: 1.5 * 1024 ** 3,
    limit: 5 * 1024 ** 3,
    mail: { bytes: 300 * 1024 ** 2, messages: 12_000 },
    files: { bytes: 1.2 * 1024 ** 3, nodes: 340 },
    maxNodes: 1_000_000,
  }
  assert.deepEqual(usageRows(usage), [
    { label: 'Used', value: '1.5 GB of 5 GB' },
    { label: 'Mail', value: '300 MB, 12,000 messages' },
    { label: 'Files', value: '1.2 GB, 340 items of 1,000,000' },
  ])
  assert.deepEqual(
    usageRows({
      ...usage,
      limit: null,
      maxNodes: null,
      mail: { bytes: 0, messages: 1 },
      files: { bytes: 0, nodes: 1 },
    }),
    [
      { label: 'Used', value: '1.5 GB (no limit)' },
      { label: 'Mail', value: '0 B, 1 message' },
      { label: 'Files', value: '0 B, 1 item' },
    ],
  )
})

test('a store job reads as never run, ran, or failed with its last success', () => {
  const now = Date.UTC(2026, 11, 21, 12)
  const hours = (h: number) => now - h * 3_600_000
  const never = { lastRunAt: null, lastOkAt: null, lastError: null, intervalMs: 1 }
  assert.equal(jobText(never, now), 'Has not run yet')
  assert.equal(jobText({ ...never, intervalMs: 0 }, now), 'Turned off')
  assert.equal(jobFailing(never), false)
  const ok = { lastRunAt: hours(3), lastOkAt: hours(3), lastError: null, intervalMs: 1 }
  assert.equal(jobText(ok, now), 'Ran 3 h ago')
  assert.equal(jobFailing(ok), false)
  const failing = { lastRunAt: hours(1), lastOkAt: hours(25), lastError: 'blob store unreachable', intervalMs: 1 }
  assert.equal(jobText(failing, now), 'Failed 1 h ago: blob store unreachable (last succeeded 1 d ago)')
  assert.equal(jobFailing(failing), true)
  assert.equal(
    jobText({ lastRunAt: hours(1), lastOkAt: null, lastError: 'disk full', intervalMs: 1 }, now),
    'Failed 1 h ago: disk full (never succeeded)',
  )
})

test('the dashboard banner names failing storage cleanup without a link', () => {
  const none = {
    lists: 0,
    heldLists: [],
    dns: 0,
    certificates: 0,
    blocklists: 0,
    password: 0,
    video: 0,
    videoPages: [],
    total: 0,
  }
  assert.deepEqual(attention(none), [])
  assert.deepEqual(attention({ ...none, storage: 0 }), [])
  assert.deepEqual(attention({ ...none, storage: 1, total: 1 }), [
    { label: 'Storage cleanup is failing', href: null, detail: 'See Storage below.' },
  ])
})

test('AuthClient sends whether to keep the session with a password and with a passkey; the default is not to', async () => {
  const bodies: Record<string, unknown>[] = []
  const auth = new AuthClient('/auth', async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return Response.json({ csrfToken: 'c' })
  })
  const passkey = { id: 'k', type: 'public-key', response: {} } as never
  await auth.login({ username: 'a', password: 'b' })
  await auth.login({ username: 'a', password: 'b', remember: true })
  await auth.passkeyLogin(passkey)
  await auth.passkeyLogin(passkey, true)
  assert.deepEqual(
    bodies.map((b) => b.remember),
    [false, true, false, true],
  )
})
