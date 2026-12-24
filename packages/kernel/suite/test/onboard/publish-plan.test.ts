import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyPlan, type DnsRecord, mergeSpf, ownedKey, planChanges, type RecordSet } from '../../src/onboard/index.ts'

const rec = (id: string, type: DnsRecord['type'], name: string, value: string): DnsRecord => ({
  id,
  type,
  name,
  value,
  ttl: 3600,
  purpose: id,
  purposeText: { code: 'purpose.mx', params: {} },
  required: true,
})

const desired: DnsRecord[] = [
  rec('mx', 'MX', 'example.com', '10 mail.example.com'),
  rec('a:mail.example.com:3.136.110.224', 'A', 'mail.example.com', '3.136.110.224'),
  rec('spf', 'TXT', 'example.com', 'v=spf1 ip4:3.136.110.224 -all'),
  rec('dkim:s1', 'TXT', 's1._domainkey.example.com', 'v=DKIM1; k=rsa; p=AAAA'),
  rec('dmarc', 'TXT', '_dmarc.example.com', 'v=DMARC1; p=quarantine; rua=mailto:postmaster@example.com'),
  rec('autoconfig', 'CNAME', 'autoconfig.example.com', 'mail.example.com'),
  rec('srv:imaps', 'SRV', '_imaps._tcp.example.com', '0 1 993 mail.example.com'),
]

const set = (name: string, type: string, ...values: string[]): RecordSet => ({ name, type, ttl: 300, values })
const kinds = (plan: ReturnType<typeof planChanges>) => Object.fromEntries(plan.map((c) => [c.id, c.kind]))

test('an empty zone: every record is created', () => {
  const plan = planChanges(desired, 'example.com', [set('example.com', 'NS', 'ns1.example.net')], new Set())
  assert.ok(plan.every((c) => c.kind === 'create'))
  assert.deepEqual(
    plan.map((c) => c.text),
    desired.map((r) => r.purposeText),
  )
  const ops = applyPlan(plan, new Set(), [])
  assert.deepEqual(
    ops.upserts.map((s) => `${s.type} ${s.name} ${s.values.join('|')} ${s.ttl}`),
    desired.map((r) => `${r.type} ${r.name} ${r.value} 3600`),
  )
  assert.deepEqual(ops.deletes, [])
  assert.deepEqual(ops.written, [
    ...desired.slice(0, 3).map((r) => ownedKey(r.type, r.name, r.value)),
    'SPF example.com ip4:3.136.110.224',
    ...desired.slice(3).map((r) => ownedKey(r.type, r.name, r.value)),
  ])
})

test('published values are unchanged, whatever their case, trailing dot or TXT spacing', () => {
  const zone = [
    set('example.com', 'MX', '10 Mail.Example.com.'),
    set('mail.example.com', 'A', '3.136.110.224'),
    set('example.com', 'TXT', 'google-site-verification=abc', 'v=spf1 ip4:3.136.110.224 -all'),
    set('s1._domainkey.example.com', 'TXT', 'v=DKIM1; k=rsa; p=AAAA'),
    set('_dmarc.example.com', 'TXT', 'v=DMARC1; p=quarantine; rua=mailto:postmaster@example.com'),
    set('autoconfig.example.com', 'CNAME', 'mail.example.com.'),
    set('_imaps._tcp.example.com', 'SRV', '0 1 993 mail.example.com.'),
  ]
  const plan = planChanges(desired, 'example.com', zone, new Set())
  assert.ok(
    plan.every((c) => c.kind === 'unchanged'),
    JSON.stringify(plan.filter((c) => c.kind !== 'unchanged')),
  )
  assert.ok(plan.every((c) => c.text.code === 'plan.unchanged' && c.reason === 'Already published'))
  assert.deepEqual(applyPlan(plan, new Set(['spf']), zone).upserts, [])
})

test('other TXT values at the name are kept when the SPF record is added', () => {
  const zone = [set('example.com', 'TXT', 'google-site-verification=abc')]
  const plan = planChanges(desired.slice(2, 3), 'example.com', zone, new Set())
  assert.equal(plan[0]?.kind, 'create')
  assert.deepEqual(applyPlan(plan, new Set(), zone).upserts, [
    {
      name: 'example.com',
      type: 'TXT',
      ttl: 300,
      values: ['google-site-verification=abc', 'v=spf1 ip4:3.136.110.224 -all'],
    },
  ])
})

