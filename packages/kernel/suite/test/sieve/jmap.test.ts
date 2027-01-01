import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { memoryStore } from '../deliver/support/harness.ts'
import {
  JMAP_SIEVE_CAPABILITY,
  metadataScriptStore,
  refuseSnoozedFileinto,
  type ScriptRefusal,
  type SieveMethodContext,
  sieveCapabilities,
  sieveMethods,
} from '#sieve'

class MethodError extends Error {
  readonly type: string
  constructor(type: string, description?: string) {
    super(description ?? type)
    this.type = type
  }
}

function setup(store = memoryStore(), refuse?: ScriptRefusal) {
  const scripts = metadataScriptStore(store, { maxScripts: 3, maxScriptBytes: 200 })
  const blobs = new Map<string, Uint8Array>()
  const counts = { uploads: 0 }
  const methods = new Map(
    sieveMethods({
      scripts,
      ...(refuse && { refuse }),
      upload: async (_ctx, bytes) => {
        counts.uploads++
        const id = `B${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}`
        blobs.set(id, bytes)
        return id
      },
      download: async (_ctx, id) => blobs.get(id) ?? null,
      methodError: (type, description) => new MethodError(type, description),
    }),
  )
  const ctx: SieveMethodContext = {
    principal: { accountId: 'alice' as AccountId },
    signal: new AbortController().signal,
    createdIds: new Map(),
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const m = methods.get(name)
    assert.ok(m, name)
    assert.equal(m.capability, JMAP_SIEVE_CAPABILITY)
    return m.handler({ accountId: 'alice', ...args }, ctx)
  }
  const blob = (text: string | Uint8Array) => {
    const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text
    const id = `U${blobs.size}`
    blobs.set(id, bytes)
    return id
  }
  return { call, blob, blobs, counts, ctx, scripts }
}

const rejects = async (p: Promise<unknown>, type: string) => {
  await assert.rejects(p, (e: unknown) => e instanceof MethodError && e.type === type)
}

