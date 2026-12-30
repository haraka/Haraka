import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { migrate, openSqliteDb, SqlDirectory } from '#auth'
import { createDeliverService, type RecipientOutcome } from '#deliver'
import { createSieveRunner, metadataScriptStore } from '#sieve'
import type { AccountId, DnsAnswer, DnsResolver, DomainName } from 'haraka/core'
import { uidRange } from '#store'
import { authenticatedBy, createIntake, type DmarcReportsConfig } from '../../src/dmarc/intake.ts'
import { createRuaLookup } from '../../src/dmarc/rua.ts'
import { createDmarcStore } from '../../src/dmarc/store.ts'
import { logger, makeItem, memoryStore } from '../deliver/support/harness.ts'
import { gzipMail, reportMail, xmlFixture } from './support.ts'
import { gzipSync } from 'node:zlib'

/** Mail to a report address through the real directory, delivery, Sieve and store, with the report store in memory. */
const db = openSqliteDb(':memory:')
const directory = new SqlDirectory({ db, separators: '+' })
const store = memoryStore()
const reports = createDmarcStore(db)
const scripts = metadataScriptStore(store)
const sent: unknown[] = []
const config: { -readonly [K in keyof DmarcReportsConfig]: DmarcReportsConfig[K] } = {
  enabled: true,
  keep_days: 400,
  folder: 'DMARC reports',
  max_report_bytes: 1 << 20,
}
const records: Record<string, string[]> = {
  '_dmarc.example.com': [
    'v=DMARC1; p=none; rua=mailto:postmaster@example.com!10m,mailto:Reports%40example.com,mailto:alice@example.com',
  ],
  '_dmarc.off.example': ['v=DMARC1; p=none; rua=mailto:postmaster@off.example'],
  '_dmarc.plain.example': ['v=DMARC1; p=none; rua=mailto:postmaster@plain.example'],
}
const dns: DnsResolver = {
  async resolve(name: string) {
    const found = records[name]
    return { records: found ?? [], authenticated: false, ttl: 300, nxdomain: !found } as unknown as DnsAnswer<never>
  },
}
const { log, lines } = logger()
let failAdd = false
let failDirectory = false
const intake = createIntake({
  store: { ...reports, add: (...a) => (failAdd ? Promise.reject(new Error('disk full')) : reports.add(...a)) },
  rua: createRuaLookup(() => dns),
  directory: {
    ...directory,
    domain: (...a) => (failDirectory ? Promise.reject(new Error('directory down')) : directory.domain(...a)),
  } as typeof directory,
  log,
  config: () => config,
  trusted: () => ['mx.example.com'],
})
let junk: string | null = null
const deliverer = createDeliverService({
  directory,
  store,
  log,
  reports: () => intake,
  junk: () => junk,
  sieve: createSieveRunner({
    scripts,
    store,
    me: 'mx.example.com',
    send: async (m) => {
      sent.push(m)
    },
  }),
})

before(async () => {
  await migrate(db)
  for (const [name, flag] of [
    ['example.com', true],
    ['off.example', false],
    ['plain.example', undefined],
  ] as const)
    await directory.admin.upsertDomain({
      name: name as DomainName,
      tenant: null,
      kind: 'local',
      ...(flag === undefined ? {} : { dmarcReports: flag }),
    })
  for (const [name, address] of [
    ['alice', 'alice@example.com'],
    ['bob', 'bob@example.com'],
    ['carol', 'carol@off.example'],
    ['dave', 'dave@plain.example'],
  ] as const)
    await directory.admin.upsertPrincipal({
      kind: 'individual',
      name,
      tenant: null,
      account: name as AccountId,
      emails: [address],
      disabled: false,
    })
  await directory.admin.upsertAlias({ address: 'postmaster@example.com', targets: ['alice@example.com'], tenant: null })
  await directory.admin.upsertAlias({ address: 'reports@example.com', targets: ['alice@example.com'], tenant: null })
  await directory.admin.upsertAlias({ address: 'postmaster@off.example', targets: ['carol@off.example'], tenant: null })
  await directory.admin.upsertAlias({
    address: 'postmaster@plain.example',
    targets: ['dave@plain.example'],
    tenant: null,
  })
})
after(() => db.close())

async function deliver(rcpt: string, mail: Uint8Array): Promise<RecipientOutcome> {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(mail)
      c.close()
    },
  })
  const out = await deliverer.deliver({ ...makeItem([rcpt]), size: mail.length }, body)
  return out.get(rcpt) as RecipientOutcome
}

