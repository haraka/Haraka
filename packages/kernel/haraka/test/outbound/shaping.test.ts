import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import type { BounceCategory } from '#core'
import { parse } from 'yaml'
import {
  classifyReply,
  compileShaping,
  DEFAULT_SOURCE,
  matchRule,
  mergeLayers,
  pathLimits,
  parseRate,
  parseReplyText,
  replyText,
  SHAPING_BASELINE,
  ShapingError,
  shippedBounceRules,
  siteAutomation,
  siteForMx,
  validateLayer,
} from '../../src/outbound/index.ts'

const baseline = parse(readFileSync(SHAPING_BASELINE, 'utf8'))
const v = (doc: object) => ({ version: 1, ...doc })
const fails = (doc: unknown, re: RegExp) => assert.throws(() => validateLayer(doc), re)

describe('shaping rules: validation', () => {
  it('takes an absent file as an empty layer and wants version 1 otherwise', () => {
    assert.deepEqual(validateLayer(undefined), {})
    assert.deepEqual(validateLayer(null), {})
    assert.deepEqual(validateLayer({}), {})
    fails({ default: {} }, /version: expected 1/)
    fails({ version: 2 }, /version: expected 1/)
    fails([], /expected a mapping/)
    fails(v({ sitez: {} }), /sitez: unknown key/)
  })

  it('checks limits', () => {
    fails(v({ default: { max_connections: 0 } }), /default.max_connections: expected an integer >= 1/)
    fails(v({ default: { max_connections: 'ten' } }), /expected an integer/)
    fails(v({ default: { max_message_rate: 'fast' } }), /default.max_message_rate: bad rate/)
    fails(v({ default: { max_connection_rate: '0/s' } }), /max_connection_rate: bad rate/)
    fails(v({ default: { max_site_connections: 1.5 } }), /max_site_connections/)
    fails(v({ default: { max_deliveries_per_connection: -1 } }), /max_deliveries_per_connection/)
    fails(v({ default: { sources: { a: { colour: 1 } } } }), /default.sources.a.colour: unknown key/)
    fails(v({ default: 'x' }), /default: expected a mapping/)
    assert.ok(validateLayer(v({ default: { max_connections: '5', sources: { a: { max_connections: 1 } } } })))
  })

  it('checks automation rules', () => {
    const rule = (r: object) =>
      v({ default: { automation: [{ match: 'x', action: 'suspend', duration: '1h', ...r }] } })
    fails(rule({ match: [] }), /automation.0: expected match or category/)
    fails(rule({ match: undefined, category: 'slow' }), /category.0: expected one of invalid_recipient, /)
    fails(rule({ match: [''] }), /match.0: expected a string/)
    fails(rule({ match: '(' }), /match: .*missing/)
    fails(rule({ action: 'explode' }), /action: expected one of throttle, suspend, suspend_site, suspend_source/)
    fails(rule({ action: 'throttle' }), /a throttle sets at least one limit/)
    fails(rule({ max_connections: 1 }), /limits apply to throttle only, not suspend/)
    fails(rule({ duration: undefined }), /duration: required/)
    fails(rule({ duration: '0s' }), /duration: expected a positive duration/)
    fails(rule({ window: 'later' }), /window: bad duration/)
    fails(rule({ threshold: 0 }), /threshold: expected an integer >= 1/)
    fails(rule({ why: 1 }), /automation.0.why: unknown key/)
  })

  it('matches automation rules by reply text, bounce category, or both', () => {
    const rules = compileShaping([
      {
        version: 1,
        default: {
          automation: [
            { match: '4\\.7\\.28', category: 'rate_limit', action: 'suspend', duration: '1h' },
            { category: ['reputation', 'spam'], action: 'suspend_source', duration: '1h' },
            { match: 'slow', action: 'suspend', duration: '1h' },
          ],
        },
      },
    ]).default.automation
    const id = (text: string, category: BounceCategory) => matchRule(rules, text, category)?.id ?? null
    assert.equal(id('421 4.7.28 slow', 'rate_limit'), 'default/0')
    assert.equal(id('421 4.7.28 slow', 'transient'), 'default/2')
    assert.equal(id('550 5.7.1 listed', 'spam'), 'default/1')
    assert.equal(id('550 5.7.1 listed', 'policy'), null)
  })

  it('checks sites, domains, sources, pools and the selection', () => {
    fails(v({ sites: { 'bad name!': {} } }), /sites.bad name!: bad name/)
    fails(v({ sites: { g: { mx: ['['] } } }), /sites.g.mx.0/)
    fails(v({ sites: { g: { mx_suffix: [1] } } }), /sites.g.mx_suffix.0: expected a string/)
    fails(v({ sites: { g: { mx_rollup: false } } }), /sites.g.mx_rollup: unknown key/)
    fails(v({ domains: { 'a.test': { mx_rollup: 'no' } } }), /mx_rollup: expected a boolean/)
    fails(v({ sources: { a: { enabled: 'yes' } } }), /sources.a.enabled: expected a boolean/)
    fails(v({ sources: { a: { address: '' } } }), /sources.a.address: expected a string/)
    fails(v({ sources: { a: { warmup: { start: 'monday' } } } }), /warmup.start: expected a date/)
    fails(v({ sources: { a: { warmup: { start: '2026-13-45' } } } }), /expected a date/)
    fails(v({ sources: { a: { warmup: { schedule: [{ day: 0 }] } } } }), /schedule.0.day/)
    fails(v({ sources: { a: { warmup: { schedule: [{ week: 1 }] } } } }), /schedule.0.week: unknown key/)
    fails(v({ pools: { p: [{ source: 'a', weight: 0 }] } }), /pools.p.0.weight/)
    fails(v({ pools: { p: [{ name: 'a' }] } }), /pools.p.0.name: unknown key/)
    fails(v({ pool_selection: { tenants: { t: 3 } } }), /pool_selection.tenants.t: expected a string/)
    fails(v({ pool_selection: { tenant: {} } }), /pool_selection.tenant: unknown key/)
  })

  it('reports the path of the failing key', () => {
    try {
      validateLayer(v({ sources: { a: { ehlo: 3 } } }))
      assert.fail('no error')
    } catch (err) {
      assert.ok(err instanceof ShapingError)
      assert.deepEqual(err.path, ['sources', 'a', 'ehlo'])
    }
  })
})

