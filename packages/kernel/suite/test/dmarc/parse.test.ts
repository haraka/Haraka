import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { MAX_COMPRESSED, type ParseResult, parseDmarcReportMail } from '../../src/dmarc/parse.ts'
import { parseReportXml } from '../../src/dmarc/report-xml.ts'
import { extractXml, oracle } from './oracle.ts'
import { emlFiles, FIXTURES, gzipMail, reportMail, xmlFixture, xmlFixtureNames, zip, zipMail } from './support.ts'

async function parsed(raw: Uint8Array) {
  const r = await parseDmarcReportMail(raw)
  assert.ok(r.ok, r.ok ? '' : `${r.reason}: ${r.detail}`)
  return r
}

async function refused(raw: Uint8Array, reason: string) {
  const r: ParseResult = await parseDmarcReportMail(raw)
  assert.equal(r.ok, false, 'parsed')
  assert.equal(r.ok ? '' : r.reason, reason, r.ok ? '' : r.detail)
}

const SECOND = 1000
const BEGIN = 1767139200 * SECOND
const END = 1767225599 * SECOND

describe('the reports of the big reporters', () => {
  test('google: three records, an IPv6 source, a reason, DKIM and SPF results', async () => {
    const { report, records, skipped } = await parsed(gzipMail(xmlFixture('google')))
    assert.deepEqual(report, {
      org: 'google.com',
      reportId: '13573046641949384531',
      email: 'noreply-dmarc-support@google.com',
      begin: BEGIN,
      end: END,
      domain: 'example.com',
      adkim: 'r',
      aspf: 'r',
      p: 'none',
      sp: 'none',
      pct: 100,
    })
    assert.equal(skipped, 0)
    assert.deepEqual(
      records.map((r) => [r.sourceIp, r.count, r.disposition, r.dkimAligned, r.spfAligned]),
      [
        ['203.0.113.7', 155, 'none', true, true],
        ['198.51.100.23', 2, 'quarantine', false, false],
        ['2001:db8:85a3::8a2e:370:7334', 4, 'none', false, true],
      ],
    )
    assert.equal(records[1]?.reason, 'other/forwarded')
    assert.equal(records[0]?.headerFrom, 'example.com')
    assert.deepEqual(records[0]?.auth, [
      { kind: 'dkim', domain: 'example.com', selector: 's2026', result: 'pass' },
      { kind: 'spf', domain: 'example.com', selector: null, result: 'pass' },
    ])
  })

  test('yahoo: `identities` for `identifiers`, a partial pct, softfail', async () => {
    const { report, records } = await parsed(gzipMail(xmlFixture('yahoo')))
    assert.equal(report.org, 'Yahoo')
    assert.equal(report.p, 'quarantine')
    assert.equal(report.pct, 50)
    assert.equal(records[0]?.headerFrom, 'example.com')
    assert.equal(records[1]?.auth[0]?.result, 'softfail')
  })

  test('microsoft: the envelope_from and a local_policy reason', async () => {
    const { records } = await parsed(gzipMail(xmlFixture('microsoft')))
    assert.equal(records[0]?.envelopeFrom, 'example.com')
    assert.equal(records[0]?.reason, 'local_policy/arc=pass')
    assert.equal(records[1]?.disposition, 'reject')
    assert.equal(records[1]?.envelopeFrom, 'spoof.example.org')
  })

  test('the 2.0 namespace reads like the RFC 7489 names', async () => {
    const { report, records } = await parsed(gzipMail(xmlFixture('dmarc2')))
    assert.equal(report.org, 'example.org Reports')
    assert.equal(records.length, 1)
    assert.equal(records[0]?.count, 9)
  })

  test("a zero begin date is dmarcagg.py's 'a long time ago'", async () => {
    const { report } = await parsed(gzipMail(xmlFixture('zero-date')))
    assert.equal(report.begin, 1328176549 * SECOND)
    assert.equal(report.end, END)
  })

  test('hardfail is fail; an empty DKIM domain is dropped', async () => {
    const { records } = await parsed(gzipMail(xmlFixture('hardfail')))
    assert.deepEqual(records[0]?.auth, [
      { kind: 'dkim', domain: 'example.com', selector: 'sel', result: 'none' },
      { kind: 'spf', domain: 'example.com', selector: null, result: 'fail' },
    ])
  })

  test('IPv4 and IPv6 sources are kept as text, lower case', async () => {
    const { records } = await parsed(gzipMail(xmlFixture('ipv6')))
    assert.deepEqual(
      records.map((r) => r.sourceIp),
      ['2001:db8::1', '::ffff:192.0.2.1'],
    )
  })

  test('twenty records, each with its own results', async () => {
    const { records } = await parsed(gzipMail(xmlFixture('multi-record')))
    assert.equal(records.length, 20)
    assert.equal(
      records.reduce((n, r) => n + r.count, 0),
      210,
    )
    assert.equal(records[2]?.auth[0]?.result, 'fail')
  })

  test('unknown values are null, unusable records are skipped, a record without auth_results is kept', async () => {
    const { report, records, skipped } = await parsed(gzipMail(xmlFixture('odd-values')))
    assert.equal(report.pct, null)
    assert.equal(skipped, 3)
    assert.equal(records.length, 2)
    assert.equal(records[0]?.disposition, null)
    assert.equal(records[0]?.dkimAligned, null)
    assert.deepEqual(
      records[0]?.auth.map((a) => a.result),
      [null, 'pass', 'pass', null],
    )
    assert.deepEqual(records[1]?.auth, [])
    assert.equal(records[1]?.dkimAligned, null)
  })

  test('entities, CDATA, comments and unknown elements', async () => {
    const { report, records } = await parsed(gzipMail(xmlFixture('xml-features')))
    assert.equal(report.org, 'Tom & Jerry Ltd')
    assert.equal(report.reportId, 'x<1>')
    assert.equal(records[0]?.headerFrom, 'example.com')
  })

  test('an XML declaration naming ISO-8859-1', async () => {
    const { report } = await parsed(gzipMail(xmlFixture('latin1')))
    assert.equal(report.org, 'Café Reporter')
  })

  test('a report without records, and a subdomain policy domain', async () => {
    assert.equal((await parsed(gzipMail(xmlFixture('no-records')))).records.length, 0)
    assert.equal((await parsed(gzipMail(xmlFixture('subdomain')))).report.domain, 'mail.example.com')
    assert.equal((await parsed(gzipMail(xmlFixture('wrong-policy-domain')))).report.domain, 'other.example')
  })
})

