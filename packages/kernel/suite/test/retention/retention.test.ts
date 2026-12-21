import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, PrincipalId, TenantId } from 'haraka/core'
import { type Collection, groupwareParser, indexWindow } from '#groupware'
import {
  createHoldGuard,
  createMemoryArchive,
  createRetentionState,
  type Hold,
  holdsOn,
  listAll,
  type Policy,
  policyFor,
  readJson,
  type RunReport,
} from '#retention'
import { waitFor } from '@haraka/testing'
import { ALICE, BOB, CAROL, DAY, raw, setup } from './support.ts'

const text = (b: Uint8Array | null) => Buffer.from(b as Uint8Array).toString()
const uids = async (
  s: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['open']>>,
  id: Parameters<typeof s.status>[0],
) => (await s.status(id)).messages

describe('policyFor', () => {
  const at = 0
  const p = (id: string, scope: Policy['scope'], mailbox: Policy['mailbox'], days = 1): Policy => ({
    id,
    scope,
    mailbox,
    days,
    archive: false,
    createdAt: at,
    updatedAt: at,
  })
  const owner = { principal: 'p1' as PrincipalId, tenant: 't1' as TenantId }
  const trash = { name: 'Trash', specialUse: ['\\Trash' as const] }
  const policies = [
    p('install-all', { type: 'install' }, { type: 'all' }),
    p('tenant-trash', { type: 'tenant', tenant: 't1' as TenantId }, { type: 'role', role: '\\Trash' }),
    p('principal-all', { type: 'principal', principal: 'p1' as PrincipalId, name: 'p1' }, { type: 'all' }),
    p('other-tenant', { type: 'tenant', tenant: 't2' as TenantId }, { type: 'name', name: 'Trash' }),
    p(
      'other-principal',
      { type: 'principal', principal: 'p2' as PrincipalId, name: 'p2' },
      { type: 'name', name: 'Trash' },
    ),
  ]

  it('prefers the most precise mailbox, then the narrowest scope', () => {
    assert.equal(policyFor(policies, owner, trash)?.id, 'tenant-trash')
    assert.equal(policyFor(policies, owner, { name: 'INBOX', specialUse: [] })?.id, 'principal-all')
    assert.equal(policyFor(policies, null, trash)?.id, 'install-all')
    assert.equal(policyFor(policies, { ...owner, tenant: null }, trash)?.id, 'principal-all')
    const byName = [...policies, p('name', { type: 'install' }, { type: 'name', name: 'inbox' })]
    assert.equal(policyFor(byName, owner, { name: 'INBOX', specialUse: [] })?.id, 'name')
    assert.equal(policyFor([], owner, trash), null)
  })
})

describe('holdsOn', () => {
  const hold = (id: string, scope: Hold['scope']): Hold => ({
    id,
    scope,
    reason: 'r',
    createdAt: 0,
    createdBy: 'tester',
    releasedAt: null,
    releasedBy: null,
  })
  const holds = [
    hold('tenant', { type: 'tenant', tenant: 't1' as TenantId }),
    hold('alice', { type: 'principal', principal: 'p1' as PrincipalId, account: 'alice' as AccountId, name: 'a' }),
  ]
  const ids = (account: string, owner: Parameters<typeof holdsOn>[2]) =>
    holdsOn(holds, account as AccountId, owner).map((h) => h.id)

  it('a tenant hold covers its tenant’s accounts and, failing closed, every account without an owner', () => {
    assert.deepEqual(ids('alice', { principal: 'p1' as PrincipalId, tenant: 't1' as TenantId }), ['tenant', 'alice'])
    assert.deepEqual(ids('bob', { principal: 'p2' as PrincipalId, tenant: 't2' as TenantId }), [])
    assert.deepEqual(ids('carol', { principal: 'p3' as PrincipalId, tenant: null }), [])
    assert.deepEqual(ids('orphan', null), ['tenant'])
  })
})