describe('shaping rules: layers', () => {
  it('merges entries key by key and appends automation', () => {
    const rule = { match: 'a', action: 'suspend', duration: '1m' }
    const m = mergeLayers([
      v({ default: { max_connections: 5, sources: { a: { max_connections: 1 } }, automation: [rule] } }),
      v({ default: { max_message_rate: '1/s', sources: { a: { max_message_rate: '2/s' } }, automation: [rule] } }),
    ])
    assert.deepEqual(m.default, {
      max_connections: 5,
      max_message_rate: '1/s',
      sources: { a: { max_connections: 1, max_message_rate: '2/s' } },
      automation: [rule, rule],
    })
  })

  it('replaces an entry with replace_base, and sources and pools by name', () => {
    const m = mergeLayers([
      v({ sites: { g: { mx_suffix: ['.g.test'], max_connections: 5 } }, sources: { a: { address: '192.0.2.1' } } }),
      v({
        sites: { g: { replace_base: true, mx_suffix: ['.h.test'] }, h: { mx: ['x'] } },
        sources: { a: { ehlo: 'a.test' } },
        pools: { p: ['a'] },
        pool_selection: { header: 'X-Pool', tenants: { t: 'p' } },
      }),
      v({ pool_selection: { tenants: { u: 'p' } } }),
    ])
    assert.deepEqual(m.sites, { g: { replace_base: true, mx_suffix: ['.h.test'] }, h: { mx: ['x'] } })
    assert.deepEqual(m.sources, { a: { ehlo: 'a.test' } })
    assert.deepEqual(m.pool_selection, {
      header: 'X-Pool',
      campaigns: {},
      tenants: { t: 'p', u: 'p' },
      sender_domains: {},
      domains: {},
    })
  })

  it('makes an implicit default source and pool', () => {
    const s = compileShaping([])
    assert.deepEqual([...s.sources.keys()], [DEFAULT_SOURCE])
    assert.deepEqual(s.pools.get(DEFAULT_SOURCE), [{ source: DEFAULT_SOURCE, weight: 1 }])
    assert.equal(s.poolSelection.default, DEFAULT_SOURCE)
    assert.equal(s.poolSelection.header, null)
  })

  it('pools every source by default and checks references', () => {
    const s = compileShaping([
      v({
        sources: {
          a: {
            address: '192.0.2.1',
            ehlo: 'a.test',
            warmup: { start: '2026-12-01', schedule: [{ day: 2 }, { day: 1, per_hour: 5 }] },
          },
          b: { enabled: false },
        },
        pools: { bulk: [{ source: 'b', weight: 3 }] },
        pool_selection: { sender_domains: { 'News.Test': 'bulk' }, domains: { 'A.Test': 'bulk' } },
      }),
    ])
    assert.deepEqual(s.pools.get('default'), [
      { source: 'a', weight: 1 },
      { source: 'b', weight: 1 },
    ])
    assert.equal(s.sources.get('b')?.enabled, false)
    assert.deepEqual(
      s.sources.get('a')?.warmup?.steps.map((x) => x.day),
      [1, 2],
    )
    assert.equal(s.sources.get('a')?.warmup?.start, Date.parse('2026-12-01T00:00:00Z'))
    assert.equal(s.poolSelection.senderDomains.get('news.test'), 'bulk')
    assert.equal(s.poolSelection.domains.get('a.test'), 'bulk')
    assert.throws(() => compileShaping([v({ pools: { p: ['nope'] } })]), /pools.p.0: no source 'nope'/)
    assert.throws(
      () => compileShaping([v({ pool_selection: { default: 'x' } })]),
      /pool_selection.default: no pool 'x'/,
    )
    for (const k of ['campaigns', 'tenants', 'sender_domains', 'domains'])
      assert.throws(() => compileShaping([v({ pool_selection: { [k]: { t: 'x' } } })]), new RegExp(`${k}.t: no pool`))
  })

  it('takes a YAML date for a warm-up start', () => {
    const s = compileShaping([v({ sources: { a: { warmup: { start: new Date('2026-12-01T00:00:00Z') } } } })])
    assert.equal(s.sources.get('a')?.warmup?.start, Date.parse('2026-12-01'))
  })
})