describe('where the report is', () => {
  const xml = xmlFixture('google')

  test('in a zip, a raw XML part, or an octet-stream named .gz', async () => {
    assert.equal((await parsed(zipMail(xml))).records.length, 3)
    assert.equal((await parsed(reportMail({ type: 'text/xml', data: xml }))).records.length, 3)
    assert.equal(
      (
        await parsed(
          reportMail({
            type: 'application/octet-stream',
            filename: 'amazonses.com!example.com!1!2.xml.gz',
            data: gzipSync(xml),
          }),
        )
      ).records.length,
      3,
    )
  })

  test('the label decides: a zip labelled gzip is refused', async () => {
    await refused(reportMail({ type: 'application/gzip', data: zip([{ name: 'r.xml', data: xml }]) }), 'bad-gzip')
  })

  test('the first of the attachments that is a gzip or zip is read, whatever else is attached', async () => {
    const other = Buffer.from('<feedback/>')
    const mail = Buffer.from(
      [
        reportMail({ type: 'application/xml', data: other })
          .toString()
          .replace(/--dmarc-test-boundary--\r\n$/, ''),
      ]
        .concat(gzipMail(xml).toString().split('--dmarc-test-boundary\r\n').slice(2))
        .join('--dmarc-test-boundary\r\n'),
    )
    assert.equal((await parsed(mail)).records.length, 3)
  })

  test('the first entry of a zip is read', async () => {
    const mail = reportMail({
      type: 'application/zip',
      data: zip([
        { name: 'a.xml', data: xml },
        { name: 'b.xml', data: Buffer.from('<junk/>') },
      ]),
    })
    assert.equal((await parsed(mail)).records.length, 3)
  })

  test('a plain element is found first, then the namespaced one, at every level', async () => {
    const ns = 'xmlns:a="urn:ietf:params:xml:ns:dmarc-2.0"'
    const record = (prefix: string, ip: string) =>
      `<${prefix}record><${prefix}row><${prefix}source_ip>${ip}</${prefix}source_ip><${prefix}count>1</${prefix}count><${prefix}policy_evaluated><${prefix}disposition>none</${prefix}disposition></${prefix}policy_evaluated></${prefix}row></${prefix}record>`
    const doc = (records: string) =>
      `<feedback ${ns}><a:report_metadata><a:org_name>x</a:org_name><a:report_id>1</a:report_id><a:date_range><a:begin>1</a:begin><a:end>2</a:end></a:date_range></a:report_metadata><policy_published><domain>example.com</domain><a:domain>other.example</a:domain><p>none</p></policy_published>${records}</feedback>`
    const ips = async (records: string) =>
      (await parsed(reportMail({ type: 'application/xml', data: Buffer.from(doc(records)) }))).records.map(
        (r) => r.sourceIp,
      )
    assert.deepEqual(await ips(record('a:', '192.0.2.1')), ['192.0.2.1'])
    assert.deepEqual(await ips(record('a:', '192.0.2.1') + record('', '192.0.2.2')), ['192.0.2.2'])
    const { report } = await parsed(reportMail({ type: 'application/xml', data: Buffer.from(doc('')) }))
    assert.equal(report.domain, 'example.com')
    assert.equal(report.org, 'x')
  })

  test('a DOCTYPE without an internal subset is read past', async () => {
    const data = Buffer.concat([
      Buffer.from('<?xml version="1.0"?>\n<!DOCTYPE feedback SYSTEM "dmarc.dtd">\n'),
      xml.subarray(xml.indexOf('<feedback')),
    ])
    assert.equal((await parsed(reportMail({ type: 'application/xml', data }))).records.length, 3)
  })

  test('a stored zip entry', async () => {
    const mail = reportMail({ type: 'application/zip', data: zip([{ name: 'r.xml', data: xml, stored: true }]) })
    assert.equal((await parsed(mail)).records.length, 3)
  })

  test('the report id of the subject stands in for a missing one', async () => {
    const noId = Buffer.from(xml.toString().replace(/<report_id>.*<\/report_id>/, ''))
    await refused(gzipMail(noId, { subject: 'Report Domain: example.com' }), 'missing-field')
    const r = await parsed(
      gzipMail(noId, { subject: 'Report Domain: example.com Submitter: x.example Report-ID: <from-subject-1>' }),
    )
    assert.equal(r.report.reportId, 'from-subject-1')
  })
})