describe('retention runs', () => {
  it('deletes what policies say is old, archives first when asked, and reports a dry run', async () => {
    const t = await setup()
    try {
      const alice = await t.open(ALICE)
      const bob = await t.open(BOB)
      await t.append(alice, 'Trash', 1, 2, 3)
      await t.append(alice, 'INBOX', 4)
      await t.append(bob, 'Junk', 5)
      await t.append(bob, 'Trash', 6)
      assert.equal(
        (
          await t.api('POST', '/policies', {
            scope: { type: 'install' },
            mailbox: { type: 'role', role: 'Trash' },
            days: 30,
            archive: true,
          })
        ).status,
        201,
      )
      const junk = await t.api('POST', '/policies', {
        scope: { type: 'principal', principal: 'bob@two.test' },
        mailbox: { type: 'name', name: 'Junk' },
        days: 7,
      })
      assert.equal(junk.status, 201)
      assert.deepEqual(junk.body.scope, { type: 'principal', principal: 'p-bob', name: 'bob@two.test' })
      await t.api('POST', '/policies', { scope: { type: 'tenant', tenant: 't1' }, mailbox: { type: 'all' }, days: 365 })

      t.advance(10 * DAY)
      await t.append(alice, 'Trash', 7)
      const early = (await t.runNow({ dryRun: true })) as RunReport
      assert.deepEqual([early.dryRun, early.messages, early.accounts], [true, 1, 3])
      assert.deepEqual(early.items, [
        { account: BOB, mailbox: 'Junk', policy: junk.body.id, messages: 1, bytes: raw(5).length },
      ])

      t.advance(25 * DAY)
      const dry = (await t.runNow({ dryRun: true })) as RunReport
      assert.equal(dry.messages, 5)
      assert.equal(await uids(alice, await t.box(alice, 'Trash')), 4, 'a dry run deletes nothing')
      assert.equal((await listAll(t.archive, 'archive/')).length, 0)
      assert.equal((await t.api('GET', '/status')).body.nextRunAt, null, 'a dry run sets no next run')

      t.advance(1)
      const report = (await t.runNow({})) as RunReport
      assert.deepEqual(
        [report.dryRun, report.trigger, report.messages, report.archived, report.errors],
        [false, 'admin', 5, 4, []],
      )
      assert.equal(await uids(alice, await t.box(alice, 'Trash')), 1, 'message 7 is 25 days old')
      assert.equal(await uids(alice, await t.box(alice, 'INBOX')), 1)
      assert.equal(await uids(bob, await t.box(bob, 'Junk')), 0)
      assert.equal(await uids(bob, await t.box(bob, 'Trash')), 0)

      const files = await listAll(t.archive, 'archive/alice/')
      const manifestKey = files.find((f) => f.endsWith('manifest.json')) as string
      const manifest = (await readJson(t.archive, manifestKey)) as {
        messages: { file: string; mailbox: string; uid: number }[]
      }
      assert.deepEqual(
        manifest.messages.map((m) => [m.mailbox, m.uid]),
        [
          ['Trash', 1],
          ['Trash', 2],
          ['Trash', 3],
        ],
      )
      assert.equal(text(await t.archive.get((manifest.messages[0] as { file: string }).file)), raw(1))
      assert.equal(files.filter((f) => f.endsWith('.eml')).length, 3)

      assert.equal(t.counts.get('retention_messages_deleted_total'), 5)
      assert.equal(t.counts.get('retention_messages_archived_total'), 4)
      assert.equal(t.counts.get('retention_runs_total{"mode":"dry-run","result":"ok"}'), 2)
      const runs = (await t.api('GET', '/runs?limit=2')).body.items as RunReport[]
      assert.deepEqual(
        runs.map((r) => r.dryRun),
        [false, true],
      )
      const audit = (await t.api('GET', '/audit')).body.items as { action: string; actor: string }[]
      assert.deepEqual(
        audit.map((a) => a.action),
        ['run', 'run', 'run', 'policy-create', 'policy-create', 'policy-create'],
      )
      assert.equal(audit[0]?.actor, 'tester')
      const status = (await t.api('GET', '/status')).body
      assert.equal(status.policies, 3)
      assert.equal(status.lastRun.id, report.id)
      assert.equal(status.nextRunAt, report.startedAt + DAY)
    } finally {
      await t.close()
    }
  })

  it('reports a failing account and goes on', async () => {
    const t = await setup()
    try {
      await t.api('POST', '/policies', { scope: { type: 'install' }, mailbox: { type: 'all' }, days: 1, archive: true })
      await t.append(await t.open(ALICE), 'INBOX', 1)
      await t.append(await t.open(BOB), 'INBOX', 2)
      t.advance(2 * DAY)
      const put = t.archive.put
      t.archive.put = async (key, bytes) => {
        if (key.startsWith('archive/alice/')) throw new Error('disk full')
        return put(key, bytes)
      }
      const report = (await t.runNow({})) as RunReport
      assert.deepEqual(report.errors, ['alice: disk full'])
      assert.equal(report.messages, 1)
      assert.equal(t.counts.get('retention_runs_total{"mode":"run","result":"error"}'), 1)
    } finally {
      await t.close()
    }
  })
})

