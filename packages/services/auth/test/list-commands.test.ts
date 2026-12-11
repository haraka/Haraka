import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { SqlDirectory } from '@haraka/auth'
import type { Principal } from '@haraka/sasl'
import { type Fixture, fixture } from './support.ts'

let f: Fixture
let team: Principal
before(async () => {
  f = await fixture()
  team = await f.dir.admin.upsertPrincipal({
    kind: 'list',
    name: 'team',
    tenant: null,
    account: null,
    emails: ['team@example.com'],
    members: [f.alice.id],
    disabled: false,
  })
  await f.dir.admin.upsertPrincipal({
    kind: 'group',
    name: 'staff',
    tenant: null,
    account: null,
    emails: ['staff@example.com'],
    members: [f.alice.id],
    disabled: false,
  })
})
after(() => f.close())

const list = (detail: string | null) => ({ type: 'list', list: team, members: ['alice@example.com'], detail })
const command = (detail: string) => ({ ...list(detail), commandAddress: true })

test('the command addresses of other list managers resolve to the list with the command they stand for', async () => {
  const commands = {
    subscribe: 'subscribe',
    join: 'subscribe',
    unsubscribe: 'unsubscribe',
    leave: 'unsubscribe',
    request: 'help',
    help: 'help',
    owner: 'owner',
  }
  for (const [suffix, plus] of Object.entries(commands))
    assert.deepEqual(await f.dir.resolveAddress(`Team-${suffix}@example.com`), command(plus), suffix)
  assert.deepEqual(await f.dir.resolveAddress('team+subscribe@example.com'), list('subscribe'))
  assert.deepEqual(await f.dir.resolveAddress('team@example.com'), list(null))
  for (const address of [
    'team-bounces@example.com',
    'team-sub@example.com',
    'team-unsub@example.com',
    'alice-subscribe@example.com',
    'staff-subscribe@example.com',
    'gone-subscribe@example.com',
  ])
    assert.deepEqual(await f.dir.resolveAddress(address), { type: 'unknown' }, address)
})

test('an account or alias at a command address keeps its mail', async () => {
  const help = await f.dir.admin.upsertPrincipal({
    kind: 'individual',
    name: 'team-help',
    tenant: null,
    account: null,
    emails: ['team-help@example.com'],
    disabled: false,
  })
  await f.dir.admin.upsertAlias({ address: 'team-owner@example.com', targets: ['alice@example.com'], tenant: null })
  assert.deepEqual(await f.dir.resolveAddress('team-help@example.com'), {
    type: 'principal',
    principal: help,
    detail: null,
  })
  assert.deepEqual(await f.dir.resolveAddress('team-owner@example.com'), {
    type: 'alias',
    targets: ['alice@example.com'],
  })
})

test('with - as a subaddress separator, team-subscribe@ is still the subscribe command', async () => {
  const dir = new SqlDirectory({ db: f.db, separators: '+-' })
  assert.deepEqual(await dir.resolveAddress('team-subscribe@example.com'), command('subscribe'))
  const alice = await dir.resolveAddress('alice-subscribe@example.com')
  assert.equal(alice.type === 'principal' && alice.detail, 'subscribe')
})