describe('what is not a report, and what cannot be read', () => {
  const xml = xmlFixture('google')

  test('a mail without an attachment', async () => {
    await refused(reportMail(null, { subject: 'lunch?' }), 'not-a-report')
    await refused(reportMail(null), 'no-attachment')
    await refused(
      reportMail({ type: 'image/png', filename: 'x.png', data: Buffer.from('png') }, { subject: 'photo' }),
      'not-a-report',
    )
  })

  test('a truncated gzip', async () => {
    const gz = gzipSync(xml)
    await refused(reportMail({ type: 'application/gzip', data: gz.subarray(0, gz.length - 30) }), 'bad-gzip')
  })

  test('gzip, zip and XML labels on other bytes', async () => {
    await refused(reportMail({ type: 'application/gzip', data: Buffer.from('not gzip') }), 'bad-gzip')
    await refused(reportMail({ type: 'application/zip', data: Buffer.from('not a zip') }), 'bad-zip')
    await refused(reportMail({ type: 'application/xml', data: Buffer.from('<feedback>') }), 'bad-xml')
  })

  test('a gzip bomb: 60 MiB of one byte in a few kilobytes', async () => {
    const bomb = gzipSync(Buffer.alloc(60 * 1024 * 1024, 'a'))
    assert.ok(bomb.length < 100_000)
    await refused(reportMail({ type: 'application/gzip', data: bomb }), 'too-large')
  })

  test('the ratio: 1 MiB from 1 KiB is refused though far below the absolute cap', async () => {
    const data = gzipSync(Buffer.alloc(1024 * 1024, 'a'))
    assert.ok(data.length < 2048)
    await refused(reportMail({ type: 'application/gzip', data }), 'too-large')
  })

  test('a zip bomb: the entry declares and delivers more than the limit', async () => {
    const data = zip([{ name: 'r.xml', data: Buffer.alloc(60 * 1024 * 1024, 'a') }])
    await refused(reportMail({ type: 'application/zip', data }), 'too-large')
  })

  test('a mail without a Subject, a zip method that is not stored or deflate, a damaged deflate stream', async () => {
    const bare = gzipMail(xml)
      .toString()
      .replace(/^Subject:.*\r\n/m, '')
    assert.equal((await parsed(Buffer.from(bare))).records.length, 3)
    const data = zip([{ name: 'r.xml', data: xml }])
    const eocd = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    const central = data.readUInt32LE(eocd + 16)
    const method = Buffer.from(data)
    method.writeUInt16LE(12, central + 10)
    await refused(reportMail({ type: 'application/zip', data: method }), 'bad-zip')
    const damaged = Buffer.from(data)
    damaged.fill(0xff, 30 + 'r.xml'.length, 30 + 'r.xml'.length + 8)
    await refused(reportMail({ type: 'application/zip', data: damaged }), 'bad-zip')
  })

  test('a zip whose entry is not the size it declares', async () => {
    const data = zip([{ name: 'r.xml', data: xml }])
    const eocd = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    const central = data.readUInt32LE(eocd + 16)
    data.writeUInt32LE(100, central + 24)
    await refused(reportMail({ type: 'application/zip', data }), 'bad-zip')
  })

  test('an empty zip, an encrypted entry, a damaged one', async () => {
    await refused(reportMail({ type: 'application/zip', data: zip([]) }), 'bad-zip')
    const data = zip([{ name: 'r.xml', data: xml }])
    const eocd = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    const central = data.readUInt32LE(eocd + 16)
    const encrypted = Buffer.from(data)
    encrypted.writeUInt16LE(1, central + 8)
    await refused(reportMail({ type: 'application/zip', data: encrypted }), 'bad-zip')
    const damaged = Buffer.from(data)
    damaged.writeUInt32LE(0, central + 16)
    await refused(reportMail({ type: 'application/zip', data: damaged }), 'bad-zip')
    await refused(reportMail({ type: 'application/zip', data: data.subarray(0, 40) }), 'bad-zip')
  })

  test('an attachment over the compressed cap', async () => {
    const data = gzipSync(Buffer.alloc(MAX_COMPRESSED + 1024, 1), { level: 0 })
    await refused(reportMail({ type: 'application/gzip', data }), 'too-large')
  })

  test('a DOCTYPE: entity bombs and external entities are refused, not expanded', async () => {
    await refused(gzipMail(xmlFixture('entity-bomb')), 'bad-xml')
    await refused(gzipMail(xmlFixture('external-entity')), 'bad-xml')
  })

  test('not a feedback document, a bad end date, a missing policy', async () => {
    await refused(gzipMail(xmlFixture('not-dmarc')), 'not-dmarc')
    await refused(gzipMail(xmlFixture('bad-end-date')), 'bad-date')
    await refused(gzipMail(xmlFixture('missing-policy')), 'missing-field')
  })

  test('malformed XML', async () => {
    for (const bad of [
      '<!ELEMENT feedback ANY><feedback/>',
      '<feedback><a b="x<y"/></feedback>',
      '<feedback><a b/></feedback>',
      "<feedback><a b='x></feedback>",
      '<feedback></ feedback',
      '<feedback><x:y/></feedback>',
      '<feedback><![CDATA[x</feedback>',
      '<feedback><?pi</feedback>',
      '<feedback><a></b></feedback>',
      '<feedback>',
      '<feedback a=1></feedback>',
      '<feedback>&nbsp;</feedback>',
      '<feedback>&#0;</feedback>',
      '<feedback>&amp</feedback>',
      '<feedback><!-- x</feedback>',
      'text<feedback/>',
      '<feedback/><feedback/>',
      '',
    ])
      await refused(reportMail({ type: 'application/xml', data: Buffer.from(bad) }), 'bad-xml')
  })

  test('an XML declaration naming an encoding the platform does not know is read as UTF-8', async () => {
    const data = Buffer.from(xml.toString().replace('encoding="UTF-8"', 'encoding="x-nonsense"'))
    assert.equal((await parsed(reportMail({ type: 'application/xml', data }))).records.length, 3)
  })

  test('more records than the cap', () => {
    assert.throws(() => parseReportXml(xmlFixture('multi-record'), { maxRecords: 5 }), /more than 5 records/)
  })

  test('elements nested past the depth limit', async () => {
    await refused(
      reportMail({ type: 'application/xml', data: Buffer.from(`<feedback>${'<a>'.repeat(40)}`) }),
      'bad-xml',
    )
  })
})