describe('legal hold', () => {
  it('keeps what a held user deletes, skips held accounts, and purges the copies after release', async () => {
    const t = await setup()
    try {
      const alice = await t.open(ALICE)
      const bob = await t.open(BOB)
      await t.append(alice, 'INBOX', 1, 2)
      await t.append(bob, 'Trash', 3)
      await t.api('POST', '/policies', { scope: { type: 'install' }, mailbox: { type: 'all' }, days: 1 })
      const hold = await t.api('POST', '/holds', {
        scope: { type: 'principal', principal: 'alice@one.test' },
        reason: 'case 42',
      })
      assert.equal(hold.status, 201)
      assert.deepEqual(hold.body.scope, {
        type: 'principal',
        principal: 'p-alice',
        name: 'alice@one.test',
        account: 'alice',
      })
      const tenantHold = await t.api('POST', '/holds', { scope: { type: 'tenant', tenant: 't2' }, reason: 'audit' })

      const inbox = await t.box(alice, 'INBOX')
      await alice.store(inbox, { ranges: [[1, 1]] }, { op: 'add', flags: ['\\Deleted'] }, null, {
        protocol: 'imap',
        session: null,
      })
      await alice.expunge(inbox, null, { protocol: 'imap', session: null })
      assert.equal(await uids(alice, inbox), 1, 'the user sees the delete')
      const held = await listAll(t.archive, 'held/alice/')
      assert.equal(held.length, 2)
      assert.equal(text(await t.archive.get(held.find((k) => k.endsWith('.eml')) as string)), raw(1))
      const record = (await readJson(t.archive, held.find((k) => k.endsWith('.json')) as string)) as {
        mailbox: { name: string }
        uid: number
      }
      assert.deepEqual([record.mailbox.name, record.uid], ['INBOX', 1])
      assert.equal(t.counts.get('retention_held_copies_total{"kind":"message"}'), 1)

      t.advance(5 * DAY)
      const r1 = (await t.runNow({})) as RunReport
      assert.deepEqual([r1.held, r1.messages], [2, 0], 'alice and bob (tenant t2) are held; carol has nothing')
      assert.equal(await uids(bob, await t.box(bob, 'Trash')), 1)
      await assert.rejects(t.store.deleteAccount(ALICE), /legal hold/)

      assert.equal((await t.api('POST', `/holds/${hold.body.id}/release`)).status, 200)
      assert.equal((await t.api('POST', `/holds/${hold.body.id}/release`)).status, 409)
      await t.api('POST', `/holds/${tenantHold.body.id}/release`)
      const dry = (await t.runNow({ dryRun: true })) as RunReport
      assert.deepEqual([dry.heldCopiesPurged, (await listAll(t.archive, 'held/')).length], [1, 2])
      const r2 = (await t.runNow({})) as RunReport
      assert.deepEqual([r2.held, r2.messages, r2.heldCopiesPurged], [0, 2, 1])
      assert.deepEqual(await listAll(t.archive, 'held/'), [])

      const audit = ((await t.api('GET', '/audit?limit=50')).body.items as { action: string }[]).map((a) => a.action)
      assert.ok(['hold-create', 'hold-release', 'held-purge'].every((a) => audit.includes(a)))
      const listed = (await t.api('GET', '/holds')).body.items as { releasedBy: string }[]
      assert.deepEqual(
        listed.map((h) => h.releasedBy),
        ['tester', 'tester'],
      )
      assert.equal((await t.api('GET', `/holds/${hold.body.id}`)).body.reason, 'case 42')
    } finally {
      await t.close()
    }
  })

  it('keeps deleted calendar objects of a held account', async () => {
    const t = await setup()
    try {
      await t.api('POST', '/holds', { scope: { type: 'principal', principal: 'p-carol' }, reason: 'r' })
      const gw = await t.groupware.open(CAROL)
      const book = ((await gw.collectionByName('addressbook', 'default')) as Collection).id
      const card = Buffer.from('BEGIN:VCARD\r\nVERSION:4.0\r\nUID:c1\r\nFN:C\r\nEND:VCARD\r\n')
      const parsed = groupwareParser.parseObject('addressbook', card, 'c1.vcf', { window: indexWindow(t.now()) })
      await gw.put(book, 'c1.vcf', card, parsed, {
        precondition: { type: 'none' },
        contentType: 'text/vcard',
        origin: { via: 'admin', session: null, principal: null },
      })
      await gw.delete(book, 'c1.vcf', { type: 'none' }, { via: 'admin', session: null, principal: null })
      const held = await listAll(t.archive, 'held/carol/')
      assert.equal(text(await t.archive.get(held.find((k) => k.endsWith('.vcf')) as string)), card.toString())
      assert.equal(t.counts.get('retention_held_copies_total{"kind":"object"}'), 1)
    } finally {
      await t.close()
    }
  })
})

