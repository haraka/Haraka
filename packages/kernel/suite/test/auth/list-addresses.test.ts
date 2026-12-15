import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { migrate, openSqliteDb, SqlDirectory } from '#auth'
import type { DomainName } from 'haraka/core'
import type { AddressResolution } from 'haraka/sasl'

/** The domains' separators: absent (the server's `+`), `+-`, `-` only, and none. */
const DOMAINS = { 'plus.test': undefined, 'both.test': '+-', 'dash.test': '-', 'none.test': '' } as const
type Domain = keyof typeof DOMAINS

const db = openSqliteDb(':memory:')
const dir = new SqlDirectory({ db, separators: '+' })
before(async () => {
  await migrate(db)
  for (const [name, separators] of Object.entries(DOMAINS)) {
    await dir.admin.upsertDomain({
      name: name as DomainName,
      tenant: null,
      kind: 'local',
      ...(separators === undefined ? {} : { separators }),
    })
    const base = { tenant: null, account: null, disabled: false } as const
    const alice = await dir.admin.upsertPrincipal({
      ...base,
      kind: 'individual',
      name: `alice@${name}`,
      emails: [`alice@${name}`],
    })
    await dir.admin.upsertPrincipal({
      ...base,
      kind: 'list',
      name: `team@${name}`,
      emails: [`team@${name}`],
      members: [alice.id],
    })
    await dir.admin.upsertPrincipal({
      ...base,
      kind: 'list',
      name: `crew@${name}`,
      emails: [`crew@${name}`],
      members: [alice.id],
    })
    await dir.admin.upsertPrincipal({
      ...base,
      kind: 'individual',
      name: `crew-owner@${name}`,
      emails: [`crew-owner@${name}`],
    })
  }
})
after(() => db.close())

/** What a resolution says to the delivery step: the list and the detail its service gets, or who else. */
function outcome(r: AddressResolution): string {
  if (r.type === 'list') return `list ${r.list.name.split('@')[0]} ${r.detail ?? '(post)'}`
  if (r.type === 'principal')
    return `principal ${r.principal.name.split('@')[0]}${r.detail === null ? '' : ` ${r.detail}`}`
  return r.type
}

const MAC = '0123456789abcdef0123'
const TOKEN = '0123456789abcdef0123456789abcdef'
const HELD = '0123456789abcdef'

/** Every address the lists service receives, sends from or puts in its mail: the same list and detail on every domain. */
const LIST_FORMS: readonly [local: string, outcome: string][] = [
  ['team', 'list team (post)'],
  ['team+subscribe', 'list team subscribe'],
  ['team+unsubscribe', 'list team unsubscribe'],
  ['team+help', 'list team help'],
  ['team+owner', 'list team owner'],
  ['team+bounces', 'list team bounces'],
  [`team+bounces-${MAC}`, `list team bounces-${MAC}`],
  [`team+unsubscribe-${MAC}`, `list team unsubscribe-${MAC}`],
  [`team+confirm-${TOKEN}`, `list team confirm-${TOKEN}`],
  [`team+approve-${HELD}-${MAC}`, `list team approve-${HELD}-${MAC}`],
  [`team+reject-${HELD}-${MAC}`, `list team reject-${HELD}-${MAC}`],
  ['team+anything', 'list team anything'],
  ['team-subscribe', 'list team subscribe'],
  ['team-join', 'list team subscribe'],
  ['team-unsubscribe', 'list team unsubscribe'],
  ['team-leave', 'list team unsubscribe'],
  ['team-request', 'list team help'],
  ['team-help', 'list team help'],
  ['team-owner', 'list team owner'],
  ['crew-owner', 'principal crew-owner'],
]

/** Addresses the domain's separators decide. */
const BY_SEPARATORS: readonly [local: string, outcomes: Record<Domain, string>][] = [
  [
    'team-foo',
    { 'plus.test': 'unknown', 'both.test': 'list team foo', 'dash.test': 'list team foo', 'none.test': 'unknown' },
  ],
  [
    'alice+news',
    {
      'plus.test': 'principal alice news',
      'both.test': 'principal alice news',
      'dash.test': 'unknown',
      'none.test': 'unknown',
    },
  ],
  [
    'alice-news',
    {
      'plus.test': 'unknown',
      'both.test': 'principal alice news',
      'dash.test': 'principal alice news',
      'none.test': 'unknown',
    },
  ],
]

describe('list addresses resolve the same whatever the domain sets for separators', () => {
  for (const domain of Object.keys(DOMAINS) as Domain[])
    test(`${domain} (separators ${JSON.stringify(DOMAINS[domain]) ?? 'unset'})`, async () => {
      for (const [local, want] of LIST_FORMS)
        assert.equal(outcome(await dir.resolveAddress(`${local}@${domain}`)), want, `${local}@${domain}`)
      for (const [local, wants] of BY_SEPARATORS)
        assert.equal(outcome(await dir.resolveAddress(`${local}@${domain}`)), wants[domain], `${local}@${domain}`)
    })
})

test('a + address outside the separators is a command address: only a mailing list takes it', async () => {
  const flag = async (address: string) => {
    const r = await dir.resolveAddress(address)
    return r.type === 'list' && r.commandAddress === true
  }
  assert.equal(await flag('team+subscribe@dash.test'), true)
  assert.equal(await flag('team+subscribe@none.test'), true)
  // where + is a separator, it is the list's subaddress, which a plain list takes as a post
  assert.equal(await flag('team+subscribe@plus.test'), false)
  assert.equal(await flag('team+subscribe@both.test'), false)
})