describe('mail files in a directory', () => {
  test('every committed .eml parses', async () => {
    const files = emlFiles(`${FIXTURES}/mail`)
    assert.ok(files.length >= 6)
    for (const f of files) await parsed(f.raw)
  })

  // DMARC_SAMPLES: a directory of real reports, not in the repository; the test is silent without it
  test('every .eml of DMARC_SAMPLES parses', { skip: !process.env.DMARC_SAMPLES }, async () => {
    for (const f of emlFiles(process.env.DMARC_SAMPLES)) {
      const r = await parseDmarcReportMail(f.raw)
      assert.ok(r.ok, `${f.name}: ${r.ok ? '' : `${r.reason} ${r.detail}`}`)
    }
  })

  test('every XML fixture is read or refused as dmarcagg.py would', () => {
    assert.ok(xmlFixtureNames().length >= 12)
    for (const name of xmlFixtureNames()) {
      const xml = xmlFixture(name)
      const expected = oracle(xml)
      let got: { report: unknown; records: unknown[] } | null = null
      try {
        const r = parseReportXml(xml)
        got = { report: r.report, records: [...r.records] }
      } catch {}
      assert.deepEqual(got, expected, name)
    }
  })

  test('the mail files agree with the oracle too', async () => {
    const files = [...emlFiles(`${FIXTURES}/mail`), ...emlFiles(process.env.DMARC_SAMPLES)]
    for (const f of files) {
      const xml = extractXml(f.raw)
      assert.ok(xml, f.name)
      const expected = oracle(xml, null)
      const r = await parseDmarcReportMail(f.raw)
      const got = r.ok ? { report: r.report, records: [...r.records] } : null
      // the subject's Report-ID stands in where the XML has none; the oracle takes none
      if (expected === null && got !== null) continue
      assert.deepEqual(got, expected, f.name)
    }
  })
})
