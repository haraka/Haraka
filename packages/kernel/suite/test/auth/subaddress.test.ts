import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { migrate, openSqliteDb, SqlDirectory } from '#auth'
import type { DomainName, PrincipalId } from 'haraka/core'
import type { AddressResolution, Principal } from 'haraka/sasl'

const db = openSqliteDb(':memory:')
const dir = new SqlDirectory({ db, separators: '+' })
const ids: Record<string, PrincipalId> = {}
const domain = (name: string, separators?: string, catchAll?: string) =>
  dir.admin.upsertDomain({
    name: name as DomainName,
    tenant: null,
    kind: 'local',
    ...(separators === undefined ? {} : { separators }),
    ...(catchAll === undefined ? {} : { catchAll: ids[catchAll] as PrincipalId }),
  })
const person = async (address: string, kind: Principal['kind'] = 'individual') => {
  const p = await dir.admin.upsertPrincipal({
    kind,
    name: address,
    tenant: null,
    account: null,
    emails: [address],
    disabled: false,
    ...(kind === 'list' ? { members: [ids['matt@both.test'] as PrincipalId] } : {}),
  })
  ids[address] = p.id
}

before(async () => {
  await migrate(db)
  await domain('both.test', '+-')
  await domain('plus.test')
  for (const a of ['matt@both.test', 'mary@both.test', 'mary-jane@both.test', 'ann@both.test', 'ann-foo@both.test'])
    await person(a)
  await person('team@both.test', 'list')
  await dir.admin.upsertAlias({ address: 'matt-foo@both.test', targets: ['mary@both.test'], tenant: null })
  for (const a of ['matt@plus.test', 'all@plus.test']) await person(a)
  await domain('catch.test', '', undefined)
  await person('matt@catch.test')
  await person('all@catch.test')
  await domain('catch.test', '', 'all@catch.test')
  await dir.admin.upsertDomain({
    name: 'alias.test' as DomainName,
    tenant: null,
    kind: 'alias',
    aliasOf: 'both.test' as DomainName,
    separators: '',
  })
})
after(() => db.close())

function outcome(r: AddressResolution): string {
  if (r.type === 'list') return `list ${r.list.name} ${r.detail ?? '(post)'}${r.commandAddress ? ' command' : ''}`
  if (r.type === 'principal') return `${r.principal.name}${r.detail === null ? '' : ` detail ${r.detail}`}`
  if (r.type === 'alias') return `alias -> ${r.targets.join(',')}`
  return r.type
}

describe('longest match: the subaddress cut tries the last separator first', () => {
  const table: readonly [address: string, want: string][] = [
    ['mary-jane+news@both.test', 'mary-jane@both.test detail news'],
    ['mary-jane@both.test', 'mary-jane@both.test'],
    ['mary+news@both.test', 'mary@both.test detail news'],
    ['matt-foo-bar@both.test', 'alias -> mary@both.test'],
    ['matt-bar-baz@both.test', 'matt@both.test detail bar-baz'],
    ['ann-foo-bar@both.test', 'ann-foo@both.test detail bar'],
    ['ann-x+y-z@both.test', 'ann@both.test detail x+y-z'],
    ['team-subscribe@both.test', 'list team@both.test subscribe command'],
    ['team-foo-bar@both.test', 'list team@both.test foo-bar'],
    ['-matt@both.test', 'unknown'],
    ['matt-tag@plus.test', 'unknown'],
    ['matt+a+b@plus.test', 'matt@plus.test detail a+b'],
  ]
  for (const [address, want] of table)
    test(address, async () => assert.equal(outcome(await dir.resolveAddress(address)), want))
})

test('a domain without separators has no subaddresses: the catch-all takes them', async () => {
  assert.equal(outcome(await dir.resolveAddress('matt+tag@catch.test')), 'all@catch.test')
  assert.equal(outcome(await dir.resolveAddress('matt@catch.test')), 'matt@catch.test')
})

test("an alias domain resolves with its target domain's separators", async () => {
  assert.equal(outcome(await dir.resolveAddress('mary-jane+news@alias.test')), 'mary-jane@both.test detail news')
})

test('a domain without its own separators uses the server default', async () => {
  const dashes = new SqlDirectory({ db, separators: '-' })
  assert.equal(outcome(await dashes.resolveAddress('matt-tag@plus.test')), 'matt@plus.test detail tag')
  assert.equal(outcome(await dashes.resolveAddress('matt+tag@plus.test')), 'unknown')
  assert.equal(outcome(await dashes.resolveAddress('mary-jane+x@both.test')), 'mary-jane@both.test detail x')
})