/** The mailbox and flags of a stored copy. */
async function where(o: RecipientOutcome): Promise<[string, string[]]> {
  assert.equal(o.outcome, 'stored')
  if (o.outcome !== 'stored') return ['', []]
  const s = await store.open(o.account)
  try {
    for await (const page of s.fetchMeta(o.mailbox.id, uidRange(o.uid, o.uid), ['flags'], {}))
      for (const m of page) return [o.mailbox.name, [...(m.flags ?? [])].map(String)]
  } finally {
    await s.close()
  }
  return [o.mailbox.name, []]
}

const count = async (domain = 'example.com') => (await reports.summary(domain, 3650)).reports
const report = (name = 'google', to = 'postmaster@example.com') =>
  gzipMail(xmlFixture(name), { subject: 'Report Domain: example.com Submitter: google.com Report-ID: <r1>' })
    .toString()
    .replace('dmarc@example.com', to)
const mail = (text: string) => new TextEncoder().encode(text)
const FILED: [string, string[]] = ['DMARC reports', ['\\Seen']]

describe('report mail through delivery', () => {
  test('a report to a rua address is stored, filed as read in its own folder, and not left in the inbox', async () => {
    assert.deepEqual(await where(await deliver('postmaster@example.com', mail(report()))), FILED)
    assert.equal(await count(), 1)
    const [first] = (await reports.reports('example.com', 5)).items
    assert.equal(first?.authenticated, false)
    assert.equal(first?.messages, 161)
    const s = await store.open('alice' as AccountId)
    const names = (await s.mailboxes()).map((m) => m.name)
    assert.ok(names.includes('DMARC reports'))
    assert.equal((await s.status((await s.mailboxes()).find((m) => m.name === 'INBOX')?.id as never)).messages, 0)
    await s.close()
  })

  test('the folder is created once; the second copy of a report is filed and not stored again', async () => {
    assert.deepEqual(await where(await deliver('postmaster@example.com', mail(report()))), FILED)
    assert.equal(await count(), 1)
    const s = await store.open('alice' as AccountId)
    assert.equal((await s.mailboxes()).filter((m) => m.name === 'DMARC reports').length, 1)
    await s.close()
  })

  test('the rua address may be an alias, percent-encoded or in other case in the record', async () => {
    assert.deepEqual(
      await where(await deliver('reports@example.com', mail(report('yahoo', 'Reports@Example.com')))),
      FILED,
    )
    assert.equal(await count(), 2)
  })

  test('mail to the same address that is not a report goes to the inbox', async () => {
    const text =
      'From: a@example.net\r\nTo: postmaster@example.com\r\nSubject: lunch\r\nMessage-ID: <l@example.net>\r\n\r\nHi\r\n'
    assert.deepEqual(await where(await deliver('postmaster@example.com', mail(text))), ['INBOX', []])
    assert.equal(await count(), 2)
  })

  test('mail to another address of the domain is not read, a report or not', async () => {
    assert.deepEqual(await where(await deliver('bob@example.com', mail(report('google', 'bob@example.com')))), [
      'INBOX',
      [],
    ])
    assert.equal(await count(), 2)
  })

  test('a domain without the flag, or without the setting, is not read', async () => {
    assert.deepEqual(await where(await deliver('postmaster@off.example', mail(report()))), ['INBOX', []])
    assert.deepEqual(await where(await deliver('postmaster@plain.example', mail(report()))), ['INBOX', []])
    assert.equal(await count('off.example'), 0)
  })

  test('the global switch off: delivered as usual, nothing stored', async () => {
    config.enabled = false
    try {
      assert.deepEqual(await where(await deliver('postmaster@example.com', mail(report('hardfail')))), ['INBOX', []])
    } finally {
      config.enabled = true
    }
    assert.equal(await count(), 2)
  })

  test('a report for a domain that is not the recipients is discarded, once per reporter in the log, and filed', async () => {
    const before = lines.filter((l) => l.includes('data discarded')).length
    for (let i = 0; i < 2; i++)
      assert.deepEqual(await where(await deliver('postmaster@example.com', mail(report('wrong-policy-domain')))), FILED)
    assert.equal(await count('other.example'), 0)
    assert.equal(lines.filter((l) => l.includes('data discarded')).length, before + 1)
  })

  test('a report that cannot be read is recorded as a failure and filed', async () => {
    const gz = gzipSync(xmlFixture('google'))
    const bad = reportMail({
      type: 'application/gzip',
      filename: 'r.xml.gz',
      data: gz.subarray(0, gz.length - 20),
    }).toString()
    assert.deepEqual(await where(await deliver('postmaster@example.com', mail(bad))), FILED)
    const [failure] = await reports.failures('example.com', 5)
    assert.equal(failure?.reason.split(':')[0], 'bad-gzip')
    const noFile = reportMail(null, {
      subject: 'Report Domain: example.com Submitter: x.example Report-ID: <z>',
    }).toString()
    assert.deepEqual(await where(await deliver('postmaster@example.com', mail(noFile))), FILED)
    assert.equal((await reports.failures('example.com', 5)).length, 2)
  })

  test('a directory that fails delivers the message as usual and logs it', async () => {
    failDirectory = true
    try {
      assert.deepEqual(await where(await deliver('postmaster@example.com', mail(report('ipv6')))), ['INBOX', []])
    } finally {
      failDirectory = false
    }
    assert.ok(lines.some((l) => l.includes('address check failed')))
    assert.equal(await count(), 2)
  })

  test('a message over max_report_bytes is delivered as usual', async () => {
    config.max_report_bytes = 100
    try {
      assert.deepEqual(await where(await deliver('postmaster@example.com', mail(report('ipv6')))), ['INBOX', []])
    } finally {
      config.max_report_bytes = 1 << 20
    }
    assert.equal(await count(), 2)
  })

  test('a failure of the intake delivers the message to the inbox and is logged', async () => {
    failAdd = true
    try {
      assert.deepEqual(await where(await deliver('postmaster@example.com', mail(report('ipv6')))), ['INBOX', []])
    } finally {
      failAdd = false
    }
    assert.ok(lines.some((l) => l.includes('intake failed')))
    assert.equal(await count(), 2)
  })

  test('a classification other than the inbox wins: junk is delivered unread and not read', async () => {
    junk = 'spam'
    try {
      const [name, flags] = await where(await deliver('postmaster@example.com', mail(report('ipv6'))))
      assert.deepEqual([name, flags], ['Junk', []])
    } finally {
      junk = null
    }
    assert.equal(await count(), 2)
  })

  test('no vacation reply is sent for a report, one is for other mail to the same address', async () => {
    const s = await scripts.put('alice' as AccountId, 'main', 'require "vacation"; vacation :days 1 "Away.";')
    await scripts.activate('alice' as AccountId, s.id)
    sent.length = 0
    await deliver('alice@example.com', mail(report('ipv6', 'alice@example.com')))
    assert.equal(sent.length, 0)
    const text =
      'From: a@example.net\r\nTo: alice@example.com\r\nSubject: hello\r\nMessage-ID: <v@example.net>\r\n\r\nHi\r\n'
    await deliver('alice@example.com', mail(text))
    assert.equal(sent.length, 1)
  })
})

