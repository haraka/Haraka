import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { type DirectoryBackend, directoryPrincipals, type Principal, plainMechanism } from '@haraka/auth'
import type { AccountId, PrincipalId } from 'haraka/core'
import {
  createGroupwareService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createMemoryGroupwareDriver,
  createMemoryShareIndex,
  createSharingService,
  createStoreService,
  DEFAULT_GROUPWARE_DEFAULTS,
  groupwareSharingDriver,
  StoreError,
} from 'haraka-suite/store'
import { fixtureIndexer } from '../../../../conformance/store/fixture-index.ts'
import { authenticator, ctx, drive, type Fixture, fixture } from './support.ts'

describe('sharing principals over the directory', () => {
  let f: Fixture
  let team: Principal
  let staff: Principal
  let carol: Principal
  let support: Principal
  before(async () => {
    f = await fixture()
    const admin = f.dir.admin
    carol = await admin.upsertPrincipal({
      kind: 'individual',
      name: 'carol',
      tenant: null,
      account: 'carol' as AccountId,
      emails: ['carol@example.com'],
      disabled: false,
    })
    team = await admin.upsertPrincipal({
      kind: 'group',
      name: 'team',
      tenant: null,
      account: null,
      emails: [],
      disabled: false,
      members: [carol.id],
    })
    staff = await admin.upsertPrincipal({
      kind: 'group',
      name: 'staff',
      tenant: null,
      account: null,
      emails: [],
      disabled: false,
      members: [team.id],
    })
    support = await admin.upsertPrincipal({
      kind: 'shared',
      name: 'support',
      tenant: null,
      account: 'support' as AccountId,
      emails: ['support@example.com'],
      disabled: false,
    })
    await admin.setPassword(support.id, 'teamwork1')
  })
  after(() => f.close())

  test('SH9: a shared account authenticates with no mechanism', async () => {
    const { auth } = authenticator(f.dir, {
      tokens: [{ name: 't', verify: async (token) => (token === 'support' ? { principal: support.id } : null) }],
    })
    assert.deepEqual(await auth.password(ctx(), 'PLAIN', 'support', 'teamwork1', null), {
      ok: false,
      reason: 'unknown-user',
    })
    const [step] = await drive(plainMechanism(auth).start(ctx()), '\0support@example.com\0teamwork1')
    assert.equal(step?.type, 'failure')
    assert.equal((await auth.token(ctx(), 'OAUTHBEARER', 'support', null)).ok, false)
  })

  test('resolves ids, accounts, logins, addresses, $groups and transitive memberships', async () => {
    const r = directoryPrincipals(f.dir)
    assert.equal((await r.principal(carol.id))?.name, 'carol')
    assert.equal((await r.byAccount('support' as AccountId))?.id, support.id)
    assert.equal((await r.lookup('carol'))?.id, carol.id)
    assert.equal((await r.lookup('carol@example.com'))?.id, carol.id)
    assert.equal((await r.lookup('carol+lists@example.com'))?.id, carol.id)
    assert.equal((await r.lookup('$team'))?.id, team.id)
    assert.equal(await r.lookup('$carol'), null)
    assert.equal(await r.lookup('nobody@example.com'), null)
    assert.deepEqual((await r.groupsOf(carol.id)).toSorted(), [staff.id, team.id].toSorted())
    assert.deepEqual(await r.groupsOf(staff.id), [])
    const groups = await r.search({ tenant: null, kinds: ['group'], limit: 10 })
    assert.deepEqual(groups.items.map((p) => p.name).toSorted(), ['staff', 'team'])
    const found = await r.search({ tenant: null, text: 'carol', kinds: ['individual', 'shared'], limit: 10 })
    assert.deepEqual(
      found.items.map((p) => p.name),
      ['carol'],
    )
    const bare: DirectoryBackend = {
      name: 'bare',
      capabilities: f.dir.capabilities,
      principal: (id) => f.dir.principal(id),
      lookup: (login) => f.dir.lookup(login),
      resolveAddress: (a) => f.dir.resolveAddress(a),
      domain: (d) => f.dir.domain(d),
      verifyPassword: (p, pw) => f.dir.verifyPassword(p, pw),
    }
    const none = directoryPrincipals(() => undefined)
    assert.equal(await none.lookup('carol'), null)
    assert.equal(await none.principal(carol.id), null)
    assert.equal((await directoryPrincipals(() => f.dir).lookup('carol'))?.id, carol.id)
    const plain = directoryPrincipals(bare)
    assert.equal(await plain.byAccount('carol' as AccountId), null)
    assert.deepEqual(await plain.search({ tenant: null, limit: 5 }), { items: [], next: null })
  })

  test('invariant 12: leaving a group revokes access within membership_ttl, with no ACL change', async () => {
    let now = 1_000_000
    const notifier = createInProcessNotifier()
    const driver = createMemoryDriver()
    const store = createStoreService({ driver, blobs: createMemoryBlobStore(), notifier, indexer: fixtureIndexer() })
    const gwDriver = createMemoryGroupwareDriver()
    const groupware = createGroupwareService({ driver: gwDriver, notifier })
    const alice = await f.dir.admin.upsertPrincipal({ ...f.alice, account: 'alice' as AccountId })
    for (const a of ['alice', 'carol']) await store.ensureAccount(a as AccountId)
    const sharing = createSharingService({
      store,
      groupware,
      principals: directoryPrincipals(f.dir),
      notifier,
      driver: groupwareSharingDriver({
        groupware: gwDriver,
        index: createMemoryShareIndex(),
        defaults: DEFAULT_GROUPWARE_DEFAULTS,
      }),
      now: () => now,
    })
    const owner = await sharing.actor(alice.id)
    const mail = await sharing.openMail(owner, 'alice' as AccountId)
    const inbox = (await mail.mailboxes()).find((m) => m.name === 'INBOX')?.id
    assert.ok(inbox)
    await mail.setAcl(inbox, { identifier: staff.id, rights: 'lr' })
    const member = await sharing.actor(carol.id)
    const view = await sharing.openMail(member, 'alice' as AccountId)
    assert.deepEqual(
      (await view.mailboxes()).map((m) => m.name),
      ['INBOX'],
    )
    await f.dir.admin.upsertPrincipal({ ...team, members: [] })
    assert.equal((await view.status(inbox)).messages, 0)
    now += 61_000
    await assert.rejects(view.status(inbox), (e) => e instanceof StoreError && e.code === 'STORE_NO_MAILBOX')
    assert.deepEqual(await mail.getAcl(inbox), [{ identifier: staff.id as PrincipalId, rights: 'lr' }])
    await view.close()
    await mail.close()
    await store.close()
  })
})
