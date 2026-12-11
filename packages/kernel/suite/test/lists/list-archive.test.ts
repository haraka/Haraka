import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AddressResolution, Principal } from '#auth'
import { openSqliteDb } from '#auth'
import type { AccountId, PrincipalId } from 'haraka/core'
import { type SharingConfig, StoreError } from '#store'
import { CAST } from '../../../../../conformance/sharing/principals.ts'
import { memorySharingHarness, openWorld } from '../../../../../conformance/sharing/world.ts'
import { type ListArchive, listArchive } from '../../src/lists/list-archive.ts'
import { listSettings, listSettingsDefaults } from '../../src/lists/settings.ts'
import { ListStore, migrateLists } from '../../src/lists/store.ts'
import { logger, mail } from './support.ts'

const noMailbox = (err: unknown) => err instanceof StoreError && err.code === 'STORE_NO_MAILBOX'
const LIST = { ...CAST.list, account: 'all' as AccountId } as unknown as Principal

/**
 * The sharing kit's world with the list `all@t1.example` (account `all`), a list store that tells the archive of each
 * subscriber change, and the archive over both.
 */
async function world(config: Partial<SharingConfig> = {}, admin?: Principal) {
  const w = await openWorld(memorySharingHarness, config)
  w.principals.set(LIST)
  const db = openSqliteDb(':memory:')
  await migrateLists(db)
  let archive: ListArchive | undefined
  const store = new ListStore(db, undefined, (list, address, signal) =>
    (archive as ListArchive).subscriber(list, address, signal),
  )
  const { log, lines } = logger()
  archive = listArchive({
    mail: w.store,
    sharing: w.sharing,
    store,
    log,
    now: () => 1_000,
    directory: {
      principal: (id: PrincipalId) => w.principals.principal(id) as Promise<Principal | null>,
      async resolveAddress(address: string): Promise<AddressResolution> {
        const p = (await w.principals.lookup(address)) as Principal | null
        return p ? { type: 'principal', principal: p, detail: null } : { type: 'unknown' }
      },
      ...(admin && { admin: { upsertPrincipal: async () => admin } as never }),
    },
  })
  const settings = async (input: Record<string, unknown>) => {
    const s = listSettings(input, (await store.settings(LIST.id)) ?? listSettingsDefaults(LIST.id))
    await (archive as ListArchive).setup(LIST, s)
    await store.putSettings(s)
  }
  /** The archive as `who` sees it: its rights on the INBOX, or null when it sees nothing. */
  const sees = async (who: keyof typeof CAST) => {
    try {
      const view = await w.sharing.openMail(await w.actor(who), 'all' as AccountId)
      const [inbox] = await view.mailboxes()
      await view.close()
      return inbox?.myRights ?? null
    } catch (err) {
      if (noMailbox(err)) return null
      throw err
    }
  }
  return {
    w,
    store,
    archive,
    settings,
    sees,
    lines,
    async close() {
      await db.close()
      await w.close()
    },
  }
}

describe("a list's archive in its own account", () => {
  it('is created on setup, shared read-only with the members unless off, and keeps and counts posts', async () => {
    const t = await world()
    try {
      t.w.principals.set({ ...CAST.carol, memberOf: [LIST.id] })
      await t.settings({ archive: true, archiveAccess: 'members' })
      assert.equal(await t.archive.posts(LIST), 0)
      await t.archive.append(LIST, Buffer.from(mail({ From: 'alice@t1.example', Subject: 'Plans' })))
      assert.equal(await t.archive.posts(LIST), 1)
      assert.equal(await t.sees('carol'), 'lrs')
      assert.equal(await t.sees('bob'), null)
      await t.settings({ archiveAccess: 'off' })
      assert.equal(await t.sees('carol'), null)
      await t.settings({ archiveAccess: 'public' })
      assert.equal(await t.sees('carol'), 'lrs')
    } finally {
      await t.close()
    }
  })

  it('shares it with a local subscriber while subscribed; a remote one reads it on the web', async () => {
    const t = await world()
    try {
      const gina = 'gina@t1.example'
      await t.store.setStatus(LIST.id, gina, 'active')
      await t.settings({ archive: true, archiveAccess: 'members' })
      assert.equal(await t.sees('gina'), 'lrs', 'a subscriber before the archive was shared')
      await t.store.setStatus(LIST.id, 'frank@t1.example', 'active')
      assert.equal(await t.sees('frank'), 'lrs')
      await t.store.setStatus(LIST.id, 'far@remote.test', 'active')
      await t.store.setStatus(LIST.id, gina, 'unsubscribed')
      assert.equal(await t.sees('gina'), null)
      await t.store.setStatus(LIST.id, gina, 'active')
      assert.equal(await t.store.removeSubscriber(LIST.id, gina), true)
      assert.equal(await t.sees('gina'), null)
      await t.store.setStatus(LIST.id, gina, 'active')
      for (let n = 0; n < 2; n++) await t.store.bounce(LIST.id, gina, { limit: 2, windowMs: 60_000 })
      assert.equal(await t.sees('gina'), null, 'disabled by bounces')

      await t.settings({ archiveAccess: 'off' })
      assert.equal(await t.sees('frank'), null)
      await t.store.setStatus(LIST.id, 'carol@t1.example', 'active')
      assert.equal(await t.sees('carol'), null, 'not shared while off')
      await t.settings({ archiveAccess: 'public' })
      assert.deepEqual([await t.sees('frank'), await t.sees('carol'), await t.sees('gina')], ['lrs', 'lrs', null])
      await t.settings({ archive: false })
      assert.equal(await t.sees('frank'), null)
    } finally {
      await t.close()
    }
  })

  it('stays within max_grants: a subscriber past it is logged and not shared, the others keep theirs', async () => {
    const t = await world({ maxGrants: 2 })
    try {
      await t.settings({ archive: true, archiveAccess: 'members' })
      await t.store.setStatus(LIST.id, 'frank@t1.example', 'active')
      await t.store.setStatus(LIST.id, 'gina@t1.example', 'active')
      assert.deepEqual([await t.sees('frank'), await t.sees('gina')], ['lrs', null])
      assert.ok(t.lines.some((l) => l.includes('gina@t1.example: archive not shared: at most 2 entries')))
    } finally {
      await t.close()
    }
  })

  it('gives a list saved without an account one through the directory; without that it refuses', async () => {
    const given = { ...LIST, account: 'given' as AccountId }
    const t = await world({}, given)
    try {
      const unset = { ...LIST, account: null }
      const on = listSettings({ archive: true }, listSettingsDefaults(LIST.id))
      t.w.principals.set(given)
      await t.archive.setup(unset, on)
      assert.equal(await t.archive.posts(given), 0)
    } finally {
      await t.close()
    }
    const none = await world()
    try {
      const unset = { ...LIST, account: null }
      none.w.principals.set(unset)
      const on = listSettings({ archive: true }, listSettingsDefaults(LIST.id))
      await assert.rejects(none.archive.setup(unset, on), { code: 'LIST_INVALID' })
      assert.equal(await none.archive.posts(unset), 0)
      await assert.rejects(none.archive.append(unset, Buffer.from('x')), /list all has no store account/)
      await none.store.setStatus(LIST.id, 'frank@t1.example', 'active')
    } finally {
      await none.close()
    }
  })
})