describe('Authentication-Results of the delivery', () => {
  const field = (id: string, result: string) =>
    `Authentication-Results: ${id};\r\n dkim=${result} header.d=reporter.example.net;\r\n spf=pass smtp.mailfrom=reporter.example.net\r\n`

  test('a DKIM or DMARC pass from a trusted authserv-id', () => {
    assert.equal(
      authenticatedBy(mail(`${field('mx.example.com', 'pass')}Subject: x\r\n\r\nbody`), ['mx.example.com']),
      true,
    )
    assert.equal(
      authenticatedBy(mail('Authentication-Results: mx.example.com; dmarc=pass header.from=a.example\r\n\r\n'), [
        'mx.example.com',
      ]),
      true,
    )
  })

  test('not from another authserv-id, not a DKIM failure, not an SPF pass alone, not in the body', () => {
    assert.equal(authenticatedBy(mail(`${field('evil.example', 'pass')}\r\n`), ['mx.example.com']), false)
    assert.equal(authenticatedBy(mail(`${field('mx.example.com', 'fail')}\r\n`), ['mx.example.com']), false)
    assert.equal(
      authenticatedBy(mail('Subject: x\r\n\r\nAuthentication-Results: mx.example.com; dkim=pass\r\n'), [
        'mx.example.com',
      ]),
      false,
    )
    assert.equal(authenticatedBy(mail(`${field('mx.example.com', 'pass')}\r\n`), []), false)
  })

  test('a report delivered with a trusted pass is stored as authenticated', async () => {
    const signed = report('subdomain').replace('Subject:', `${field('mx.example.com', 'pass').trimEnd()}\r\nSubject:`)
    await deliver('postmaster@example.com', mail(signed))
    const listing = (await reports.reports('mail.example.com', 5)).items[0]
    assert.equal(listing?.authenticated, true)
  })
})
