import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { PRESETS } from 'haraka/core/rights'
import { ApiError } from '../../src/admin-ui/api.ts'
import { AdminSession } from '../../src/admin-ui/session.ts'
import {
  type AccountShare,
  granteeLabel,
  LEVELS,
  levelOf,
  readOnlyPrincipal,
  shareProblem,
  shareRights,
} from '../../src/admin-ui/sharing.ts'
import { cookieFetch } from './support/http.ts'
import { OPERATOR, type Suite, startSuite } from './support/server.ts'

test('levels in plain words map to the presets and back; anything else is custom', () => {
  assert.equal(levelOf('mailbox', PRESETS.mailbox.read).label, 'Can read')
  assert.equal(levelOf('calendar', '0').label, 'Can see free/busy only')
  assert.equal(levelOf('calendar', 'lrs').id, 'read', 'normalised: r brings 0')
  assert.equal(levelOf('addressbook', undefined).id, 'none')
  assert.deepEqual(levelOf('mailbox', 'lrw'), { id: 'custom', label: 'Custom (lrw)', rights: 'lrw' })
  for (const kind of ['mailbox', 'calendar', 'addressbook'] as const)
    for (const l of LEVELS[kind]) assert.equal(levelOf(kind, l.rights).id, l.id)
  assert.deepEqual(shareRights({ mailbox: 'lrs', calendar: '', addressbook: 'lrz' }), {
    mailbox: 'lrs',
    addressbook: 'lr',
  })
})

test('grantee labels, refusals in plain words, LDAP principals', () => {
  assert.equal(granteeLabel({ grantee: 'anyone', name: 'anyone' }), 'Everyone in the tenant')
  assert.equal(granteeLabel({ grantee: 'g1', name: '$team@x.test' }), 'Group team@x.test')
  assert.equal(granteeLabel({ grantee: 'p9', name: null }), 'Deleted principal (p9)')
  assert.equal(granteeLabel({ grantee: 'p2', name: 'b@x.test' }), 'b@x.test')
  assert.match(shareProblem(new ApiError(404, 'not-found', 'not a share target'), 'x@y.test'), /^x@y.test cannot/)
  assert.equal(shareProblem(new Error('offline'), 'x@y.test'), 'offline')
  assert.equal(readOnlyPrincipal({ id: 'ldap:1234' }), true)
  assert.equal(readOnlyPrincipal({ id: 'p1' }), false)
})

let suite: Suite
let assets: string
before(async () => {
  assets = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-ui-sharing-'))
  fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><title>t</title>')
  suite = await startSuite({ assets })
})
after(async () => {
  await suite?.close()
  fs.rmSync(assets, { recursive: true, force: true })
})

const session = async (username: string, password: string) => {
  const s = new AdminSession({ authUrl: `${suite.url}/auth`, apiUrl: `${suite.url}/api/v1` }, cookieFetch(suite.url))
  await s.signIn(username, password)
  assert.equal(s.state.status, 'ready', s.state.error ?? '')
  return s
}

test('a new shared account in a tenant: the operator names its group by address, sets the seen mode, removes', async () => {
  const op = await session(OPERATOR.username, OPERATOR.password)
  await op.directory.putTenant({ id: 'globex', name: 'Globex' })
  await op.directory.putDomain({ name: 'globex.test', tenant: 'globex', kind: 'local' })
  const make = (kind: 'individual' | 'shared' | 'group', name: string, extra = {}) =>
    op.directory.createPrincipal({ kind, name, emails: [name], tenant: 'globex', ...extra })
  const support = await make('shared', 'support@globex.test')
  const bob = await make('individual', 'bob@globex.test', { password: 'bob-password-1' })
  const team = await make('group', 'team@globex.test', { members: [bob.id] })
  const other = await op.directory.createPrincipal({ name: 'eve@admin.test', emails: ['eve@admin.test'] })
  const account = support.account as string
  const empty = await op.sharing.shares(account)
  // the account did not exist until now: managing it creates it, with the default free/busy template
  assert.deepEqual(
    empty.items.map((s) => [granteeLabel(s), levelOf('calendar', s.rights.calendar).label]),
    [['Everyone in the tenant', 'Can see free/busy only']],
  )
  assert.equal(empty.settings.seen, 'shared', 'shared accounts default to one unread state (SH20)')

  const saved = await op.sharing.setShare(account, 'team@globex.test', {
    rights: shareRights({ mailbox: PRESETS.mailbox.write, calendar: PRESETS.calendar.read }),
    send: 'as',
  })
  assert.equal(saved.grantee, team.id)
  const listed = (await op.sharing.shares(account)).items.find((s) => s.grantee === team.id)
  assert.equal(granteeLabel(listed as AccountShare), 'Group team@globex.test')
  assert.equal(levelOf('mailbox', listed?.rights.mailbox).id, 'write')
  assert.equal(levelOf('calendar', listed?.rights.calendar).id, 'read')
  assert.equal(listed?.send, 'as')

  assert.deepEqual(await op.sharing.setSeen(account, 'per-user'), { seen: 'per-user' })
  assert.equal((await op.sharing.shares(account)).settings.seen, 'per-user')
  await assert.rejects(op.sharing.setSeen(account, 'nonsense' as never), /seen must be/)

  // refusals: another tenant's person, a shared account, an unknown address, the owner
  for (const who of [other.name, 'support@globex.test', 'nobody@globex.test'])
    await assert.rejects(op.sharing.setShare(account, who, { rights: { mailbox: 'lr' }, send: null }), (err) =>
      /cannot be given access/.test(shareProblem(err, who)),
    )
  await assert.rejects(op.sharing.setShare(account, support.id, { rights: { mailbox: 'lr' }, send: null }), /owner/)
  await op.sharing.removeShare(account, team.id)
  await op.sharing.removeShare(account, 'anyone')
  assert.deepEqual((await op.sharing.shares(account)).items, [])

  // a plain user manages only its own account (delegation), never the shared one
  const user = await session('bob@globex.test', 'bob-password-1')
  await assert.rejects(user.sharing.shares(account), /not-found/)
  assert.deepEqual(
    (await user.sharing.shares(bob.account as string)).items.map((s) => s.grantee),
    ['anyone'],
  )
})
