import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { type FakeRoute53, type FakeZone, startFakeRoute53 } from '../../../../../conformance/admin/dns/route53.ts'
import { joinTxt, PublishError, route53Provider } from '../../src/onboard/index.ts'

const KEY = 'AKIAFAKEFAKEFAKE1234'
const keys = { provider: 'route53', mode: 'keys', accessKeyId: KEY, secretAccessKey: 'secret/secret+secret=' } as const
const dkim = `v=DKIM1; k=rsa; p=${'A'.repeat(300)}`
let fake: FakeRoute53
let zone: FakeZone

before(async () => {
  zone = {
    id: 'Z0EXAMPLE',
    name: 'example.com',
    sets: [
      { name: 'example.com.', type: 'NS', ttl: 172800, values: ['ns-1.awsdns-01.org.'] },
      { name: 'example.com.', type: 'MX', ttl: 300, values: ['1 ASPMX.L.GOOGLE.COM.'] },
      { name: 'example.com.', type: 'TXT', ttl: 300, values: ['"v=spf1 include:_spf.google.com" " ~all"', 'plain'] },
      { name: '\\052.example.com.', type: 'A', ttl: 60, values: ['192.0.2.9'] },
      { name: 'www.example.com.', type: 'A', ttl: 60, values: [], alias: 'd111.cloudfront.net.' },
    ],
  }
  fake = await startFakeRoute53({
    accessKeyId: KEY,
    pageSize: 2,
    zones: [{ id: 'ZPRIVATE', name: 'example.com', private: true, sets: [] }, zone],
  })
})
after(() => fake.close())

test('list reads every page in presentation form', async () => {
  const p = route53Provider(keys, fake.url)
  try {
    await p.verify('example.com')
    assert.deepEqual(await p.list('example.com'), [
      { name: 'example.com', type: 'NS', ttl: 172800, values: ['ns-1.awsdns-01.org'] },
      { name: 'example.com', type: 'MX', ttl: 300, values: ['1 ASPMX.L.GOOGLE.COM'] },
      { name: 'example.com', type: 'TXT', ttl: 300, values: ['v=spf1 include:_spf.google.com ~all', 'plain'] },
      { name: '*.example.com', type: 'A', ttl: 60, values: ['192.0.2.9'] },
      { name: 'www.example.com', type: 'A', ttl: 0, values: ['ALIAS d111.cloudfront.net'] },
    ])
    assert.ok(fake.requests.includes('GET /2013-04-01/hostedzonesbyname'))
  } finally {
    p.close()
  }
})

test('upsert writes TXT as 255-byte strings and host names absolute; delete must match exactly', async () => {
  const p = route53Provider({ ...keys, hostedZoneId: 'Z0EXAMPLE' }, fake.url)
  try {
    await p.upsert('example.com', { name: 's1._domainkey.example.com', type: 'TXT', ttl: 3600, values: [dkim] })
    await p.upsert('example.com', { name: 'example.com', type: 'MX', ttl: 300, values: ['10 mail.example.com'] })
    const txt = zone.sets.find((s) => s.name === 's1._domainkey.example.com.')
    assert.deepEqual(txt?.values, [`"${dkim.slice(0, 255)}" "${dkim.slice(255)}"`])
    assert.deepEqual(zone.sets.find((s) => s.type === 'MX')?.values, ['10 mail.example.com.'])
    const listed = (await p.list('example.com')).find((s) => s.name === 's1._domainkey.example.com')
    assert.deepEqual(listed?.values, [dkim])
    await assert.rejects(
      p.delete('example.com', { name: 's1._domainkey.example.com', type: 'TXT', ttl: 60, values: [dkim] }),
      (e: PublishError) => e.code === 'provider-error' && /do not match/.test(e.message),
    )
    await p.delete('example.com', listed as never)
    assert.equal(
      zone.sets.find((s) => s.name === 's1._domainkey.example.com.'),
      undefined,
    )
    await assert.rejects(
      p.upsert('example.com', { name: 'www.example.com', type: 'A', ttl: 0, values: ['ALIAS d111.cloudfront.net'] }),
      /alias record/,
    )
  } finally {
    p.close()
  }
})

test('refusals become plain errors: credentials, permissions, the zone', async () => {
  const code = (c: string) => (e: unknown) => e instanceof PublishError && e.code === c
  const bad = route53Provider({ ...keys, accessKeyId: 'AKIAWRONGWRONGWRONG1' }, fake.url)
  const mine = route53Provider(keys, fake.url)
  const otherZone = route53Provider({ ...keys, hostedZoneId: 'ZPRIVATE' }, fake.url)
  const noZone = route53Provider({ ...keys, hostedZoneId: 'ZNONE' }, fake.url)
  try {
    await assert.rejects(bad.verify('example.com'), code('credentials-rejected'))
    await assert.rejects(mine.verify('example.org'), code('zone-not-reachable'))
    await assert.rejects(noZone.verify('example.com'), code('zone-not-reachable'))
    await assert.rejects(otherZone.verify('example.net'), /ZPRIVATE is example\.com, not example\.net/)
    fake.deny.add('ChangeResourceRecordSets')
    await assert.rejects(
      mine.upsert('example.com', { name: 'x.example.com', type: 'A', ttl: 60, values: ['192.0.2.1'] }),
      (e: PublishError) => e.code === 'credentials-rejected' && /not authorized/.test(e.message),
    )
  } finally {
    fake.deny.clear()
    for (const p of [bad, mine, otherZone, noZone]) p.close()
  }
})

test("role mode uses the machine's credentials (the SDK's default chain; here the environment)", async () => {
  // the SDK skips environment keys when a profile is named, so a developer's AWS_PROFILE must not leak in
  const names = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE'] as const
  const saved = Object.fromEntries(names.map((k) => [k, process.env[k]]))
  for (const k of names) delete process.env[k]
  process.env.AWS_ACCESS_KEY_ID = KEY
  process.env.AWS_SECRET_ACCESS_KEY = 'from-the-environment'
  const p = route53Provider({ provider: 'route53', mode: 'role' }, fake.url)
  try {
    await p.verify('example.com')
  } finally {
    p.close()
    for (const k of names)
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
  }
})

test('TXT character-strings: joined, escapes read, one pass over hostile input', () => {
  assert.equal(joinTxt('"a\\"b" "c\\\\d" "\\059x"'), 'a"bc\\d;x')
  assert.equal(joinTxt('no quotes'), 'no quotes')
  assert.equal(joinTxt('"trailing\\'), 'trailing\\')
  const hostile = `\x00\\"\\`.repeat(30_000)
  const started = performance.now()
  joinTxt(hostile)
  assert.ok(performance.now() - started < 2000)
})