test('values this server published before are updated in place', () => {
  const zone = [
    set('mail.example.com', 'A', '192.0.2.1'),
    set('example.com', 'TXT', 'v=spf1 ip4:192.0.2.1 -all', 'other=1'),
  ]
  const old = [
    rec('a:mail.example.com:192.0.2.1', 'A', 'mail.example.com', '192.0.2.1'),
    rec('spf', 'TXT', 'example.com', 'v=spf1 ip4:192.0.2.1 -all'),
  ]
  const owned = new Set(applyPlan(planChanges(old, 'example.com', [], new Set()), new Set(), []).written)
  const plan = planChanges(desired.slice(1, 3), 'example.com', zone, owned)
  assert.deepEqual(kinds(plan), { 'a:mail.example.com:3.136.110.224': 'update', spf: 'update' })
  assert.deepEqual(plan[1]?.replaces, ['v=spf1 ip4:192.0.2.1 -all'])
  const ops = applyPlan(plan, new Set(), zone)
  assert.deepEqual(
    ops.upserts.map((s) => s.values),
    [['3.136.110.224'], ['other=1', 'v=spf1 ip4:3.136.110.224 -all']],
  )
  assert.deepEqual(ops.released, [...owned])
})

test("a merged SPF record keeps the domain's terms and drops only this server's old ones", () => {
  const spf = desired[2] as DnsRecord
  const merged = planChanges(
    [spf],
    'example.com',
    [set('example.com', 'TXT', 'v=spf1 include:_spf.google.com ip4:192.0.2.1 ~all')],
    new Set([
      ownedKey('TXT', 'example.com', 'v=spf1 include:_spf.google.com ip4:192.0.2.1 ~all'),
      'SPF example.com ip4:192.0.2.1',
    ]),
  )
  assert.equal(merged[0]?.kind, 'update')
  assert.equal(merged[0]?.value, 'v=spf1 include:_spf.google.com ip4:3.136.110.224 ~all')
  const ops = applyPlan(merged, new Set(), [
    set('example.com', 'TXT', 'v=spf1 include:_spf.google.com ip4:192.0.2.1 ~all'),
  ])
  assert.ok(ops.released.includes('SPF example.com ip4:192.0.2.1'))
  const zone = [set('example.com', 'TXT', 'v=spf1 include:_spf.google.com ip4:3.136.110.224 ~all')]
  const again = planChanges(
    [spf],
    'example.com',
    zone,
    new Set([ownedKey('TXT', 'example.com', zone[0]?.values[0] as string), ...ops.written]),
  )
  assert.equal(again[0]?.kind, 'unchanged')
  // someone else's record that lists this server already is left alone
  const theirs = [set('example.com', 'TXT', 'v=spf1 mx ip4:3.136.110.224 include:x.test -all')]
  assert.equal(planChanges([spf], 'example.com', theirs, new Set())[0]?.kind, 'unchanged')
})

test('conflicts: an existing SPF is merged, an MX elsewhere replaced, only once accepted', () => {
  const zone = [
    set('example.com', 'MX', '1 aspmx.l.google.com.', '5 alt1.aspmx.l.google.com.'),
    set('example.com', 'TXT', 'v=spf1 include:_spf.google.com ~all'),
    set('_dmarc.example.com', 'TXT', 'v=DMARC1; p=none'),
  ]
  const plan = planChanges([desired[0], desired[2], desired[4]] as DnsRecord[], 'example.com', zone, new Set())
  assert.deepEqual(kinds(plan), { mx: 'conflict', spf: 'conflict', dmarc: 'conflict' })
  const [mx, spf, dmarc] = plan
  assert.match(mx?.reason ?? '', /aspmx\.l\.google\.com.*moving/)
  assert.deepEqual(mx?.found, ['1 aspmx.l.google.com.', '5 alt1.aspmx.l.google.com.'])
  assert.equal(spf?.value, 'v=spf1 include:_spf.google.com ip4:3.136.110.224 ~all')
  assert.match(spf?.reason ?? '', /keeps include:_spf\.google\.com and adds ip4:3\.136\.110\.224/)
  assert.match(dmarc?.reason ?? '', /p=none/)
  assert.deepEqual(mx?.text, {
    code: 'plan.conflict.mx',
    params: { name: 'example.com', exchanges: 'aspmx.l.google.com, alt1.aspmx.l.google.com' },
  })
  assert.deepEqual(spf?.text, {
    code: 'plan.conflict.spf',
    params: {
      count: 1,
      found: 'v=spf1 include:_spf.google.com ~all',
      kept: 'include:_spf.google.com',
      added: 'ip4:3.136.110.224',
    },
  })
  assert.deepEqual(dmarc?.text, { code: 'plan.conflict.dmarc', params: { found: 'v=DMARC1; p=none' } })
  assert.deepEqual(applyPlan(plan, new Set(), zone), { upserts: [], deletes: [], written: [], released: [] })
  const ops = applyPlan(plan, new Set(['spf', 'mx']), zone)
  assert.deepEqual(
    ops.upserts.map((s) => `${s.type} ${s.values.join('|')}`),
    ['MX 10 mail.example.com', 'TXT v=spf1 include:_spf.google.com ip4:3.136.110.224 ~all'],
  )
})