describe('legal hold on groupware writes', () => {
  const vcard = (fn: string) => Buffer.from(`BEGIN:VCARD\r\nVERSION:4.0\r\nUID:${fn}\r\nFN:${fn}\r\nEND:VCARD\r\n`)
  const origin = { via: 'carddav', session: null, principal: 'p-carol' as PrincipalId } as const
  async function edits(t: Awaited<ReturnType<typeof setup>>) {
    const gw = await t.groupware.open(CAROL)
    const book = ((await gw.collectionByName('addressbook', 'default')) as Collection).id
    const put = (name: string, card: Buffer) =>
      gw.put(
        book,
        name,
        card,
        groupwareParser.parseObject('addressbook', card, name, { window: indexWindow(t.now()) }),
        { precondition: { type: 'none' }, contentType: 'text/vcard', origin },
      )
    await put('c1.vcf', vcard('v1'))
    await put('c2.vcf', vcard('other'))
    t.advance(1000)
    await put('c1.vcf', vcard('v2'))
    t.advance(1000)
    await gw.move(book, 'c2.vcf', book, 'c1.vcf', { precondition: { type: 'none' }, overwrite: true, origin })
  }

  it('keeps the version a held account overwrites by PUT or MOVE, with its path, time and actor, and exports it', async () => {
    const t = await setup()
    try {
      await t.api('POST', '/holds', { scope: { type: 'principal', principal: 'p-carol' }, reason: 'r' })
      const start = t.now()
      await edits(t)
      const keys = await listAll(t.archive, 'held/carol/')
      const records = []
      for (const k of keys.filter((k) => k.endsWith('.json')))
        records.push(
          (await readJson(t.archive, k)) as {
            name: string
            collection: string
            removedAt: number
            file: string
            origin: unknown
          },
        )
      assert.deepEqual(await Promise.all(records.map(async (r) => text(await t.archive.get(r.file)))), [
        vcard('v1').toString(),
        vcard('v2').toString(),
      ])
      assert.deepEqual(
        records.map((r) => [r.collection, r.name, r.removedAt - start, r.origin]),
        [
          ['default', 'c1.vcf', 1000, origin],
          ['default', 'c1.vcf', 2000, origin],
        ],
      )

      const started = await t.api('POST', '/exports', { principal: 'carol@three.test' })
      await waitFor(
        async () => (await t.api('GET', `/exports/${started.body.id}`)).body.status === 'done',
        'the export',
      )
      const manifest = (await readJson(t.archive, `exports/${started.body.id}/manifest.json`)) as { held: string[] }
      assert.equal(manifest.held.filter((f) => f.endsWith('.vcf')).length, 2)
    } finally {
      await t.close()
    }
  })

  it('keeps nothing without a hold', async () => {
    const t = await setup()
    try {
      await edits(t)
      assert.deepEqual(await listAll(t.archive, 'held/'), [])
      assert.equal(t.counts.get('retention_held_copies_total{"kind":"object"}'), undefined)
    } finally {
      await t.close()
    }
  })
})

