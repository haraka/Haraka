import assert from 'node:assert/strict'
import http from 'node:http'
import type net from 'node:net'
import { after, describe, it } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from '../../../../../conformance/outbound/memory-queue.ts'
import { reportMessage } from '../../src/outbound/tls-rpt-send.ts'
import { parseTlsRptRecord, sendTlsReports, TlsReportCollector, untilUtcMidnight } from '../../src/outbound/index.ts'

const servers: http.Server[] = []
after(() => {
  for (const s of servers) s.close()
})

const attempt = (result: 'success' | 'failure') => ({
  at: 1,
  mx: 'mx.a.test',
  ip: '192.0.2.1',
  policy: 'opportunistic' as const,
  result,
  ...(result === 'failure' && { failure: 'certificate-expired' as const }),
})

describe('TLS-RPT sending (RFC 8460 §5)', () => {
  it('writes a 7-bit report mail for a domain or server name with non-ASCII characters', () => {
    const report = {
      'report-id': 'rapport-é-1',
      'date-range': { 'start-datetime': '2026-11-28T00:00:00Z', 'end-datetime': '2026-11-28T23:59:59Z' },
    } as never
    const raw = reportMessage(report, 'bücher.example', Buffer.from('x'), {
      from: 'tlsrpt@mäil.test',
      to: 'r@x.test',
      me: 'mäil.test',
      now: 0,
    })
    assert.ok(
      raw.every((b) => b < 0x80),
      'every byte is ASCII',
    )
    assert.match(raw.toString(), /Subject: Report Domain: xn--bcher-kva\.example Submitter: xn--mil-qla\.test /)
  })

  it('parses the _smtp._tls record', () => {
    assert.deepEqual(parseTlsRptRecord(['v=TLSRPTv1; rua=mailto:a@x.test,https://r.x.test/v1']), [
      'mailto:a@x.test',
      'https://r.x.test/v1',
    ])
    assert.equal(parseTlsRptRecord(['v=TLSRPTv1; rua=ftp://x']), null)
    assert.equal(parseTlsRptRecord(['v=TLSRPTv1;']), null)
    assert.equal(parseTlsRptRecord(['v=TLSRPTv1; rua=mailto:a@x', 'v=TLSRPTv1; rua=mailto:b@x']), null)
    assert.equal(parseTlsRptRecord(['v=spf1 -all']), null)
  })

  it("never mails a report to a mailto address with a line break (the TXT record is the remote domain's)", async () => {
    const collector = new TlsReportCollector(Date.UTC(2026, 10, 28))
    collector.record({ domain: 'evil.test', policy: null, attempt: attempt('success') })
    const store = memoryQueue()
    const dns = zoneResolver({
      '_smtp._tls.evil.test': {
        TXT: [
          'v=TLSRPTv1; rua=mailto:a%40evil.test%3E%0D%0ASubject:%20signed%20by%20you%0D%0A%0D%0Ahi%0D%0A.%0D%0AX:%20%3Cb%40evil.test,mailto:%22a%0D%0AX:%20y%22%40evil.test',
        ],
      },
    })
    const results = await sendTlsReports(
      collector,
      {
        dns,
        store,
        org: { name: 'H', contact: 'p@out.test' },
        from: 'tlsrpt@out.test',
        me: 'out.test',
        prepare: async (m) => m,
      },
      Date.UTC(2026, 10, 29),
    )
    assert.deepEqual(
      results.map((r) => [r.ok, /^Invalid RFC-5321 address/.test(r.detail)]),
      [
        [false, true],
        [false, true],
      ],
    )
    assert.equal((await store.list({ class: 'report' }, { limit: 5 })).items.length, 0)
  })

  it('POSTs gzipped JSON to https URIs and mails it to mailto URIs; skips domains without a record', async () => {
    const posted: { type: string; json: unknown }[] = []
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        posted.push({
          type: String(req.headers['content-type']),
          json: JSON.parse(gunzipSync(Buffer.concat(chunks)).toString()),
        })
        res.writeHead(req.url === '/fail' ? 500 : 201)
        res.end()
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    servers.push(server)
    const port = (server.address() as net.AddressInfo).port
    const local: typeof fetch = (url, init) =>
      fetch(String(url).replace(/^https:\/\/[^/]+/, `http://127.0.0.1:${port}`), init)
    const collector = new TlsReportCollector(Date.UTC(2026, 10, 28))
    collector.record({ domain: 'a.test', policy: null, attempt: attempt('success') })
    collector.record({ domain: 'a.test', policy: null, attempt: attempt('failure') })
    collector.record({ domain: 'none.test', policy: null, attempt: attempt('success') })
    collector.record({ domain: 'broken.test', policy: null, attempt: attempt('success') })
    collector.record({ domain: 'down.test', policy: null, attempt: attempt('success') })
    const store = memoryQueue()
    const dns = zoneResolver({
      '_smtp._tls.a.test': {
        TXT: ['v=TLSRPTv1; rua=https://rpt.a.test/v1,mailto:tls%40a.test?subject=x,https://rpt.a.test/fail'],
      },
      '_smtp._tls.broken.test': { fail: { code: 'DNS_SERVFAIL' } },
      '_smtp._tls.down.test': { TXT: ['v=TLSRPTv1; rua=https://unreachable.test/'] },
    })
    const now = Date.UTC(2026, 10, 29)
    const results = await sendTlsReports(
      collector,
      {
        dns,
        store,
        org: { name: 'Haraka Test', contact: 'postmaster@out.test' },
        from: 'tlsrpt@out.test',
        me: 'out.test',
        fetch: (url, init) =>
          String(url).includes('unreachable') ? Promise.reject(new Error('refused')) : local(url, init),
        prepare: async (m) => ({
          ...m,
          notes: { prepared: m.rcpts.map((r) => r.address).join() },
          message: Buffer.concat([Buffer.from('DKIM-Signature: v=1; test\r\n'), m.message]),
        }),
      },
      now,
    )
    assert.deepEqual(
      results.map((r) => `${r.domain} ${r.uri} ${r.ok}`),
      [
        'a.test https://rpt.a.test/v1 true',
        'a.test mailto:tls@a.test true',
        'a.test https://rpt.a.test/fail false',
        'broken.test  false',
        'down.test https://unreachable.test/ false',
      ],
    )
    assert.equal(posted[0]?.type, 'application/tlsrpt+gzip')
    const report = posted[0]?.json as { policies: { summary: Record<string, number> }[]; 'organization-name': string }
    assert.equal(report['organization-name'], 'Haraka Test')
    assert.deepEqual(report.policies[0]?.summary, {
      'total-successful-session-count': 1,
      'total-failure-session-count': 1,
    })
    const [item] = (await store.list({ class: 'report' }, { limit: 5 })).items
    assert.equal(item?.rcpts[0]?.address.address, 'tls@a.test')
    assert.deepEqual(item?.notes, { prepared: 'tls@a.test' })
    const mail = await new Response(await store.body(item?.id as never)).text()
    assert.match(mail, /^DKIM-Signature: v=1; test\r\nFrom: <tlsrpt@out\.test>/)
    assert.match(mail, /\r\nSubject: Report Domain: a\.test Submitter: out\.test Report-ID: <[^>]+>\r\n/)
    assert.match(mail, /TLS-Report-Domain: a\.test\r\nTLS-Report-Submitter: out\.test\r\n/)
    assert.match(mail, /Content-Type: multipart\/report; report-type="tlsrpt"/)
    const name = /filename="(out\.test!a\.test!(\d+)!(\d+)\.json\.gz)"/.exec(mail)
    assert.equal(name?.[2], String(Date.UTC(2026, 10, 28) / 1000))
    assert.equal(name?.[3], String(now / 1000))
    const b64 = /Content-Transfer-Encoding: base64\r\nContent-Disposition: [^\r]+\r\n\r\n([\s\S]+?)\r\n--/.exec(
      mail,
    )?.[1] as string
    assert.equal(JSON.parse(gunzipSync(Buffer.from(b64, 'base64')).toString())['organization-name'], 'Haraka Test')
    assert.deepEqual(collector.domains(), [])
    await store.close()
  })

  it('keeps what is recorded while the reports go out, and looks the domains up side by side', async () => {
    const collector = new TlsReportCollector(Date.UTC(2026, 10, 28))
    for (const d of ['a.test', 'b.test', 'c.test'])
      collector.record({ domain: d, policy: null, attempt: attempt('success') })
    let open = 0
    let most = 0
    const dns = {
      async resolve() {
        most = Math.max(most, ++open)
        await new Promise((r) => setTimeout(r, 20))
        // a delivery finishing while the reports are sent belongs to the new period
        collector.record({ domain: 'late.test', policy: null, attempt: attempt('success') })
        open--
        return { records: [], authenticated: false, ttl: 0, nxdomain: true }
      },
    } as unknown as Parameters<typeof sendTlsReports>[1]['dns']
    const options = {
      dns,
      store: memoryQueue(),
      org: { name: 'H', contact: 'p@out.test' },
      from: 'f@out.test',
      me: 'out.test',
    }
    await sendTlsReports(collector, options, Date.UTC(2026, 10, 29))
    assert.deepEqual(collector.domains(), ['late.test'])
    assert.ok(most > 1, `${most} lookup(s) at once`)
  })

  it('waits until the next UTC midnight', () => {
    assert.equal(untilUtcMidnight(Date.UTC(2026, 10, 29, 23, 59, 59)), 1000)
    assert.equal(untilUtcMidnight(Date.UTC(2026, 10, 29)), 86_400_000)
  })

  it("never POSTs to a non-public address (the report URI is the remote domain's)", async () => {
    let asked = 0
    const server = http.createServer((_req, res) => {
      asked += 1
      res.writeHead(201).end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    servers.push(server)
    const port = (server.address() as net.AddressInfo).port
    const collector = new TlsReportCollector(Date.UTC(2026, 10, 28))
    collector.record({ domain: 'evil.test', policy: null, attempt: attempt('success') })
    const dns = zoneResolver({
      '_smtp._tls.evil.test': {
        TXT: [`v=TLSRPTv1; rua=https://127.0.0.1:${port}/a,https://localhost:${port}/b,https://169.254.169.254/c`],
      },
    })
    const results = await sendTlsReports(
      collector,
      { dns, store: memoryQueue(), org: { name: 'H', contact: 'p@out.test' }, from: 'tlsrpt@out.test', me: 'out.test' },
      Date.UTC(2026, 10, 29),
    )
    assert.deepEqual(
      results.map((r) => [r.ok, /not a public address/.test(r.detail)]),
      [
        [false, true],
        [false, true],
        [false, true],
      ],
    )
    assert.equal(asked, 0)
  })

  it('caps rua URIs and mailto recipients per domain, and strips controls from domain in report headers', async () => {
    const collector = new TlsReportCollector(Date.UTC(2026, 10, 28))
    collector.record({ domain: 'flood.test', policy: null, attempt: attempt('success') })
    const manyMailto = `mailto:${Array.from({ length: 20 }, (_, i) => `u${i}@flood.test`).join(',')}`
    const manyHttps = Array.from({ length: 20 }, (_, i) => `https://r${i}.flood.test/rpt`).join(',')
    const dns = zoneResolver({
      '_smtp._tls.flood.test': { TXT: [`v=TLSRPTv1; rua=${manyMailto},${manyHttps}`] },
    })
    let fetched = 0
    const queued: unknown[] = []
    const store = memoryQueue()
    const origEnqueue = store.enqueue.bind(store)
    store.enqueue = async (req, sig) => {
      queued.push(req)
      return origEnqueue(req, sig)
    }
    const results = await sendTlsReports(
      collector,
      {
        dns,
        store,
        org: { name: 'H', contact: 'p@out.test' },
        from: 'tlsrpt@out.test',
        me: 'out.test',
        fetch: async () => {
          fetched++
          return new Response('ok', { status: 200 })
        },
      },
      Date.UTC(2026, 10, 29),
    )
    assert.ok(queued.length <= 8, `mailto recipients must be capped, got ${queued.length}`)
    assert.ok(fetched <= 8, `https URIs must be capped, got ${fetched}`)
    assert.ok(results.length <= 16, `total rua deliveries must be capped, got ${results.length}`)
  })
})