describe('JMAP SieveScript methods (RFC 9661)', () => {
  it('advertises the capability', () => {
    const c = sieveCapabilities({ scripts: metadataScriptStore(memoryStore()) })
    assert.equal(c.account.maxSizeScriptName, 512)
    assert.ok(c.account.sieveExtensions.includes('vacation'))
    assert.deepEqual(c.account.notificationMethods, ['mailto'])
    assert.equal(
      sieveCapabilities({ scripts: metadataScriptStore(memoryStore()), extensions: ['fileinto'] }).account
        .notificationMethods,
      null,
    )
  })

  it('creates, activates, reads back, queries and destroys', async () => {
    const s = setup()
    const blobId = s.blob('require "fileinto"; fileinto "x";')
    const r = await s.call('SieveScript/set', {
      create: { a: { name: 'one', blobId }, b: { blobId: s.blob('keep;') } },
      onSuccessActivateScript: '#a',
    })
    const created = r.created as Record<string, { id: string; isActive: boolean; name: string }>
    assert.equal(created.a?.isActive, true)
    assert.equal(created.b?.name, 'script-1')
    assert.notEqual(r.oldState, r.newState)

    const got = await s.call('SieveScript/get', { ids: null })
    const list = got.list as { id: string; name: string; blobId: string; isActive: boolean }[]
    assert.deepEqual(
      list.map((x) => [x.name, x.isActive]),
      [
        ['one', true],
        ['script-1', false],
      ],
    )
    assert.equal(new TextDecoder().decode(s.blobs.get(list[0]?.blobId as string)), 'require "fileinto"; fileinto "x";')
    const uploads = s.counts.uploads
    const some = await s.call('SieveScript/get', { ids: [created.a?.id, 'nope'], properties: ['name'] })
    assert.deepEqual(some.list, [{ id: created.a?.id, name: 'one' }])
    assert.equal(s.counts.uploads, uploads, 'no blob is uploaded for a get without blobId')
    assert.deepEqual(some.notFound, ['nope'])

    const q = await s.call('SieveScript/query', {
      filter: { isActive: false },
      sort: [{ property: 'name', isAscending: false }],
      calculateTotal: true,
    })
    assert.deepEqual(q.ids, [created.b?.id])
    assert.equal(q.total, 1)
    const all = await s.call('SieveScript/query', {
      sort: [{ property: 'isActive' }, { property: 'name' }],
      limit: 1,
      position: 1,
    })
    assert.deepEqual(all.ids, [created.a?.id])
    const activeFirst = await s.call('SieveScript/query', { sort: [{ property: 'isActive', isAscending: false }] })
    assert.deepEqual(activeFirst.ids, [created.a?.id, created.b?.id])
    const named = await s.call('SieveScript/query', { filter: { name: 'scr' } })
    assert.deepEqual(named.ids, [created.b?.id])

    const d = await s.call('SieveScript/set', { destroy: [created.a?.id, created.b?.id, 'missing'] })
    assert.deepEqual(d.destroyed, [created.b?.id])
    assert.equal((d.notDestroyed as Record<string, { type: string }>)[created.a?.id as string]?.type, 'sieveIsActive')
    assert.equal((d.notDestroyed as Record<string, { type: string }>).missing?.type, 'notFound')

    const off = await s.call('SieveScript/set', { onSuccessDeactivateScript: true })
    assert.deepEqual(off.updated, { [created.a?.id as string]: { isActive: false } })
  })

  it('refuses invalid scripts, clashes and over-quota creations', async () => {
    const s = setup()
    const r = await s.call('SieveScript/set', {
      create: {
        bad: { name: 'bad', blobId: s.blob('if true {') },
        notutf8: { blobId: s.blob(new Uint8Array([0xff, 0xfe])) },
        empty: { blobId: s.blob('') },
        noblob: { blobId: 'missing' },
        big: { blobId: s.blob(`# ${'x'.repeat(300)}`) },
        prop: { blobId: s.blob('keep;'), isActive: true },
        notobject: 3,
        badname: { name: 'a/b', blobId: s.blob('keep;') },
        numname: { name: 7, blobId: s.blob('keep;') },
        ok: { name: 'ok', blobId: s.blob('keep;') },
        clash: { name: 'ok', blobId: s.blob('keep;') },
      },
    })
    const not = r.notCreated as Record<
      string,
      { type: string; description?: string; existingId?: string; properties?: string[] }
    >
    assert.equal(not.bad?.type, 'invalidSieve')
    assert.match(not.bad?.description as string, /line 1/)
    assert.equal(not.notutf8?.type, 'invalidSieve')
    assert.equal(not.empty?.type, 'invalidSieve')
    assert.equal(not.noblob?.type, 'blobNotFound')
    assert.equal(not.big?.type, 'tooLarge')
    assert.deepEqual(not.prop?.properties, ['isActive'])
    assert.equal(not.notobject?.type, 'invalidProperties')
    assert.equal(not.badname?.type, 'invalidProperties')
    assert.deepEqual(not.numname?.properties, ['name'])
    const ok = (r.created as Record<string, { id: string }>).ok
    assert.equal(not.clash?.existingId, ok?.id)
    // a failed set activates nothing
    assert.equal(r.updated, null)

    await s.call('SieveScript/set', { create: { x: { blobId: s.blob('keep;') }, y: { blobId: s.blob('keep;') } } })
    const over = await s.call('SieveScript/set', { create: { z: { blobId: s.blob('keep;') } } })
    assert.equal((over.notCreated as Record<string, { type: string }>).z?.type, 'overQuota')
  })

  it('updates name and content', async () => {
    const s = setup()
    const r = await s.call('SieveScript/set', {
      create: { a: { name: 'a', blobId: s.blob('keep;') }, b: { name: 'b', blobId: s.blob('keep;') } },
    })
    const { a, b } = r.created as Record<string, { id: string }>
    const u = await s.call('SieveScript/set', {
      update: {
        [a?.id as string]: { name: 'renamed', blobId: s.blob('discard;') },
        [b?.id as string]: { name: 'renamed' },
        missing: { name: 'x' },
        bad: 3,
        [`${b?.id}`.replace(/./, 'Z')]: {},
      },
    })
    assert.deepEqual(Object.keys(u.updated as object), [a?.id])
    const not = u.notUpdated as Record<string, { type: string; existingId?: string }>
    assert.equal(not[b?.id as string]?.type, 'alreadyExists')
    assert.equal(not[b?.id as string]?.existingId, a?.id)
    assert.equal(not.missing?.type, 'notFound')
    assert.equal(not.bad?.type, 'invalidPatch')
    assert.equal((await s.scripts.getById('alice' as AccountId, a?.id as string))?.source, 'discard;')
    const more = await s.call('SieveScript/set', {
      update: {
        [a?.id as string]: { blobId: s.blob('if {') },
        [b?.id as string]: { isActive: true },
      },
    })
    const n2 = more.notUpdated as Record<string, { type: string; properties?: string[] }>
    assert.equal(n2[a?.id as string]?.type, 'invalidSieve')
    assert.deepEqual(n2[b?.id as string]?.properties, ['isActive'])
    const badName = await s.call('SieveScript/set', { update: { [a?.id as string]: { name: 5 } } })
    assert.equal((badName.notUpdated as Record<string, { type: string }>)[a?.id as string]?.type, 'invalidProperties')
  })

  it('validates', async () => {
    const s = setup()
    assert.deepEqual(await s.call('SieveScript/validate', { blobId: s.blob('keep;') }), {
      accountId: 'alice',
      error: null,
    })
    const bad = await s.call('SieveScript/validate', { blobId: s.blob('require "x-nope";') })
    assert.equal((bad.error as { type: string }).type, 'invalidSieve')
    await rejects(s.call('SieveScript/validate', { blobId: 'missing' }), 'invalidArguments')
    await rejects(s.call('SieveScript/validate', {}), 'invalidArguments')
  })

  it('checks arguments', async () => {
    const s = setup()
    await rejects(s.call('SieveScript/get', { accountId: 'bob' }), 'accountNotFound')
    await rejects(s.call('SieveScript/get', { accountId: 1 }), 'invalidArguments')
    await rejects(s.call('SieveScript/get', { ids: 'x' }), 'invalidArguments')
    await rejects(s.call('SieveScript/get', { properties: ['nope'] }), 'invalidArguments')
    await rejects(s.call('SieveScript/set', { ifInState: 'old' }), 'stateMismatch')
    await rejects(s.call('SieveScript/set', { create: [] }), 'invalidArguments')
    await rejects(s.call('SieveScript/query', { filter: 3 }), 'invalidArguments')
    await rejects(s.call('SieveScript/query', { filter: { text: 'x' } }), 'unsupportedFilter')
    await rejects(s.call('SieveScript/query', { sort: [{ property: 'size' }] }), 'unsupportedSort')
    const state = (await s.call('SieveScript/get', {})).state
    const r = await s.call('SieveScript/set', { ifInState: state, destroy: [3] })
    assert.equal(r.destroyed, null)
  })

  it('refuses a script that files into the snoozed mailbox, in set and in validate', async () => {
    const store = memoryStore()
    await store.ensureAccount('alice' as AccountId)
    const mail = await store.open('alice' as AccountId)
    await mail.createMailbox('Later', { specialUse: ['\\Snoozed'] }, { protocol: 'admin', session: null })
    await mail.close()
    const s = setup(store, refuseSnoozedFileinto(store))
    const reason =
      'fileinto "Later" files mail into the Snoozed mailbox, which only snoozing fills; file into another folder'
    const bad = s.blob('require "fileinto"; fileinto "Later";')
    assert.deepEqual((await s.call('SieveScript/validate', { blobId: bad })).error, {
      type: 'invalidSieve',
      description: reason,
    })
    const made = await s.call('SieveScript/set', { create: { a: { name: 'a', blobId: bad } } })
    assert.deepEqual((made.notCreated as Record<string, unknown>).a, { type: 'invalidSieve', description: reason })
    const good = s.blob('require "fileinto"; fileinto "Work";')
    assert.equal((await s.call('SieveScript/validate', { blobId: good })).error, null)
    const ok = await s.call('SieveScript/set', { create: { a: { name: 'a', blobId: good } } })
    const id = (ok.created as Record<string, { id: string }>).a?.id as string
    const changed = await s.call('SieveScript/set', { update: { [id]: { blobId: bad } } })
    assert.deepEqual((changed.notUpdated as Record<string, unknown>)[id], { type: 'invalidSieve', description: reason })
  })
})