describe('tombstone trimming', () => {
  it('trims mail and groupware change logs back to the newest checkpoint older than the bound', async () => {
    const t = await setup({ tombstoneMaxAgeMs: 30 * DAY })
    try {
      const alice = await t.open(ALICE)
      await t.append(alice, 'INBOX', 1, 2)
      const inbox = await t.box(alice, 'INBOX')
      await alice.store(inbox, { ranges: [[1, 1]] }, { op: 'add', flags: ['\\Deleted'] }, null, {
        protocol: 'imap',
        session: null,
      })
      await alice.expunge(inbox, null, { protocol: 'imap', session: null })
      const gw = await t.groupware.open(ALICE)
      const book = ((await gw.collectionByName('addressbook', 'default')) as Collection).id
      const card = Buffer.from('BEGIN:VCARD\r\nVERSION:4.0\r\nUID:c1\r\nFN:C\r\nEND:VCARD\r\n')
      const origin = { via: 'admin', session: null, principal: null } as const
      await gw.put(
        book,
        'c1.vcf',
        card,
        groupwareParser.parseObject('addressbook', card, 'c1.vcf', { window: indexWindow(t.now()) }),
        {
          precondition: { type: 'none' },
          contentType: 'text/vcard',
          origin,
        },
      )
      await gw.delete(book, 'c1.vcf', { type: 'none' }, origin)
      const mark = (await alice.changesSince(0n as never, 1000)) as { highest: bigint }
      const gwMark = await gw.token()

      const first = (await t.runNow({})) as RunReport
      assert.equal(first.tombstones, 0, 'the first run only records where the logs stand')
      t.advance(31 * DAY)
      const dry = (await t.runNow({ dryRun: true })) as RunReport
      assert.equal(dry.tombstones, 0)
      assert.equal((await alice.changesSince(0n as never, 1000)).status, 'ok')
      t.advance(1)
      const second = (await t.runNow({})) as RunReport
      assert.ok(second.tombstones > 0)
      assert.equal((await alice.changesSince(0n as never, 1000)).status, 'expired')
      assert.equal(
        (await alice.changesSince(mark.highest as never, 1000)).status,
        'ok',
        'a client synced at the checkpoint',
      )
      assert.equal((await gw.changesSince({ kind: 'addressbook' }, 1n as never, 100)).status, 'expired')
      assert.equal((await gw.changesSince({ kind: 'addressbook' }, gwMark, 100)).status, 'ok')
      assert.equal(t.counts.get('retention_tombstones_trimmed_total'), second.tombstones)
      const saved = await t.retention.state.checkpoints(ALICE)
      assert.equal(saved.mail.length, 2, 'the used checkpoint and the new one')
    } finally {
      await t.close()
    }
  })
})