describe('shaping rules: lookups', () => {
  const s = compileShaping([
    v({
      default: {
        max_connections: 10,
        sources: { a: { max_connections: 2 } },
        automation: [{ match: 'blocked', action: 'suspend_source', duration: '1h' }],
      },
      sites: {
        g: { mx_suffix: ['.g.test'], max_message_rate: '5/s', sources: { a: { max_message_rate: '1/s' } } },
        h: {
          mx: ['^mx\\d\\.h\\.test$'],
          automation: [
            {
              match: ['^421 4\\.7\\.28 ', 'slow'],
              action: 'throttle',
              max_connections: 1,
              duration: '10m',
              threshold: 3,
              window: '1m',
            },
          ],
        },
      },
      domains: { 'Own.Test': { mx_rollup: false, max_connections: 1 } },
      sources: { a: {}, b: {} },
    }),
  ])

  it('finds a provider site by MX suffix or regex', () => {
    assert.equal(siteForMx(s, ['x.example', 'ALT1.G.test'])?.name, 'g')
    assert.equal(siteForMx(s, ['mx1.h.test'])?.name, 'h')
    assert.equal(siteForMx(s, ['mx10.h.test']), null)
    assert.equal(s.domains.get('own.test')?.rollup, false)
  })

  it('layers default, site and per-source limits', () => {
    const g = siteForMx(s, ['a.g.test'])
    assert.deepEqual(pathLimits(s, g, 'a'), { maxConnections: 2, maxMessageRate: parseRate('1/s') })
    assert.deepEqual(pathLimits(s, g, 'b'), { maxConnections: 10, maxMessageRate: parseRate('5/s') })
    assert.deepEqual(pathLimits(s, null, 'b'), { maxConnections: 10 })
  })

  it("matches a reply against the site's rules, then the defaults", () => {
    const h = siteForMx(s, ['mx1.h.test'])
    const rules = siteAutomation(s, h)
    const text = replyText({ code: 421, enhanced: '4.7.28', lines: ['too fast', 'really'] })
    assert.equal(text, '421 4.7.28 too fast really')
    assert.equal(matchRule(rules, text)?.id, 'site:h/0')
    assert.equal(matchRule(rules, '450 slow down')?.threshold, 3)
    assert.equal(matchRule(rules, '554 blocked')?.id, 'default/0')
    assert.equal(matchRule(siteAutomation(s, null), '421 4.7.28 x'), null)
    assert.equal(replyText({ code: 451, lines: ['x'] }), '451 x')
  })

  it('compiles every regex with re2js, so a catastrophic pattern still runs in linear time', () => {
    const evil = compileShaping([
      v({ default: { automation: [{ match: '^(a+)+$', action: 'suspend', duration: '1m' }] } }),
    ])
    const start = performance.now()
    assert.equal(matchRule(evil.default.automation, `${'a'.repeat(50_000)}!`), null)
    assert.ok(performance.now() - start < 1000)
  })
})