test('a null MX (RFC 7505) is named as one, not as a host', () => {
  const zone = [set('example.com', 'MX', '0 .')]
  const [mx] = planChanges([desired[0]] as DnsRecord[], 'example.com', zone, new Set())
  assert.equal(mx?.kind, 'conflict')
  assert.match(mx?.reason ?? '', /^example\.com publishes a null MX: it accepts no mail\. .*moving/)
  assert.deepEqual(mx?.text, { code: 'plan.conflict.mx-null', params: { name: 'example.com' } })
})

test('two SPF records are a conflict even when one is right: the merge replaces both', () => {
  const zone = [set('example.com', 'TXT', 'v=spf1 ip4:3.136.110.224 -all', 'v=spf1 include:mailgun.org ~all')]
  const [spf] = planChanges([desired[2]] as DnsRecord[], 'example.com', zone, new Set())
  assert.equal(spf?.kind, 'conflict')
  assert.equal(spf?.value, 'v=spf1 ip4:3.136.110.224 include:mailgun.org -all')
  assert.deepEqual(applyPlan([spf as never], new Set(['spf']), zone).upserts[0]?.values, [spf?.value])
})

test('a CNAME shares its name with nothing: either side is a conflict that removes the other', () => {
  const zone = [
    set('autoconfig.example.com', 'A', '198.51.100.7'),
    set('mail.example.com', 'CNAME', 'host.example.net.'),
  ]
  const plan = planChanges([desired[5], desired[1]] as DnsRecord[], 'example.com', zone, new Set())
  assert.deepEqual(kinds(plan), { autoconfig: 'conflict', 'a:mail.example.com:3.136.110.224': 'conflict' })
  assert.match(plan[1]?.reason ?? '', /CNAME/)
  assert.deepEqual(plan[1]?.text, {
    code: 'plan.cname-conflict',
    params: { name: 'mail.example.com', found: 'CNAME host.example.net.', type: 'A', value: '3.136.110.224' },
  })
  const ops = applyPlan(plan, new Set(['autoconfig', 'a:mail.example.com:3.136.110.224']), zone)
  assert.deepEqual(ops.deletes, zone)
  assert.deepEqual(
    ops.upserts.map((s) => `${s.type} ${s.name}`),
    ['CNAME autoconfig.example.com', 'A mail.example.com'],
  )
  // an old CNAME this server published is replaced without asking
  const owned = new Set([ownedKey('CNAME', 'mail.example.com', 'host.example.net')])
  assert.equal(planChanges([desired[1]] as DnsRecord[], 'example.com', zone, owned)[0]?.kind, 'update')
})

test('names outside the zone, and Cloudflare-proxied names', () => {
  const outside = rec('a:mx.other.net:192.0.2.1', 'A', 'mx.other.net', '192.0.2.1')
  const zone: RecordSet[] = [{ ...set('mail.example.com', 'A', '3.136.110.224'), proxied: true }]
  const plan = planChanges([outside, desired[1]] as DnsRecord[], 'example.com', zone, new Set())
  assert.deepEqual(
    plan.map((c) => c.kind),
    ['manual', 'conflict'],
  )
  assert.match(plan[0]?.reason ?? '', /outside the zone example\.com/)
  assert.match(plan[1]?.reason ?? '', /Cloudflare proxies/)
  assert.deepEqual(plan[0]?.text, { code: 'plan.manual', params: { name: 'mx.other.net', zone: 'example.com' } })
  assert.deepEqual(plan[1]?.text, { code: 'plan.proxied', params: { name: 'mail.example.com' } })
  assert.deepEqual(applyPlan(plan, new Set(['a:mail.example.com:3.136.110.224']), zone).upserts, [
    { name: 'mail.example.com', type: 'A', ttl: 300, values: ['3.136.110.224'] },
  ])
})

test('mergeSpf keeps the existing mechanisms, modifiers and qualifier', () => {
  assert.equal(
    mergeSpf(['v=spf1 a mx redirect=_spf.example.net'], 'v=spf1 ip4:192.0.2.1 ip6:2001:db8::1 -all'),
    'v=spf1 a mx ip4:192.0.2.1 ip6:2001:db8::1 redirect=_spf.example.net',
  )
  assert.equal(mergeSpf(['v=spf1 ip4:192.0.2.1 ?all'], 'v=spf1 ip4:192.0.2.1 -all'), 'v=spf1 ip4:192.0.2.1 ?all')
})