describe('file tombstone trimming', () => {
  it('trims the file change log back to the newest checkpoint older than the bound', async () => {
    const t = await setup({ tombstoneMaxAgeMs: 30 * DAY })
    try {
      const store = await t.files.open(ALICE)
      const root = await store.root()
      const origin = { protocol: 'system', principal: null, session: null } as const
      const { node } = await store.put({ parent: root.id, name: 'a.txt' }, new Blob(['a']).stream(), { origin })
      await store.destroy([node.id], false, { onExists: 'fail', origin, atomic: false })
      const mark = await store.token()

      assert.equal((await t.runNow({})).tombstones, 0, 'the first run only records where the log stands')
      t.advance(31 * DAY)
      assert.equal((await t.runNow({ dryRun: true })).tombstones, 0)
      assert.equal((await store.changesSince({ account: true }, 0n, 100)).status, 'ok')
      t.advance(1)
      const second = (await t.runNow({})) as RunReport
      assert.ok(second.tombstones > 0)
      assert.equal((await store.changesSince({ account: true }, 0n, 100)).status, 'expired')
      assert.equal((await store.changesSince({ account: true }, mark, 100)).status, 'ok')
      assert.equal((await t.retention.state.checkpoints(ALICE)).files.length, 2, 'the used checkpoint and the new one')
    } finally {
      await t.close()
    }
  })

  it('leaves the log of an account without files alone, and an old checkpoint file without a files list readable', async () => {
    const t = await setup({ tombstoneMaxAgeMs: 30 * DAY })
    try {
      await t.archive.put('state/checkpoints/alice.json', Buffer.from(JSON.stringify({ mail: [], groupware: [] })))
      assert.deepEqual((await t.retention.state.checkpoints(ALICE)).files, [])
      assert.equal((await t.runNow({})).errors.length, 0)
      assert.deepEqual((await t.retention.state.checkpoints(BOB)).files, [], 'bob has no file rows')
    } finally {
      await t.close()
    }
  })
})

describe('hold guard', () => {
  it('fails a removal while the holds were never read, and keeps a stale list when a re-read fails', async () => {
    const state = createRetentionState(createMemoryArchive())
    const unread = createHoldGuard({
      state: { ...state, activeHolds: async () => Promise.reject(new Error('archive away')) },
      archive: createMemoryArchive(),
      owner: async () => null,
      refreshMs: 1000,
      now: Date.now,
    })
    await assert.rejects(unread.held(ALICE), /archive away/)

    const t = await setup({ holdRefreshMs: 0 })
    try {
      const alice = await t.open(ALICE)
      await t.append(alice, 'INBOX', 1)
      await t.api('POST', '/holds', { scope: { type: 'principal', principal: 'alice@one.test' }, reason: 'r' })
      const holds = t.retention.state.activeHolds
      t.retention.state.activeHolds = async () => {
        throw new Error('archive away')
      }
      const inbox = await t.box(alice, 'INBOX')
      await alice.store(inbox, { ranges: [[1, 1]] }, { op: 'add', flags: ['\\Deleted'] }, null, {
        protocol: 'imap',
        session: null,
      })
      await alice.expunge(inbox, null, { protocol: 'imap', session: null })
      assert.equal((await listAll(t.archive, 'held/alice/')).length, 2, 'the stale list still holds alice')
      t.retention.state.activeHolds = holds
    } finally {
      await t.close()
    }
  })
})

describe('retention service', () => {
  it('schedules runs in the process that is told to, and counts a run that failed outright', async () => {
    const t = await setup({ schedule: true, timing: { tickMs: 60_000, leaseMs: 60_000, settleMs: 0 } })
    try {
      await waitFor(async () => (await t.retention.state.runs(1))[0]?.trigger === 'schedule', 'the scheduled run')
      const policies = t.retention.state.policies
      t.retention.state.policies = async () => Promise.reject(new Error('archive away'))
      await assert.rejects(
        t.retention.run({ trigger: 'admin', dryRun: false, actor: 'x' }) as Promise<RunReport>,
        /archive away/,
      )
      assert.equal(t.counts.get('retention_runs_total{"mode":"run","result":"error"}'), 1)
      t.retention.state.policies = policies
    } finally {
      await t.close()
    }
  })
})