describe('shaping baseline', () => {
  const s = compileShaping([baseline])

  it('covers the major providers', () => {
    const site = (mx: string) => siteForMx(s, [mx])?.name
    assert.equal(site('alt1.aspmx.l.google.com'), 'google')
    assert.equal(site('gmail-smtp-in.l.google.com'), 'google')
    assert.equal(site('example-com.mail.protection.outlook.com'), 'microsoft')
    assert.equal(site('example-com.o-v1.mx.microsoft'), 'microsoft')
    assert.equal(site('outlook-com.olc.protection.outlook.com'), 'outlook')
    assert.equal(site('mta5.am0.yahoodns.net'), 'yahoo')
    assert.equal(site('mx01.mail.icloud.com'), 'apple')
    assert.equal(site('in1-smtp.messagingengine.com'), 'fastmail')
    assert.equal(site('mx0a-001.pphosted.com'), 'proofpoint')
    assert.equal(site('us-smtp-inbound-1.mimecast.com'), 'mimecast')
  })

  it('reacts to documented provider replies', () => {
    const rule = (mx: string, text: string) =>
      matchRule(
        siteAutomation(s, siteForMx(s, [mx])),
        text,
        classifyReply(shippedBounceRules(), parseReplyText(text)).category,
      )?.action
    assert.equal(rule('aspmx.l.google.com', '421 4.7.28 Our system has detected an unusual rate'), 'throttle')
    assert.equal(
      rule('x.mail.protection.outlook.com', '451 4.7.650 The mail server has been temporarily rate limited'),
      'throttle',
    )
    assert.equal(rule('x.olc.protection.outlook.com', '550 5.7.606 Access denied, banned sending IP'), 'suspend_source')
    assert.equal(rule('mta5.am0.yahoodns.net', '421 4.7.0 [TSS04] Messages temporarily deferred'), 'suspend')
    assert.equal(rule('mx01.mail.icloud.com', '450 4.7.1 Please try again later'), 'suspend')
    assert.equal(
      rule('x.example', '554 5.7.1 Service unavailable; client host blocked using zen.spamhaus.org'),
      'suspend_source',
    )
    // any reputation block, by its category: here Outlook.com's block list wording at an unknown site
    assert.equal(
      rule(
        'x.example',
        "550 5.7.1 Unfortunately, messages from [192.0.2.1] weren't sent. Please contact your Internet service provider since part of their network is on our block list (S3150).",
      ),
      'suspend_source',
    )
    assert.equal(rule('x.example', '250 2.0.0 ok'), undefined)
  })
})
