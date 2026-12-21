import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, BlobId, PrincipalId } from 'haraka/core'
import {
  type ApplyOptions,
  type FileNode,
  type FileNodeId,
  type FilesBeacon,
  type FilesError,
  type FilesOrigin,
  type FileOp,
  type FileStore,
  fileEtag,
  LOCK_MAX_SECONDS,
  LOCK_MIN_SECONDS,
  MAX_LOCKS_PER_ACCOUNT,
  MAX_DEPTH,
  MAX_NAME_BYTES,
  type OpResult,
  type PutOptions,
} from 'haraka-suite/files'
import {
  type BlobStore,
  createFilesService,
  createInProcessNotifier,
  filesBeaconAccount,
  resyncBeacon,
  createMemoryBlobStore,
  type FilesAccess,
  type FilesDriver,
  type FilesServiceOptions,
  type Notifier,
  type StoreFilesService,
} from 'haraka-suite/store'

/** What a driver under test hands the files kit: one fresh, empty store per call. */
export interface FilesHarness {
  readonly name: string
  /** False for the in-memory driver: the restart section is skipped. */
  readonly durable: boolean
  /** `now` is the clock every row time, lock expiry and trash age reads. */
  open(opts: { readonly now: () => number; readonly pageSize?: number }): Promise<FilesInstance>
}

export interface FilesInstance {
  readonly driver: FilesDriver
  /** Creates the account where the driver needs one first (store-sqlite: the mail account file). */
  readonly ensureAccount?: (account: AccountId) => Promise<void>
  /** Close everything and open the same data again. */
  restart(): Promise<FilesDriver>
  destroy(): Promise<void>
}

/** Each account's bytes in its own store, so a blob of one is missing in another until it is copied over. */
function shardedBlobs(): BlobStore {
  const shards = new Map<AccountId, BlobStore>()
  const base = createMemoryBlobStore()
  return {
    ...base,
    forAccount(account) {
      let shard = shards.get(account)
      if (!shard) {
        shard = createMemoryBlobStore()
        shards.set(account, shard)
      }
      return shard
    },
  }
}

export const ALICE = 'alice' as AccountId
export const BOB = 'bob' as AccountId
const P_ALICE = 'p-alice' as PrincipalId
const P_BOB = 'p-bob' as PrincipalId
export const ORIGIN: FilesOrigin = { protocol: 'jmap', principal: P_ALICE, session: null }
const DAV: FilesOrigin = { protocol: 'webdav', principal: P_ALICE, session: null }
const DAV_BOB: FilesOrigin = { protocol: 'webdav', principal: P_BOB, session: null }
const SYSTEM: FilesOrigin = { protocol: 'system', principal: null, session: null }

const A: ApplyOptions = { onExists: 'fail', origin: ORIGIN, atomic: false }
const ATOMIC: ApplyOptions = { ...A, atomic: true }
const TEXT = new TextEncoder()
const code = (c: string) => (err: unknown) => (err as FilesError)?.code === c
const id = (s: string) => s as FileNodeId

export interface FilesWorld {
  readonly inst: FilesInstance
  readonly svc: StoreFilesService
  readonly store: FileStore
  /** One memory blob store per account, as a sharded pack store is. */
  readonly blobs: BlobStore
  readonly notifier: Notifier
  readonly root: FileNode
  readonly trash: FileNode
  now: number
  /** An uploaded blob, for `create` and `set-content` ops. */
  blob(text: string): Promise<{ readonly id: BlobId; readonly size: number }>
  mkdir(parent: FileNode | FileNodeId, name: string): Promise<FileNode>
  file(parent: FileNode | FileNodeId, name: string, text?: string): Promise<FileNode>
  /** The names under a directory, in list order. */
  names(parent: FileNode | FileNodeId): Promise<string[]>
  text(node: FileNode | FileNodeId): Promise<string>
  close(): Promise<void>
}

/** A second store over the same driver whose notifier refuses every publish. */
async function openFailing(w: FilesWorld, failures: unknown[]): Promise<FileStore> {
  const broken: Notifier = {
    ...createInProcessNotifier(),
    publish: async () => {
      throw new Error('notifier down')
    },
  }
  const svc = createFilesService({
    driver: w.inst.driver,
    blobs: w.blobs,
    notifier: broken,
    onPublishError: (_account, err) => failures.push(err),
  })
  return svc.open(BOB)
}

const idOf = (n: FileNode | FileNodeId) => (typeof n === 'string' ? n : n.id)

export async function openWorld(
  h: FilesHarness,
  extra: Partial<FilesServiceOptions> = {},
  pageSize?: number,
): Promise<FilesWorld> {
  const world = { now: Date.UTC(2026, 11, 1) } as { now: number }
  const inst = await h.open({ now: () => world.now, ...(pageSize ? { pageSize } : {}) })
  const blobs = shardedBlobs()
  const notifier = createInProcessNotifier()
  const svc = createFilesService({
    driver: inst.driver,
    blobs,
    notifier,
    now: () => world.now,
    ...(inst.ensureAccount ? { ensureAccount: inst.ensureAccount } : {}),
    ...extra,
  })
  const store = await svc.open(ALICE)
  const w: FilesWorld = Object.assign(world, {
    inst,
    svc,
    store,
    blobs,
    notifier,
    root: await store.root(),
    trash: await store.trashRoot(),
    async blob(text: string) {
      const writer = store.blobWriter()
      await writer.write(TEXT.encode(text))
      const r = await writer.commit()
      return { id: r.id, size: r.size }
    },
    async mkdir(parent: FileNode | FileNodeId, name: string) {
      return store.mkdir(idOf(parent), name, ATOMIC)
    },
    async file(parent: FileNode | FileNodeId, name: string, text = name) {
      const r = (await store.apply([{ op: 'create', parent: idOf(parent), name, blob: await w.blob(text) }], ATOMIC))
        .results[0]
      return (r as { node: FileNode }).node
    },
    async names(parent: FileNode | FileNodeId) {
      return (await store.list(idOf(parent), { limit: 1000 })).items.map((n) => n.name)
    },
    async text(node: FileNode | FileNodeId) {
      const o = await store.read(idOf(node))
      return new Response(o.stream).text()
    },
    async close() {
      await svc.close()
      await inst.destroy()
    },
  })
  return w
}

async function scenario(
  h: FilesHarness,
  fn: (w: FilesWorld) => Promise<void>,
  extra: Partial<FilesServiceOptions> = {},
  pageSize?: number,
) {
  const w = await openWorld(h, extra, pageSize)
  try {
    await fn(w)
  } finally {
    await w.close()
  }
}

const failed = (r: OpResult | undefined) => {
  assert.ok(r && !r.ok, 'the op should have failed')
  return r.error
}
interface Ok {
  node: FileNode
  destroyed: FileNodeId[]
  restoredToTopLevel?: boolean
}

/** The result of an op that must have succeeded; tests read `node` as present where the op returns one. */
const succeeded = (r: OpResult | undefined): Ok => {
  assert.ok(r?.ok, r && !r.ok ? `${r.error.code} ${r.error.message}` : 'missing result')
  return r as unknown as Ok
}

/** The files store contract, scenario by scenario, through `FilesService` and `FileStore`. */
export function filesTests(h: FilesHarness): void {
  const it_ = (name: string, fn: (w: FilesWorld) => Promise<void>, extra: Partial<FilesServiceOptions> = {}) =>
    it(name, () => scenario(h, fn, extra))

  describe(`${h.name} files: accounts, names and reads`, () => {
    it_('the first open seeds the root and Trash once', async (w) => {
      assert.equal(w.root.id, 'root')
      assert.equal(w.root.parent, null)
      assert.equal(w.root.role, 'root')
      assert.equal(w.trash.role, 'trash')
      assert.equal(w.trash.name, 'Trash')
      assert.equal(w.trash.parent, 'root')
      assert.equal(w.trash.type, 'directory')
      assert.equal(await w.store.token(), 1n)
      assert.deepEqual(await w.store.usage(), { bytes: 0, nodes: 0 })
      const again = await w.svc.open(ALICE)
      assert.equal(await again.token(), 1n)
      assert.equal((await again.trashRoot()).id, w.trash.id)
      assert.deepEqual(await w.names(w.root), ['Trash'])
      assert.deepEqual(await w.store.verify(), [])
    })

    it_('keeps accounts apart and lists those with rows', async (w) => {
      const bob = await w.svc.open(BOB)
      await bob.mkdir((await bob.root()).id, 'Mine', ATOMIC)
      assert.deepEqual(await w.names(w.root), ['Trash'])
      assert.notEqual((await bob.trashRoot()).id, w.trash.id)
      const seen: AccountId[] = []
      for await (const page of w.svc.accounts()) seen.push(...page)
      assert.deepEqual(seen.sort(), [ALICE, BOB])
    })

    it_('gives node ids that are unique across accounts', async (w) => {
      const bob = await w.svc.open(BOB)
      const a = await w.mkdir(w.root, 'Same')
      const b = await bob.mkdir((await bob.root()).id, 'Same', ATOMIC)
      assert.notEqual(a.id, b.id)
      assert.deepEqual(await bob.get([a.id]), [])
    })

    it_('creates a directory with times, creator token and sync tokens', async (w) => {
      const before = await w.store.token()
      const d = await w.mkdir(w.root, 'Docs')
      assert.equal(d.type, 'directory')
      assert.equal(d.parent, 'root')
      assert.equal(d.createdToken, before + 1n)
      assert.equal(d.modseq, before + 1n)
      assert.equal(d.created, w.now)
      assert.equal(d.blob, null)
      assert.equal(d.size, 0)
      assert.equal(d.trashed, null)
      assert.equal((await w.store.root()).syncToken, before + 1n)
      assert.equal(fileEtag(d), `D${d.modseq}`)
    })

    it_('creates files with a media type default, flags and client times, and counts them', async (w) => {
      const blob = await w.blob('hello')
      const r = (
        await w.store.apply(
          [
            { op: 'create', parent: id('root'), name: 'a.txt', blob },
            {
              op: 'create',
              parent: id('root'),
              name: 'b.sh',
              blob,
              mediaType: 'text/x-sh',
              executable: true,
              times: { created: 1, modified: 2, accessed: 3 },
            },
          ],
          A,
        )
      ).results
      const a = (succeeded(r[0]) as { node: FileNode }).node
      const b = (succeeded(r[1]) as { node: FileNode }).node
      assert.equal(a.mediaType, 'application/octet-stream')
      assert.equal(a.size, 5)
      assert.equal(a.blob, blob.id)
      assert.equal(a.executable, false)
      assert.equal(fileEtag(a), blob.id)
      assert.equal(b.mediaType, 'text/x-sh')
      assert.equal(b.executable, true)
      assert.deepEqual([b.created, b.modified, b.accessed], [1, 2, 3])
      assert.deepEqual(await w.store.usage(), { bytes: 10, nodes: 2 })
      assert.equal(a.createdToken, b.createdToken)
    })

    it_('stores a zero-byte file and reads it back', async (w) => {
      const f = await w.file(w.root, 'empty', '')
      assert.equal(f.size, 0)
      assert.equal(await w.text(f), '')
    })

    it_('looks names up case-insensitively and refuses a second spelling', async (w) => {
      const f = await w.file(w.root, 'Report.TXT')
      assert.equal((await w.store.child(w.root.id, 'report.txt'))?.id, f.id)
      assert.equal((await w.store.child(w.root.id, 'REPORT.txt'))?.name, 'Report.TXT')
      assert.equal(await w.store.child(w.root.id, 'other'), null)
      const r = (
        await w.store.apply([{ op: 'create', parent: w.root.id, name: 'report.txt', blob: await w.blob('x') }], A)
      ).results[0]
      const err = failed(r)
      assert.equal(err.code, 'FILES_EXISTS')
      assert.equal(err.existingId, f.id)
      await assert.rejects(w.mkdir(w.root, 'REPORT.TXT'), code('FILES_EXISTS'))
    })

    it_('folds ß and final sigma like case folding, and keeps NFC', async (w) => {
      await w.file(w.root, 'Straße')
      assert.ok(await w.store.child(w.root.id, 'STRASSE'))
      await assert.rejects(w.file(w.root, 'strasse'), code('FILES_EXISTS'))
      const e = await w.file(w.root, '\u00e9') // é, NFC
      assert.equal((await w.store.child(w.root.id, 'e\u0301'))?.id, e.id)
    })

    it_('refuses invalid names with the reason', async (w) => {
      const bad: [string, string][] = [
        ['', 'empty-or-dot'],
        ['..', 'empty-or-dot'],
        ['a/b', 'forbidden-character'],
        ['a:b', 'forbidden-character'],
        ['a\u0000b', 'control-character'],
        ['trail.', 'trailing-dot-or-space'],
        ['trail ', 'trailing-dot-or-space'],
        ['e\u0301', 'not-nfc'],
        ['x'.repeat(MAX_NAME_BYTES + 1), 'too-long'],
        ['trash', 'reserved'],
        ['Shared With Me', 'reserved'],
      ]
      for (const [name, reason] of bad) {
        const err = failed((await w.store.apply([{ op: 'mkdir', parent: w.root.id, name }], A)).results[0])
        assert.equal(err.code, 'FILES_NAME_INVALID', name)
        assert.equal(err.reason, reason, name)
      }
      const dir = await w.mkdir(w.root, 'Sub')
      await w.mkdir(dir, 'trash')
    })

    it_('refuses a directory deeper than the limit and a path that is too long', async (w) => {
      let parent: FileNode = w.root
      for (let i = 1; i <= MAX_DEPTH; i++) parent = await w.mkdir(parent, `d${i}`)
      const err = failed((await w.store.apply([{ op: 'mkdir', parent: parent.id, name: 'x' }], A)).results[0])
      assert.equal(err.code, 'FILES_TOO_DEEP')
      assert.equal(err.reason, 'too-deep')
      const wide = await w.mkdir(w.root, 'w')
      let p: FileNode = wide
      const long = 'n'.repeat(250)
      const made: FileNode[] = []
      for (let i = 0; i < 4; i++) {
        p = await w.mkdir(p, `${long}${i}`)
        made.push(p)
      }
      const tooLong = failed((await w.store.apply([{ op: 'mkdir', parent: p.id, name: long }], A)).results[0])
      assert.equal(tooLong.code, 'FILES_TOO_DEEP')
      assert.equal(tooLong.reason, 'path-too-long')
    })

    it_('refuses a parent that is missing or a file', async (w) => {
      const f = await w.file(w.root, 'f')
      assert.equal(
        failed((await w.store.apply([{ op: 'mkdir', parent: id('nope'), name: 'x' }], A)).results[0]).code,
        'FILES_NO_NODE',
      )
      assert.equal(
        failed((await w.store.apply([{ op: 'mkdir', parent: f.id, name: 'x' }], A)).results[0]).code,
        'FILES_NOT_DIRECTORY',
      )
    })

    it_('resolves paths to the deepest node and the segments left', async (w) => {
      const a = await w.mkdir(w.root, 'A')
      const b = await w.mkdir(a, 'B')
      const f = await w.file(b, 'f.txt')
      assert.deepEqual((await w.store.resolve(w.root.id, ['a', 'B', 'F.TXT'])).node.id, f.id)
      assert.deepEqual((await w.store.resolve(w.root.id, ['a', 'B', 'F.TXT'])).rest, [])
      const partial = await w.store.resolve(w.root.id, ['A', 'nope', 'deeper'])
      assert.equal(partial.node.id, a.id)
      assert.deepEqual(partial.rest, ['nope', 'deeper'])
      assert.equal((await w.store.resolve(b.id, [])).node.id, b.id)
      const underFile = await w.store.resolve(w.root.id, ['A', 'B', 'f.txt', 'x'])
      assert.equal(underFile.node.id, f.id)
      assert.deepEqual(underFile.rest, ['x'])
      await assert.rejects(w.store.resolve(id('nope'), []), code('FILES_NO_NODE'))
    })

    it_('gives the chain from the root and refuses an unknown node', async (w) => {
      const a = await w.mkdir(w.root, 'A')
      const f = await w.file(a, 'f')
      assert.deepEqual(
        (await w.store.ancestors(f.id)).map((n) => n.name),
        ['', 'A', 'f'],
      )
      await assert.rejects(w.store.ancestors(id('nope')), code('FILES_NO_NODE'))
      assert.deepEqual(
        (await w.store.get([f.id, id('nope'), a.id])).map((n) => n.name),
        ['f', 'A'],
      )
    })

    it_('lists a directory in name order and pages it with a cursor', async (w) => {
      for (const n of ['c', 'A', 'b', 'D', 'e']) await w.file(w.root, n)
      assert.deepEqual(await w.names(w.root), ['A', 'b', 'c', 'D', 'e', 'Trash'])
      const seen: string[] = []
      let after: string | undefined
      for (;;) {
        const page = await w.store.list(w.root.id, { limit: 4, ...(after ? { after } : {}) })
        seen.push(...page.items.map((n) => n.name))
        if (page.next === null) break
        after = page.next
      }
      assert.deepEqual(seen, ['A', 'b', 'c', 'D', 'e', 'Trash'])
      const f = await w.store.child(w.root.id, 'b')
      await assert.rejects(w.store.list((f as FileNode).id, { limit: 5 }), code('FILES_NOT_DIRECTORY'))
      await assert.rejects(w.store.list(id('nope'), { limit: 5 }), code('FILES_NO_NODE'))
    })

    it_('finds the files holding a blob', async (w) => {
      const a = await w.file(w.root, 'a', 'same')
      const b = await w.file(w.root, 'b', 'same')
      await w.file(w.root, 'c', 'other')
      assert.deepEqual((await w.store.nodesByBlob(a.blob as BlobId, 10)).map((n) => n.id).sort(), [a.id, b.id].sort())
      assert.equal((await w.store.nodesByBlob(a.blob as BlobId, 1)).length, 1)
    })
  })

  const body = (text: string) => new Blob([text]).stream()
  const putOpts = (o: Partial<PutOptions> = {}): PutOptions => ({ origin: ORIGIN, ...o })

  describe(`${h.name} files: content`, () => {
    it_('puts a new file and replaces it, keeping the stored name and answering created', async (w) => {
      const r = await w.store.put(
        { parent: w.root.id, name: 'Note.txt' },
        body('one'),
        putOpts({ mediaType: 'text/plain' }),
      )
      assert.equal(r.created, true)
      assert.equal(r.node.size, 3)
      assert.equal(r.node.mediaType, 'text/plain')
      assert.equal(await w.text(r.node), 'one')
      w.now += 5000
      const again = await w.store.put({ parent: w.root.id, name: 'NOTE.TXT' }, body('three'), putOpts())
      assert.equal(again.created, false)
      assert.equal(again.node.id, r.node.id)
      assert.equal(again.node.name, 'Note.txt')
      assert.equal(again.node.mediaType, 'text/plain')
      assert.equal(again.node.modified, w.now)
      assert.equal(again.node.created, r.node.created)
      assert.equal(await w.text(again.node), 'three')
      assert.deepEqual(await w.store.usage(), { bytes: 5, nodes: 1 })
      const byId = await w.store.put({ id: r.node.id }, body('xy'), putOpts({ modified: 42 }))
      assert.equal(byId.node.modified, 42)
      assert.deepEqual(await w.store.usage(), { bytes: 2, nodes: 1 })
    })

    it_('keeps the ETag for equal bytes and changes it for new ones', async (w) => {
      const a = await w.store.put({ parent: w.root.id, name: 'a' }, body('same'), putOpts())
      const b = await w.store.put({ id: a.node.id }, body('same'), putOpts())
      const c = await w.store.put({ id: a.node.id }, body('different'), putOpts())
      assert.equal(fileEtag(a.node), fileEtag(b.node))
      assert.notEqual(fileEtag(a.node), fileEtag(c.node))
    })

    it_('checks If-Match, If-None-Match and the existing kind before it reads any byte', async (w) => {
      const f = await w.file(w.root, 'f', 'abc')
      const dir = await w.mkdir(w.root, 'd')
      await assert.rejects(
        w.store.put({ parent: w.root.id, name: 'f' }, body('x'), putOpts({ if: { type: 'absent' } })),
        code('FILES_PRECONDITION'),
      )
      await assert.rejects(
        w.store.put({ parent: w.root.id, name: 'new' }, body('x'), putOpts({ if: { type: 'exists' } })),
        code('FILES_PRECONDITION'),
      )
      await assert.rejects(
        w.store.put({ id: f.id }, body('x'), putOpts({ if: { type: 'etag', etag: 'nope' } })),
        code('FILES_PRECONDITION'),
      )
      const ok = await w.store.put({ id: f.id }, body('xyz'), putOpts({ if: { type: 'etag', etag: fileEtag(f) } }))
      assert.equal(ok.node.size, 3)
      await assert.rejects(
        w.store.put({ parent: w.root.id, name: 'D' }, body('x'), putOpts()),
        code('FILES_IS_DIRECTORY'),
      )
      await assert.rejects(w.store.put({ id: dir.id }, body('x'), putOpts()), code('FILES_IS_DIRECTORY'))
      await assert.rejects(w.store.put({ parent: id('nope'), name: 'x' }, body('x'), putOpts()), code('FILES_NO_NODE'))
      await assert.rejects(w.store.put({ parent: f.id, name: 'x' }, body('x'), putOpts()), code('FILES_NOT_DIRECTORY'))
      let read = false
      const spy = (async function* () {
        read = true
        yield TEXT.encode('x')
      })()
      await assert.rejects(
        w.store.put({ parent: w.root.id, name: 'bad/name' }, spy, putOpts()),
        code('FILES_NAME_INVALID'),
      )
      assert.equal(read, false)
    })

    it_('checks the announced sha-256 and stores nothing on a mismatch', async (w) => {
      const sha = (await w.blob('hello')).id
      const ok = await w.store.put(
        { parent: w.root.id, name: 'a' },
        body('hello'),
        putOpts({ sha256: sha.toUpperCase() }),
      )
      assert.equal(ok.node.blob, sha)
      await assert.rejects(
        w.store.put({ parent: w.root.id, name: 'b' }, body('hellp'), putOpts({ sha256: sha })),
        code('FILES_DIGEST'),
      )
      assert.equal(await w.store.child(w.root.id, 'b'), null)
      assert.deepEqual(await w.store.usage(), { bytes: 5, nodes: 1 })
    })

    it_('streams ranges and refuses a directory', async (w) => {
      const f = await w.file(w.root, 'f', '0123456789')
      const read = async (range?: { start: number; end: number }) => {
        const o = await w.store.read(f.id, range)
        return [await new Response(o.stream).text(), o.range] as const
      }
      assert.deepEqual(await read(), ['0123456789', { start: 0, end: 10 }])
      assert.deepEqual(await read({ start: 2, end: 5 }), ['234', { start: 2, end: 5 }])
      assert.deepEqual(await read({ start: 8, end: 99 }), ['89', { start: 8, end: 10 }])
      assert.deepEqual(await read({ start: 20, end: 30 }), ['', { start: 10, end: 10 }])
      await assert.rejects(w.store.read(w.root.id), code('FILES_IS_DIRECTORY'))
      await assert.rejects(w.store.read(id('nope')), code('FILES_NO_NODE'))
    })

    it_(
      'refuses a file over the size limit while streaming and from the announced size',
      async (w) => {
        await assert.rejects(
          w.store.put({ parent: w.root.id, name: 'big' }, body('x'.repeat(30)), putOpts()),
          code('FILES_TOO_BIG'),
        )
        let pulled = 0
        const counting = (async function* () {
          for (let i = 0; i < 100; i++) {
            pulled++
            yield TEXT.encode('x')
          }
        })()
        await assert.rejects(
          w.store.put({ parent: w.root.id, name: 'big' }, counting, putOpts({ size: 99 })),
          code('FILES_TOO_BIG'),
        )
        assert.equal(pulled, 0)
        assert.equal(await w.store.child(w.root.id, 'big'), null)
        const blob = await w.blob('y'.repeat(30))
        const r = (await w.store.apply([{ op: 'create', parent: w.root.id, name: 'big2', blob }], A)).results[0]
        assert.equal(failed(r).code, 'FILES_TOO_BIG')
      },
      { maxFileSize: 20 },
    )

    it_(
      'refuses a write the quota pool cannot hold and counts a replacement by its difference',
      async (w) => {
        await w.store.put({ parent: w.root.id, name: 'a' }, body('1234567'), putOpts())
        assert.deepEqual(await w.store.quota(), {
          used: 107,
          limit: 110,
          available: 3,
          files: { bytes: 7, nodes: 1 },
          maxNodes: null,
        })
        await assert.rejects(
          w.store.put({ parent: w.root.id, name: 'b' }, body('1234'), putOpts()),
          code('FILES_OVER_QUOTA'),
        )
        await assert.rejects(
          w.store.put({ parent: w.root.id, name: 'b' }, body('1234'), putOpts({ size: 4 })),
          code('FILES_OVER_QUOTA'),
        )
        assert.equal(
          (await w.store.put({ parent: w.root.id, name: 'b' }, body('123'), putOpts({ size: 3 }))).created,
          true,
        )
        const swap = await w.store.put({ parent: w.root.id, name: 'a' }, body('abcdefg'), putOpts())
        assert.equal(swap.node.size, 7)
        assert.equal(
          failed(
            (await w.store.apply([{ op: 'create', parent: w.root.id, name: 'c', blob: await w.blob('z') }], A))
              .results[0],
          ).code,
          'FILES_OVER_QUOTA',
        )
      },
      { pool: async () => ({ used: 100, limit: 110 }) },
    )

    it_(
      'refuses a node past the node limit',
      async (w) => {
        await w.file(w.root, 'a')
        await w.mkdir(w.root, 'b')
        const err = failed((await w.store.apply([{ op: 'mkdir', parent: w.root.id, name: 'c' }], A)).results[0])
        assert.equal(err.code, 'FILES_TOO_MANY')
        assert.equal(err.reason, 'nodes')
        assert.equal((await w.store.quota()).maxNodes, 2)
      },
      { maxNodes: 2 },
    )

    it_(
      'takes a blob written through the blob writer, refuses a missing one and shares one across accounts',
      async (w) => {
        const missing = (
          await w.store.apply(
            [{ op: 'create', parent: w.root.id, name: 'm', blob: { id: 'e'.repeat(64) as BlobId, size: 1 } }],
            A,
          )
        ).results[0]
        assert.equal(failed(missing).code, 'FILES_BLOB_MISSING')
        const mine = await w.blob('from alice')
        const bob = await w.svc.open(BOB)
        const bobRoot = (await bob.root()).id
        const lacking = failed(
          (await bob.apply([{ op: 'create', parent: bobRoot, name: 'x', blob: mine }], A)).results[0],
        )
        assert.equal(lacking.code, 'FILES_BLOB_MISSING')
        const r = succeeded(
          (await bob.apply([{ op: 'create', parent: bobRoot, name: 'x', blob: { ...mine, from: ALICE } }], A))
            .results[0],
        )
        assert.equal(
          await new Response((await bob.read((r as { node: FileNode }).node.id)).stream).text(),
          'from alice',
        )
      },
    )
  })

  describe(`${h.name} files: batches`, () => {
    it_('judges names on the end state: a swap, and a destroy with a create of the same name', async (w) => {
      const a = await w.file(w.root, 'a', 'A')
      const b = await w.file(w.root, 'b', 'B')
      const r = (
        await w.store.apply(
          [
            { op: 'update', id: a.id, patch: { name: 'b' } },
            { op: 'update', id: b.id, patch: { name: 'a' } },
          ],
          A,
        )
      ).results
      succeeded(r[0])
      succeeded(r[1])
      assert.equal(await w.text((await w.store.child(w.root.id, 'a')) as FileNode), 'B')
      assert.equal(await w.text((await w.store.child(w.root.id, 'b')) as FileNode), 'A')
      const c = await w.file(w.root, 'c')
      const blob = await w.blob('new')
      const swap = (
        await w.store.apply(
          [
            { op: 'create', parent: w.root.id, name: 'c', blob },
            { op: 'destroy', id: c.id, recursive: false },
          ],
          A,
        )
      ).results
      succeeded(swap[0])
      succeeded(swap[1])
      assert.equal(await w.text((await w.store.child(w.root.id, 'c')) as FileNode), 'new')
      const chain = (
        await w.store.apply(
          [
            { op: 'update', id: a.id, patch: { name: 'tmp' } },
            { op: 'update', id: b.id, patch: { name: 'b' } },
          ],
          A,
        )
      ).results
      succeeded(chain[0])
      succeeded(chain[1])
      assert.deepEqual(await w.store.verify(), [])
    })

    it_('puts a failed rename back and lets the sibling that was in the way win', async (w) => {
      const a = await w.file(w.root, 'a')
      const b = await w.file(w.root, 'b')
      const taken = await w.file(w.root, 'z')
      const { results } = await w.store.apply(
        [
          { op: 'update', id: a.id, patch: { name: 'z' } },
          { op: 'update', id: b.id, patch: { name: 'a' } },
        ],
        A,
      )
      assert.equal(failed(results[0]).code, 'FILES_EXISTS')
      assert.equal(failed(results[0]).existingId, taken.id)
      assert.equal(failed(results[1]).code, 'FILES_EXISTS')
      assert.deepEqual(await w.names(w.root), ['a', 'b', 'Trash', 'z'])
      assert.deepEqual(await w.store.verify(), [])
    })

    it_('creates under a directory an earlier op of the batch creates', async (w) => {
      const blob = await w.blob('x')
      const { results } = await w.store.apply(
        [
          { op: 'mkdir', parent: w.root.id, name: 'top' },
          { op: 'mkdir', parent: { after: 0 }, name: 'mid' },
          { op: 'create', parent: { after: 1 }, name: 'leaf', blob },
          { op: 'create', parent: { after: 2 }, name: 'bad', blob },
          { op: 'mkdir', parent: { after: 9 }, name: 'bad2' },
        ],
        A,
      )
      const leaf = (succeeded(results[2]) as { node: FileNode }).node
      assert.deepEqual(
        (await w.store.ancestors(leaf.id)).map((n) => n.name),
        ['', 'top', 'mid', 'leaf'],
      )
      assert.equal(failed(results[3]).code, 'FILES_NO_NODE')
      assert.equal(failed(results[4]).code, 'FILES_NO_NODE')
    })

    it_('keeps ops that succeed when others fail, and undoes the lot when atomic', async (w) => {
      await w.file(w.root, 'x')
      const blob = await w.blob('b')
      const ops: FileOp[] = [
        { op: 'create', parent: w.root.id, name: 'ok1', blob },
        { op: 'create', parent: w.root.id, name: 'X', blob },
        { op: 'create', parent: w.root.id, name: 'ok2', blob },
      ]
      const before = await w.store.token()
      const mixed = await w.store.apply(ops, A)
      assert.deepEqual(
        mixed.results.map((r) => r.ok),
        [true, false, true],
      )
      assert.equal(mixed.oldToken, before)
      assert.equal(mixed.newToken, before + 1n)
      assert.equal(await w.store.token(), before + 1n)
      const after = await w.store.token()
      const bad: FileOp[] = [
        { op: 'create', parent: w.root.id, name: 'ok3', blob },
        { op: 'create', parent: w.root.id, name: 'X', blob },
      ]
      await assert.rejects(w.store.apply(bad, ATOMIC), code('FILES_EXISTS'))
      assert.equal(await w.store.child(w.root.id, 'ok3'), null)
      assert.equal(await w.store.token(), after)
      const none = await w.store.apply([{ op: 'create', parent: w.root.id, name: 'x', blob }], A)
      assert.equal(none.newToken, none.oldToken)
      assert.equal(await w.store.token(), after)
    })

    it_('refuses a batch whose state is not the one the caller saw', async (w) => {
      const blob = await w.blob('b')
      const token = await w.store.token()
      await assert.rejects(
        w.store.apply([{ op: 'create', parent: w.root.id, name: 'a', blob }], { ...A, ifToken: token + 1n }),
        code('FILES_PRECONDITION'),
      )
      const ok = await w.store.apply([{ op: 'create', parent: w.root.id, name: 'a', blob }], { ...A, ifToken: token })
      succeeded(ok.results[0])
    })

    it_('takes the next free name, or replaces, as onExists says', async (w) => {
      const a = await w.file(w.root, 'a.txt', 'old')
      const blob = await w.blob('new')
      const create = (onExists: 'rename' | 'replace') =>
        w.store.apply([{ op: 'create', parent: w.root.id, name: 'a.txt', blob }], { ...A, onExists })
      const r1 = succeeded((await create('rename')).results[0]) as { node: FileNode }
      assert.equal(r1.node.name, 'a (2).txt')
      const r2 = succeeded((await create('rename')).results[0]) as { node: FileNode }
      assert.equal(r2.node.name, 'a (3).txt')
      const replaced = succeeded((await create('replace')).results[0]) as { node: FileNode; destroyed: FileNodeId[] }
      assert.equal(replaced.node.name, 'a.txt')
      assert.deepEqual(replaced.destroyed, [a.id])
      assert.equal(await w.text(replaced.node), 'new')
      assert.deepEqual((await w.store.get([a.id])).length, 0)
      assert.deepEqual(await w.store.usage(), { bytes: 9, nodes: 3 })
      assert.deepEqual(await w.store.verify(), [])
    })

    it_('replaces a directory only with removeChildren, and never a role directory or itself', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const inner = await w.file(d, 'inner')
      const blob = await w.blob('f')
      const over = { ...A, onExists: 'replace' as const }
      const create = [{ op: 'create', parent: w.root.id, name: 'D', blob } as const]
      assert.equal(failed((await w.store.apply(create, over)).results[0]).code, 'FILES_HAS_CHILDREN')
      const r = succeeded((await w.store.apply(create, { ...over, removeChildren: true })).results[0]) as {
        destroyed: FileNodeId[]
      }
      assert.deepEqual(r.destroyed.sort(), [d.id, inner.id].sort())
      assert.deepEqual(await w.store.usage(), { bytes: 1, nodes: 1 })
      const onTrash = (await w.store.apply([{ op: 'create', parent: w.root.id, name: 'TRASH', blob }], over)).results[0]
      assert.equal(failed(onTrash).code, 'FILES_NAME_INVALID')
      const sub = await w.mkdir(w.root, 'sub')
      const into = (
        await w.store.apply([{ op: 'update', id: sub.id, patch: { parent: w.root.id, name: 'SUB' } }], over)
      ).results[0]
      succeeded(into)
    })

    it_('refuses two changes of one node in a batch', async (w) => {
      const a = await w.file(w.root, 'a')
      const { results } = await w.store.apply(
        [
          { op: 'update', id: a.id, patch: { name: 'b' } },
          { op: 'update', id: a.id, patch: { name: 'c' } },
        ],
        A,
      )
      succeeded(results[0])
      assert.equal(failed(results[1]).code, 'FILES_UNSUPPORTED')
    })
  })

  describe(`${h.name} files: moving, copying, trash and destroy`, () => {
    it_('renames and moves without touching the content time, and logs both ends', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const e = await w.mkdir(w.root, 'e')
      const f = await w.file(d, 'f.txt')
      w.now += 1000
      const renamed = succeeded(await w.store.move(f.id, { parent: d.id, name: 'g.txt' }, A)) as { node: FileNode }
      assert.equal(renamed.node.name, 'g.txt')
      assert.equal(renamed.node.modified, f.modified)
      assert.equal(renamed.node.changed, w.now)
      assert.equal(renamed.node.id, f.id)
      assert.equal(fileEtag(renamed.node), fileEtag(f))
      const moved = succeeded(await w.store.move(f.id, { parent: e.id, name: 'g.txt' }, A)) as { node: FileNode }
      assert.equal(moved.node.parent, e.id)
      assert.deepEqual(await w.names(d), [])
      assert.deepEqual(await w.names(e), ['g.txt'])
      const log = await w.store.changesSince({ account: true }, moved.node.modseq - 1n, 100)
      assert.ok(log.status === 'ok')
      const rows = log.changes.filter((c) => c.node === f.id)
      assert.deepEqual(
        rows.map((c) => [c.op, c.op === 'acl' ? '' : c.parent, c.op === 'acl' ? '' : c.name]),
        [
          ['remove', d.id, 'g.txt'],
          ['put', e.id, 'g.txt'],
        ],
      )
      assert.equal((await w.store.get([e.id]))[0]?.syncToken, moved.node.modseq)
    })

    it_('refuses a move into itself, past the depth limit, onto a role, or of a role directory', async (w) => {
      const a = await w.mkdir(w.root, 'a')
      const b = await w.mkdir(a, 'b')
      assert.equal(failed(await w.store.move(a.id, { parent: b.id, name: 'a' }, A)).code, 'FILES_CYCLE')
      assert.equal(failed(await w.store.move(a.id, { parent: a.id, name: 'a2' }, A)).code, 'FILES_CYCLE')
      assert.equal(failed(await w.store.move(w.trash.id, { parent: a.id, name: 'Trash' }, A)).code, 'FILES_ROLE')
      assert.equal(failed(await w.store.move(w.trash.id, { parent: w.root.id, name: 'Bin' }, A)).code, 'FILES_ROLE')
      const roleChange = await w.store.apply([{ op: 'update', id: a.id, patch: { role: 'trash' } }], A)
      assert.equal(failed(roleChange.results[0]).code, 'FILES_ROLE')
      assert.equal(failed(roleChange.results[0]).existingId, w.trash.id)
      const drop = await w.store.apply([{ op: 'update', id: w.trash.id, patch: { role: null } }], A)
      assert.equal(failed(drop.results[0]).code, 'FILES_ROLE')
      let deep: FileNode = w.root
      for (let i = 1; i < MAX_DEPTH; i++) deep = await w.mkdir(deep, `n${i}`)
      assert.equal(failed(await w.store.move(a.id, { parent: deep.id, name: 'a' }, A)).code, 'FILES_TOO_DEEP')
      const leaf = await w.file(w.root, 'leaf')
      succeeded(await w.store.move(leaf.id, { parent: deep.id, name: 'leaf' }, A))
      assert.equal(failed(await w.store.move(a.id, { parent: w.root.id, name: 'Trash' }, A)).code, 'FILES_NAME_INVALID')
    })

    it_('applies onExists to a move and a case-only rename', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const f = await w.file(w.root, 'f')
      await w.file(d, 'F')
      assert.equal(failed(await w.store.move(f.id, { parent: d.id, name: 'f' }, A)).code, 'FILES_EXISTS')
      const r = succeeded(await w.store.move(f.id, { parent: d.id, name: 'f' }, { ...A, onExists: 'rename' })) as {
        node: FileNode
      }
      assert.equal(r.node.name, 'f (2)')
      const g = await w.file(w.root, 'g')
      const upper = succeeded(await w.store.move(g.id, { parent: w.root.id, name: 'G' }, A)) as { node: FileNode }
      assert.equal(upper.node.name, 'G')
    })

    it_('copies a file by sharing its blob, and a tree with new ids', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const inner = await w.mkdir(d, 'inner')
      const f = await w.file(inner, 'f', 'content')
      const target = await w.mkdir(w.root, 'target')
      w.now += 1000
      const one = succeeded(
        await w.store.copy(f.id, { parent: target.id, name: 'copy' }, { ...A, recursive: false }),
      ) as { node: FileNode }
      assert.equal(one.node.blob, f.blob)
      assert.notEqual(one.node.id, f.id)
      assert.equal(one.node.created, w.now)
      assert.equal(one.node.createdToken, one.node.modseq)
      const tree = succeeded(
        await w.store.copy(d.id, { parent: target.id, name: 'd2' }, { ...A, recursive: true }),
      ) as { node: FileNode }
      const copied = (await w.store.resolve(tree.node.id, ['inner', 'f'])).node
      assert.equal(copied.blob, f.blob)
      assert.notEqual(copied.id, f.id)
      const shallow = succeeded(
        await w.store.copy(d.id, { parent: target.id, name: 'd3' }, { ...A, recursive: false }),
      ) as { node: FileNode }
      assert.deepEqual(await w.names(shallow.node), [])
      assert.deepEqual(await w.store.usage(), { bytes: 21, nodes: 9 })
      assert.deepEqual(await w.store.verify(), [])
    })

    it_('refuses a copy into itself, of a role, of a missing node, and applies onExists', async (w) => {
      const a = await w.mkdir(w.root, 'a')
      const b = await w.mkdir(a, 'b')
      const f = await w.file(w.root, 'f')
      const c = (parent: FileNodeId, name: string, src: FileNodeId = a.id) =>
        w.store.copy(src, { parent, name }, { ...A, recursive: true })
      assert.equal(failed(await c(b.id, 'x')).code, 'FILES_CYCLE')
      assert.equal(failed(await c(a.id, 'x')).code, 'FILES_CYCLE')
      assert.equal(failed(await c(w.root.id, 'x', w.trash.id)).code, 'FILES_ROLE')
      assert.equal(failed(await c(w.root.id, 'x', id('nope'))).code, 'FILES_NO_NODE')
      assert.equal(failed(await c(w.root.id, 'F', f.id)).code, 'FILES_EXISTS')
      const named = succeeded(
        await w.store.copy(f.id, { parent: w.root.id, name: 'f' }, { ...A, recursive: false, onExists: 'rename' }),
      ) as { node: FileNode }
      assert.equal(named.node.name, 'f (2)')
      const over = succeeded(
        await w.store.copy(a.id, { parent: w.root.id, name: 'F' }, { ...A, recursive: true, onExists: 'replace' }),
      ) as { destroyed: FileNodeId[] }
      assert.deepEqual(over.destroyed, [f.id])
    })

    it_(
      'overrides the media type and times of a copy and refuses a copy past the node limit',
      async (w) => {
        const f = await w.file(w.root, 'f')
        const r = succeeded(
          (
            await w.store.apply(
              [
                {
                  op: 'copy',
                  id: f.id,
                  parent: w.root.id,
                  name: 'g',
                  recursive: false,
                  override: { mediaType: 'text/x', executable: true, times: { modified: 7 } },
                },
              ],
              A,
            )
          ).results[0],
        ) as { node: FileNode }
        assert.equal(r.node.mediaType, 'text/x')
        assert.equal(r.node.executable, true)
        assert.equal(r.node.modified, 7)
        const d = await w.mkdir(w.root, 'd')
        for (let i = 0; i < 3; i++) await w.file(d, `f${i}`)
        const err = failed(await w.store.copy(d.id, { parent: w.root.id, name: 'd2' }, { ...A, recursive: true }))
        assert.equal(err.code, 'FILES_TOO_MANY')
      },
      { maxNodes: 8 },
    )

    it_('trashes under Trash with a free name, remembers where from, and restores', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const f = await w.file(d, 'f.txt')
      const [t1] = await w.store.trash([f.id], A)
      const trashed = (succeeded(t1) as { node: FileNode }).node
      assert.equal(trashed.parent, w.trash.id)
      assert.equal(trashed.name, 'f.txt')
      assert.deepEqual(trashed.trashed, { at: w.now, parent: d.id, name: 'f.txt' })
      const g = await w.file(d, 'f.txt')
      const [t2] = await w.store.trash([g.id], A)
      assert.equal((succeeded(t2) as { node: FileNode }).node.name, 'f (2).txt')
      assert.deepEqual(await w.names(d), [])
      assert.deepEqual(await w.store.usage(), { bytes: 10, nodes: 3 })
      const [back] = await w.store.restore([f.id], A)
      const restored = succeeded(back) as { node: FileNode; restoredToTopLevel?: boolean }
      assert.equal(restored.node.parent, d.id)
      assert.equal(restored.node.name, 'f.txt')
      assert.equal(restored.node.trashed, null)
      assert.equal(restored.restoredToTopLevel, undefined)
      const [again] = await w.store.restore([f.id], A)
      assert.equal(failed(again).code, 'FILES_UNSUPPORTED')
    })

    it_('restores to the top level when the folder is gone or itself trashed, with a free name', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const f = await w.file(d, 'f')
      const e = await w.mkdir(w.root, 'e')
      const g = await w.file(e, 'g')
      await w.store.trash([f.id], A)
      await w.store.destroy([d.id], true, A)
      await w.file(w.root, 'f')
      const [r] = await w.store.restore([f.id], A)
      const first = succeeded(r) as { node: FileNode; restoredToTopLevel?: boolean }
      assert.equal(first.restoredToTopLevel, true)
      assert.equal(first.node.parent, w.root.id)
      assert.equal(first.node.name, 'f (2)')
      await w.store.trash([g.id], A)
      await w.store.trash([e.id], A)
      const [r2] = await w.store.restore([g.id], A)
      assert.equal((succeeded(r2) as { restoredToTopLevel?: boolean }).restoredToTopLevel, true)
    })

    it_('records trashedFrom when an update moves a node under Trash, and clears it on the way out', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const f = await w.file(d, 'f')
      const into = succeeded(
        (await w.store.apply([{ op: 'update', id: f.id, patch: { parent: w.trash.id } }], { ...A, onExists: 'rename' }))
          .results[0],
      ) as { node: FileNode }
      assert.deepEqual(into.node.trashed, { at: w.now, parent: d.id, name: 'f' })
      const renamed = succeeded(
        (await w.store.apply([{ op: 'update', id: f.id, patch: { name: 'g' } }], A)).results[0],
      ) as { node: FileNode }
      assert.deepEqual(renamed.node.trashed, into.node.trashed)
      const out = succeeded(
        (await w.store.apply([{ op: 'update', id: f.id, patch: { parent: d.id } }], A)).results[0],
      ) as { node: FileNode }
      assert.equal(out.node.trashed, null)
    })

    it_('destroys transient names and nodes already in Trash for good', async (w) => {
      const junk = await w.file(w.root, '.DS_Store')
      const tmp = await w.file(w.root, '~$doc.docx')
      const f = await w.file(w.root, 'f')
      const [a, b, c] = await w.store.trash([junk.id, tmp.id, f.id], A)
      assert.equal((succeeded(a) as { node: FileNode | null }).node, null)
      assert.equal((succeeded(b) as { node: FileNode | null }).node, null)
      assert.ok((succeeded(c) as { node: FileNode | null }).node)
      assert.deepEqual(await w.names(w.trash), ['f'])
      const [gone] = await w.store.trash([f.id], A)
      assert.equal((succeeded(gone) as { node: FileNode | null }).node, null)
      assert.deepEqual(await w.names(w.trash), [])
      assert.deepEqual(await w.store.usage(), { bytes: 0, nodes: 0 })
    })

    it_('destroys a node for good: hidden at once, quota released, rows swept later', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const f = await w.file(d, 'f', 'abc')
      const inner = await w.mkdir(d, 'in')
      const g = await w.file(inner, 'g', 'defg')
      const [r] = await w.store.destroy([d.id], true, A)
      const out = succeeded(r) as { node: FileNode | null; destroyed: FileNodeId[] }
      assert.equal(out.node, null)
      assert.deepEqual(out.destroyed.sort(), [f.id, inner.id, g.id].sort())
      assert.deepEqual(await w.store.get([d.id, f.id, g.id]), [])
      assert.equal(await w.store.child(w.root.id, 'd'), null)
      assert.deepEqual(await w.store.usage(), { bytes: 0, nodes: 0 })
      await assert.rejects(w.store.read(f.id), code('FILES_NO_NODE'))
      const held: BlobId[] = []
      for await (const page of w.svc.blobs(ALICE)) held.push(...page)
      assert.ok(held.includes(f.blob as BlobId), 'a purge-pending row still names its blob')
      const swept = await w.svc.sweep(ALICE)
      assert.equal(swept.purged, 4)
      assert.equal(swept.freedBytes, 7)
      const after: BlobId[] = []
      for await (const page of w.svc.blobs(ALICE)) after.push(...page)
      assert.deepEqual(after, [])
      assert.deepEqual(await w.store.verify(), [])
      await w.mkdir(w.root, 'd')
    })

    it_('refuses to destroy a non-empty directory, a role directory, or the root', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const f = await w.file(d, 'f')
      assert.equal(failed((await w.store.destroy([d.id], false, A))[0]).code, 'FILES_HAS_CHILDREN')
      assert.equal(failed((await w.store.destroy([w.trash.id], true, A))[0]).code, 'FILES_ROLE')
      assert.equal(failed((await w.store.destroy([w.root.id], true, A))[0]).code, 'FILES_ROLE')
      assert.equal(failed((await w.store.destroy([id('nope')], true, A))[0]).code, 'FILES_NO_NODE')
      const both = await w.store.destroy([d.id, f.id], false, A)
      assert.deepEqual(
        both.map((x) => x.ok),
        [true, true],
      )
      assert.deepEqual(await w.store.get([d.id, f.id]), [])
    })

    it_('checks a precondition on destroy and update', async (w) => {
      const f = await w.file(w.root, 'f')
      const bad = { type: 'etag', etag: 'nope' } as const
      assert.equal(
        failed((await w.store.apply([{ op: 'destroy', id: f.id, recursive: false, if: bad }], A)).results[0]).code,
        'FILES_PRECONDITION',
      )
      assert.equal(
        failed((await w.store.apply([{ op: 'update', id: f.id, patch: { name: 'x' }, if: bad }], A)).results[0]).code,
        'FILES_PRECONDITION',
      )
      succeeded(
        (
          await w.store.apply(
            [{ op: 'update', id: f.id, patch: { name: 'x' }, if: { type: 'etag', etag: fileEtag(f) } }],
            A,
          )
        ).results[0],
      )
    })

    it_('sets the media type, flag and times of a file without moving it', async (w) => {
      const f = await w.file(w.root, 'f')
      const r = succeeded(
        (
          await w.store.apply(
            [
              {
                op: 'update',
                id: f.id,
                patch: { mediaType: 'text/plain', executable: true, times: { modified: 5, accessed: 6, created: 4 } },
              },
            ],
            A,
          )
        ).results[0],
      ) as { node: FileNode }
      assert.deepEqual(
        [r.node.mediaType, r.node.executable, r.node.modified, r.node.accessed, r.node.created],
        ['text/plain', true, 5, 6, 4],
      )
      assert.equal(r.node.name, 'f')
      const d = await w.mkdir(w.root, 'd')
      assert.equal(
        failed((await w.store.apply([{ op: 'update', id: d.id, patch: { mediaType: 'x/y' } }], A)).results[0]).code,
        'FILES_IS_DIRECTORY',
      )
    })

    it_('replaces the content of a file in a batch and checks its precondition', async (w) => {
      const f = await w.file(w.root, 'f', 'one')
      const blob = await w.blob('twotwo')
      w.now += 10
      const r = succeeded(
        (
          await w.store.apply(
            [{ op: 'set-content', id: f.id, blob, mediaType: 'text/plain', if: { type: 'etag', etag: fileEtag(f) } }],
            A,
          )
        ).results[0],
      ) as { node: FileNode }
      assert.equal(r.node.size, 6)
      assert.equal(r.node.modified, w.now)
      assert.equal(await w.text(f.id), 'twotwo')
      assert.equal(
        failed(
          (await w.store.apply([{ op: 'set-content', id: f.id, blob, if: { type: 'etag', etag: fileEtag(f) } }], A))
            .results[0],
        ).code,
        'FILES_PRECONDITION',
      )
      assert.equal(
        failed((await w.store.apply([{ op: 'set-content', id: w.root.id, blob }], A)).results[0]).code,
        'FILES_IS_DIRECTORY',
      )
      assert.deepEqual(await w.store.usage(), { bytes: 6, nodes: 1 })
    })
  })

  describe(`${h.name} files: change log and beacons`, () => {
    it_('labels one commit with one token and logs puts and removes', async (w) => {
      const t0 = await w.store.token()
      const d = await w.mkdir(w.root, 'd')
      const blob = await w.blob('x')
      await w.store.apply(
        [
          { op: 'create', parent: d.id, name: 'a', blob },
          { op: 'create', parent: d.id, name: 'b', blob },
        ],
        A,
      )
      const c = await w.store.changesSince({ account: true }, t0, 100)
      assert.ok(c.status === 'ok')
      assert.deepEqual(
        c.changes.map((x) => x.token),
        [t0 + 1n, t0 + 2n, t0 + 2n],
      )
      assert.equal(c.token, t0 + 2n)
      assert.equal(c.more, false)
      const first = c.changes[0]
      assert.ok(first && first.op === 'put')
      assert.deepEqual([first.parent, first.name, first.isDir, first.createdToken], ['root', 'd', true, t0 + 1n])
      await w.store.destroy([d.id], true, A)
      const gone = await w.store.changesSince({ account: true }, t0 + 2n, 100)
      assert.ok(gone.status === 'ok')
      assert.deepEqual(
        gone.changes.map((x) => [x.op, x.node === d.id]),
        [
          ['remove', true],
          ['remove', false],
          ['remove', false],
        ],
      )
      const dir = await w.store.changesSince({ dir: w.root.id }, t0 + 2n, 100)
      assert.ok(dir.status === 'ok')
      assert.deepEqual(
        dir.changes.map((x) => x.node),
        [d.id],
      )
    })

    it_('answers a whole-commit page with more, and resumes from its token', async (w) => {
      const t0 = await w.store.token()
      const blob = await w.blob('x')
      await w.file(w.root, 'one')
      await w.store.apply(
        ['a', 'b', 'c'].map((name) => ({ op: 'create', parent: w.root.id, name, blob }) as const),
        A,
      )
      await w.file(w.root, 'two')
      const seen: bigint[] = []
      let since = t0
      for (let pages = 0; ; pages++) {
        assert.ok(pages < 10)
        const r = await w.store.changesSince({ account: true }, since, 2)
        assert.ok(r.status === 'ok')
        seen.push(...r.changes.map((c) => c.token))
        since = r.token
        if (!r.more) break
      }
      assert.deepEqual(seen, [t0 + 1n, t0 + 2n, t0 + 2n, t0 + 2n, t0 + 3n])
    })

    it_('answers from the start for a null token and expired below the trimmed range', async (w) => {
      await w.file(w.root, 'a')
      await w.file(w.root, 'b')
      const all = await w.store.changesSince({ account: true }, null, 100)
      assert.ok(all.status === 'ok')
      assert.equal(all.changes.length, 3)
      assert.equal(await w.svc.trimTombstones(ALICE, 3n), 2)
      const old = await w.store.changesSince({ account: true }, 0n, 100)
      assert.equal(old.status, 'expired')
      const fine = await w.store.changesSince({ account: true }, 2n, 100)
      assert.ok(fine.status === 'ok')
      assert.equal(fine.changes.length, 1)
      const future = await w.store.changesSince({ account: true }, 99n, 100)
      assert.equal(future.status, 'expired')
      await assert.rejects(w.store.changesSince({ dir: id('nope') }, 3n, 100), code('FILES_NO_NODE'))
      assert.equal(await w.svc.trimTombstones(ALICE, 1n), 0)
    })

    it_('beacons the token after each commit', async (w) => {
      const seen: FilesBeacon[] = []
      const stop = w.store.watch((b) => seen.push(b))
      await w.file(w.root, 'a')
      await w.store.apply([{ op: 'create', parent: w.root.id, name: 'a', blob: await w.blob('x') }], A)
      await w.store.put({ parent: w.root.id, name: 'b' }, body('x'), putOpts())
      await new Promise((r) => setTimeout(r, 20))
      stop()
      await w.file(w.root, 'after-stop')
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(
        seen.map((b) => b.account),
        [ALICE, ALICE],
      )
      assert.deepEqual(
        seen.map((b) => b.token),
        [2n, 3n],
      )
    })

    it_('keeps the other account’s beacons out', async (w) => {
      const seen: FilesBeacon[] = []
      w.store.watch((b) => seen.push(b))
      const bob = await w.svc.open(BOB)
      await bob.mkdir((await bob.root()).id, 'x', ATOMIC)
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(seen, [])
    })
  })

  describe(`${h.name} files: locks`, () => {
    const lockReq = (
      o: Partial<{ infinite: boolean; timeoutSeconds: number | null; owner: string; principal: PrincipalId }> = {},
    ) => ({
      principal: P_ALICE,
      infinite: false,
      timeoutSeconds: 600,
      ...o,
    })
    const dav = (tokens: string[] = [], origin = DAV): ApplyOptions => ({ ...A, origin, lockTokens: tokens })

    it_('locks a file for a clamped time, lists it, refreshes and releases it', async (w) => {
      const f = await w.file(w.root, 'f')
      const { lock, created } = await w.store.lock(
        { id: f.id },
        lockReq({ owner: '<D:href>mailto:a@b</D:href>' }),
        dav(),
      )
      assert.equal(created, null)
      assert.match(lock.token, /^urn:uuid:[0-9a-f-]{36}$/)
      assert.equal(lock.expiresAt, w.now + 600_000)
      assert.equal(lock.owner, '<D:href>mailto:a@b</D:href>')
      assert.equal(lock.infinite, false)
      assert.deepEqual(await w.store.locksOn(f.id), [lock])
      assert.deepEqual(await w.store.locksRootedAt([f.id, w.root.id]), [lock])
      w.now += 100_000
      const refreshed = await w.store.refreshLock(lock.token, P_ALICE, 1)
      assert.equal(refreshed.expiresAt, w.now + LOCK_MIN_SECONDS * 1000)
      const long = await w.store.refreshLock(lock.token, P_ALICE, 10 ** 9)
      assert.equal(long.expiresAt, w.now + LOCK_MAX_SECONDS * 1000)
      await assert.rejects(w.store.unlock(lock.token, P_BOB), code('FILES_NO_PERMISSION'))
      await assert.rejects(w.store.refreshLock(lock.token, P_BOB, null), code('FILES_NO_LOCK'))
      await w.store.unlock(lock.token, P_ALICE)
      assert.deepEqual(await w.store.locksOn(f.id), [])
      await assert.rejects(w.store.unlock(lock.token, P_ALICE), code('FILES_NO_LOCK'))
    })

    it_('treats an expired lock as absent', async (w) => {
      const f = await w.file(w.root, 'f')
      const { lock } = await w.store.lock({ id: f.id }, lockReq({ timeoutSeconds: 60 }), dav())
      w.now += 61_000
      assert.deepEqual(await w.store.locksOn(f.id), [])
      await assert.rejects(w.store.refreshLock(lock.token, P_ALICE, null), code('FILES_NO_LOCK'))
      await assert.rejects(w.store.unlock(lock.token, P_ALICE), code('FILES_NO_LOCK'))
      const bobWrites = await w.store.apply([{ op: 'update', id: f.id, patch: { name: 'g' } }], dav([], DAV_BOB))
      succeeded(bobWrites.results[0])
      await w.store.lock({ id: f.id }, lockReq({ principal: P_BOB }), dav([], DAV_BOB))
    })

    it_('refuses a second lock, also from the holder, and says which lock is in the way', async (w) => {
      const f = await w.file(w.root, 'f')
      const { lock } = await w.store.lock({ id: f.id }, lockReq(), dav())
      for (const principal of [P_ALICE, P_BOB]) {
        const err = await w.store.lock({ id: f.id }, lockReq({ principal }), dav()).catch((e: FilesError) => e)
        assert.equal((err as FilesError).code, 'FILES_LOCKED')
        assert.equal((err as FilesError).lock?.token, lock.token)
        assert.equal((err as FilesError).blocked, f.id)
      }
    })

    it_('makes writes need the token of the lock, from its principal only', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const f = await w.file(d, 'f')
      const g = await w.file(d, 'g')
      const { lock } = await w.store.lock({ id: f.id }, lockReq(), dav())
      const write = (op: FileOp, o: ApplyOptions) => w.store.apply([op], o).then((r) => r.results[0] as OpResult)
      const ops: FileOp[] = [
        { op: 'set-content', id: f.id, blob: await w.blob('new') },
        { op: 'update', id: f.id, patch: { name: 'f2' } },
        { op: 'update', id: f.id, patch: { mediaType: 'x/y' } },
        { op: 'destroy', id: f.id, recursive: false },
        { op: 'trash', id: f.id },
        { op: 'update', id: g.id, patch: { parent: w.root.id } },
      ]
      for (const op of ops.slice(0, 5)) {
        const err = failed(await write(op, dav()))
        assert.equal(err.code, 'FILES_LOCKED', op.op)
        assert.equal(err.lock?.token, lock.token)
        assert.equal(
          failed(await write(op, dav([lock.token], DAV_BOB))).code,
          'FILES_LOCKED',
          'another principal with the token',
        )
      }
      succeeded(await write(ops[5] as FileOp, dav()))
      succeeded(await write(ops[0] as FileOp, dav([lock.token])))
      assert.equal(await w.text(f.id), 'new')
      succeeded(await write(ops[2] as FileOp, { ...A, origin: ORIGIN }))
      const put = await w.store
        .put({ id: f.id }, body('again'), putOpts({ origin: DAV_BOB, lockTokens: [lock.token] }))
        .catch((e: FilesError) => e)
      assert.equal((put as FilesError).code, 'FILES_LOCKED')
      const ok = await w.store.put({ id: f.id }, body('again'), putOpts({ origin: DAV, lockTokens: [lock.token] }))
      assert.equal(ok.node.size, 5)
      succeeded(await write({ op: 'destroy', id: f.id, recursive: false }, dav([lock.token])))
      assert.deepEqual(await w.store.locksOn(f.id), [])
    })

    it_('lets JMAP and the system write through a lock only for the holder, and the system always', async (w) => {
      const f = await w.file(w.root, 'f')
      await w.store.lock({ id: f.id }, lockReq(), dav())
      const bob: ApplyOptions = { ...A, origin: { protocol: 'jmap', principal: P_BOB, session: null } }
      const op: FileOp = { op: 'update', id: f.id, patch: { mediaType: 'a/b' } }
      assert.equal(failed((await w.store.apply([op], bob)).results[0]).code, 'FILES_LOCKED')
      succeeded((await w.store.apply([op], { ...A, origin: ORIGIN })).results[0])
      succeeded(
        (await w.store.apply([{ op: 'update', id: f.id, patch: { mediaType: 'c/d' } }], { ...A, origin: SYSTEM }))
          .results[0],
      )
    })

    it_(
      'covers a directory’s members with a depth-0 lock for adding and removing, and a subtree with infinity',
      async (w) => {
        const d = await w.mkdir(w.root, 'd')
        const inner = await w.mkdir(d, 'inner')
        const f = await w.file(inner, 'f')
        const shallow = await w.store.lock({ id: d.id }, lockReq(), dav())
        const blob = await w.blob('x')
        const add = (parent: FileNodeId) => w.store.apply([{ op: 'create', parent, name: 'new', blob }], dav())
        assert.equal(failed((await add(d.id)).results[0]).code, 'FILES_LOCKED')
        succeeded((await add(inner.id)).results[0])
        assert.equal(
          failed((await w.store.apply([{ op: 'update', id: inner.id, patch: { name: 'i2' } }], dav())).results[0]).code,
          'FILES_LOCKED',
        )
        await w.store.unlock(shallow.lock.token, P_ALICE)
        const deep = await w.store.lock({ id: d.id }, lockReq({ infinite: true }), dav())
        assert.equal(deep.lock.infinite, true)
        assert.deepEqual(
          (await w.store.locksOn(f.id)).map((l) => l.token),
          [deep.lock.token],
        )
        assert.equal(failed((await add(inner.id)).results[0]).code, 'FILES_LOCKED')
        assert.equal(
          failed((await w.store.apply([{ op: 'set-content', id: f.id, blob }], dav())).results[0]).code,
          'FILES_LOCKED',
        )
        succeeded((await w.store.apply([{ op: 'set-content', id: f.id, blob }], dav([deep.lock.token]))).results[0])
        const covered = await w.store.lock({ id: f.id }, lockReq(), dav()).catch((e: FilesError) => e)
        assert.equal((covered as FilesError).code, 'FILES_LOCKED')
      },
    )

    it_('refuses an infinite lock over a locked descendant and names it', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const f = await w.file(d, 'f')
      const mine = await w.store.lock({ id: f.id }, lockReq(), dav())
      const err = await w.store.lock({ id: d.id }, lockReq({ infinite: true }), dav()).catch((e: FilesError) => e)
      assert.equal((err as FilesError).code, 'FILES_LOCKED')
      assert.equal((err as FilesError).blocked, f.id)
      assert.equal((err as FilesError).lock?.token, mine.lock.token)
      const shallow = await w.store.lock({ id: d.id }, lockReq(), dav())
      assert.equal(shallow.lock.infinite, false)
    })

    it_('needs the tokens of locks inside a subtree to destroy or move it', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const f = await w.file(d, 'f')
      const { lock } = await w.store.lock({ id: f.id }, lockReq(), dav())
      const err = failed((await w.store.destroy([d.id], true, dav()))[0])
      assert.equal(err.code, 'FILES_LOCKED')
      assert.equal(err.blocked, f.id)
      assert.equal(
        failed((await w.store.apply([{ op: 'update', id: d.id, patch: { name: 'e' } }], dav())).results[0]).code,
        'FILES_LOCKED',
      )
      assert.equal(failed(await w.store.move(d.id, { parent: w.root.id, name: 'e' }, dav())).code, 'FILES_LOCKED')
      succeeded((await w.store.destroy([d.id], true, dav([lock.token])))[0])
      assert.deepEqual(await w.store.locksOn(f.id), [])
    })

    it_('ends the locks of a node that is renamed or moved, and starts copies unlocked', async (w) => {
      const f = await w.file(w.root, 'f')
      const d = await w.mkdir(w.root, 'd')
      const { lock } = await w.store.lock({ id: f.id }, lockReq(), dav())
      const copy = succeeded(await w.store.copy(f.id, { parent: d.id, name: 'f' }, { ...dav(), recursive: false })) as {
        node: FileNode
      }
      assert.deepEqual(await w.store.locksOn(copy.node.id), [])
      succeeded(await w.store.move(f.id, { parent: d.id, name: 'f2' }, dav([lock.token])))
      assert.deepEqual(await w.store.locksOn(f.id), [])
      await assert.rejects(w.store.unlock(lock.token, P_ALICE), code('FILES_NO_LOCK'))
      const sub = await w.mkdir(d, 'sub')
      const inside = await w.file(sub, 'in')
      const held = await w.store.lock({ id: inside.id }, lockReq(), dav())
      succeeded(await w.store.move(sub.id, { parent: w.root.id, name: 'sub' }, dav([held.lock.token])))
      assert.deepEqual(await w.store.locksOn(inside.id), [])
    })

    it_('locks a missing name by creating an empty file, and refuses a missing parent', async (w) => {
      const r = await w.store.lock({ parent: w.root.id, name: 'new.txt' }, lockReq(), dav())
      assert.ok(r.created)
      assert.equal(r.created.size, 0)
      assert.equal(r.lock.node, r.created.id)
      assert.equal(await w.text(r.created), '')
      assert.equal(await w.store.token(), r.created.modseq)
      await assert.rejects(w.store.lock({ parent: id('nope'), name: 'x' }, lockReq(), dav()), code('FILES_NO_NODE'))
      const again = await w.store
        .lock({ parent: w.root.id, name: 'NEW.TXT' }, lockReq(), dav())
        .catch((e: FilesError) => e)
      assert.equal((again as FilesError).code, 'FILES_LOCKED')
    })

    it_('bounds the locks of an account and the owner text', async (w) => {
      const f = await w.file(w.root, 'f')
      await assert.rejects(
        w.store.lock({ id: f.id }, lockReq({ owner: 'x'.repeat(5000) }), dav()),
        code('FILES_UNSUPPORTED'),
      )
      for (let i = 0; i < MAX_LOCKS_PER_ACCOUNT; i++)
        await w.store.lock({ parent: w.root.id, name: `l${i}` }, lockReq(), dav())
      await assert.rejects(w.store.lock({ id: f.id }, lockReq(), dav()), code('FILES_TOO_MANY'))
    })
  })

  describe(`${h.name} files: query and walk`, () => {
    async function tree(w: FilesWorld) {
      const docs = await w.mkdir(w.root, 'Docs')
      const pics = await w.mkdir(docs, 'Pics')
      const a = await w.file(docs, 'a.txt', 'aaa')
      const b = await w.file(docs, 'B.md', 'bbbbbb')
      const c = await w.file(pics, 'c.png', 'c')
      await w.store.apply(
        [{ op: 'update', id: c.id, patch: { mediaType: 'image/png', executable: true, times: { modified: 500 } } }],
        A,
      )
      await w.store.apply([{ op: 'update', id: a.id, patch: { mediaType: 'text/plain', times: { modified: 100 } } }], A)
      await w.store.apply(
        [{ op: 'update', id: b.id, patch: { mediaType: 'text/markdown', times: { modified: 300 } } }],
        A,
      )
      return { docs, pics, a, b, c }
    }
    const q = (
      w: FilesWorld,
      filter: Parameters<FileStore['query']>[0]['filter'],
      sort: Parameters<FileStore['query']>[0]['sort'] = [],
      extra: { depth?: number | null } = {},
      window = { position: 0, limit: null as number | null },
    ) => w.store.query({ filter, sort, depth: extra.depth ?? null }, window)
    const asc = (
      property: 'name' | 'size' | 'id' | 'nodeType' | 'modified' | 'created' | 'mediaType' | 'tree',
      ascending = true,
      collation?: 'ascii' | 'unicode',
    ) => ({ property, ascending, ...(collation ? { collation } : {}) })

    it_('filters on every condition', async (w) => {
      const { docs, pics, a, b, c } = await tree(w)
      const ids = async (f: Parameters<typeof q>[1]) => (await q(w, f, [asc('name')])).ids
      assert.deepEqual(await ids({ parentId: docs.id }), [a.id, b.id, pics.id])
      assert.deepEqual(await ids({ isTopLevel: true }), [docs.id, w.trash.id])
      assert.deepEqual(await ids({ ancestorId: docs.id }), [a.id, b.id, c.id, pics.id])
      assert.deepEqual((await ids({ descendantId: c.id })).toSorted(), [docs.id, pics.id].toSorted())
      assert.deepEqual(await ids({ nodeType: 'file', ancestorId: pics.id }), [c.id])
      assert.deepEqual(await ids({ role: 'trash' }), [w.trash.id])
      assert.deepEqual(await ids({ hasAnyRole: true }), [w.trash.id])
      assert.deepEqual(
        (await ids({ hasAnyRole: false, nodeType: 'directory' })).toSorted(),
        [docs.id, pics.id].toSorted(),
      )
      assert.deepEqual(await ids({ blobId: a.blob as BlobId }), [a.id])
      assert.deepEqual(await ids({ isExecutable: true }), [c.id])
      assert.deepEqual(await ids({ modifiedAfter: 300, nodeType: 'file' }), [b.id, c.id])
      assert.deepEqual(await ids({ modifiedBefore: 300, nodeType: 'file' }), [a.id])
      assert.deepEqual(await ids({ minSize: 3, maxSize: 6 }), [a.id])
      assert.deepEqual(await ids({ name: 'a.txt' }), [a.id])
      assert.deepEqual(await ids({ name: 'A.TXT' }), [])
      assert.deepEqual(await ids({ nameMatch: '*.MD' }), [b.id])
      assert.deepEqual(await ids({ nameMatch: '?.txt' }), [a.id])
      assert.deepEqual(await ids({ mediaType: 'image/png' }), [c.id])
      assert.deepEqual(await ids({ mediaTypeMatch: 'text/*' }), [a.id, b.id])
      assert.deepEqual(await ids({ text: 'MARKDOWN' }), [b.id])
      assert.deepEqual(await ids({ createdBefore: 0 }), [])
      assert.equal((await ids({ createdAfter: 0, accessedAfter: 0 })).length, 6)
      assert.equal((await ids({ accessedBefore: 0 })).length, 0)
      assert.deepEqual(await ids({ operator: 'OR', conditions: [{ name: 'a.txt' }, { name: 'c.png' }] }), [a.id, c.id])
      assert.deepEqual(
        await ids({
          operator: 'AND',
          conditions: [{ nodeType: 'file' }, { operator: 'NOT', conditions: [{ mediaType: 'text/plain' }] }],
        }),
        [b.id, c.id],
      )
      assert.deepEqual(await ids({ operator: 'AND', conditions: [] }), await ids(null))
      assert.deepEqual(await ids({ operator: 'OR', conditions: [] }), [])
    })

    it_('sorts by every property, ties by id, with the collation named', async (w) => {
      const { docs, pics, a, b, c } = await tree(w)
      const order = async (sort: ReturnType<typeof asc>[], filter: Parameters<typeof q>[1] = { nodeType: 'file' }) =>
        (await q(w, filter, sort)).ids
      assert.deepEqual(await order([asc('name')]), [a.id, b.id, c.id])
      assert.deepEqual(await order([asc('name', false)]), [c.id, b.id, a.id])
      assert.deepEqual(await order([asc('size', false)]), [b.id, a.id, c.id])
      assert.deepEqual(await order([asc('modified')]), [a.id, b.id, c.id])
      assert.deepEqual(await order([asc('mediaType')]), [c.id, b.id, a.id])
      assert.deepEqual(await order([asc('id')]), [a.id, b.id, c.id].toSorted())
      assert.deepEqual(await order([asc('nodeType'), asc('name')], { ancestorId: docs.id }), [
        pics.id,
        a.id,
        b.id,
        c.id,
      ])
      assert.deepEqual(await order([asc('created'), asc('name', false)]), [c.id, b.id, a.id])
      const upper = await w.file(w.root, 'B-x')
      const under = await w.file(w.root, '_a')
      const top = { isTopLevel: true, nodeType: 'file' } as const
      assert.deepEqual((await q(w, top, [asc('name', true, 'ascii')])).ids, [upper.id, under.id])
      assert.deepEqual((await q(w, top, [asc('name')])).ids, [upper.id, under.id])
      assert.deepEqual((await q(w, top, [asc('name', true, 'unicode')])).ids, [under.id, upper.id])
    })

    it_('sorts a tree with each directory before its members', async (w) => {
      const { docs, pics, a, b, c } = await tree(w)
      const top = await w.file(w.root, 'zz')
      const r = await q(w, { ancestorId: docs.id }, [asc('tree')])
      assert.deepEqual(r.ids, [a.id, b.id, pics.id, c.id])
      const all = await q(w, null, [asc('tree')])
      assert.deepEqual(all.ids, [docs.id, a.id, b.id, pics.id, c.id, w.trash.id, top.id])
      assert.deepEqual((await q(w, null, [asc('tree', false)])).ids, [...all.ids].reverse())
    })

    it_('limits by depth from the top level and pages a window with the total', async (w) => {
      const { docs, pics, a, b, c } = await tree(w)
      assert.deepEqual((await q(w, null, [asc('tree')], { depth: 0 })).ids, [docs.id, w.trash.id])
      assert.deepEqual((await q(w, { ancestorId: docs.id }, [asc('tree')], { depth: 1 })).ids, [a.id, b.id, pics.id])
      assert.deepEqual((await q(w, { ancestorId: docs.id }, [asc('tree')], { depth: 2 })).ids, [
        a.id,
        b.id,
        pics.id,
        c.id,
      ])
      const page = await q(w, { ancestorId: docs.id }, [asc('tree')], {}, { position: 1, limit: 2 })
      assert.deepEqual(page.ids, [b.id, pics.id])
      assert.equal(page.total, 4)
      const rest = await q(w, { ancestorId: docs.id }, [asc('tree')], {}, { position: 3, limit: null })
      assert.deepEqual(rest.ids, [c.id])
      assert.deepEqual((await q(w, { ancestorId: docs.id }, [asc('tree')], {}, { position: 9, limit: 5 })).ids, [])
    })

    it_('keeps trashed nodes in a query and drops destroyed ones', async (w) => {
      const f = await w.file(w.root, 'f')
      const g = await w.file(w.root, 'g')
      await w.store.trash([f.id], A)
      await w.store.destroy([g.id], false, A)
      assert.deepEqual((await q(w, { nodeType: 'file' })).ids, [f.id])
    })

    it_('walks a tree in tree and name order, down to a depth, and leaves Trash out unless asked', async (w) => {
      const { docs, pics, a, b, c } = await tree(w)
      const t = await w.file(w.root, 'gone')
      await w.store.trash([t.id], A)
      const walk = async (from: FileNodeId, o: Parameters<FileStore['walk']>[1]) => {
        const out: string[] = []
        for await (const page of w.store.walk(from, o)) out.push(...page.map((n) => n.name))
        return out
      }
      assert.deepEqual(await walk(docs.id, { order: 'tree' }), ['a.txt', 'B.md', 'Pics', 'c.png'])
      assert.deepEqual(await walk(w.root.id, { order: 'tree' }), ['Docs', 'a.txt', 'B.md', 'Pics', 'c.png', 'Trash'])
      assert.deepEqual(await walk(w.root.id, { order: 'tree', trashed: true }), [
        'Docs',
        'a.txt',
        'B.md',
        'Pics',
        'c.png',
        'Trash',
        'gone',
      ])
      assert.deepEqual(await walk(w.root.id, { order: 'name', trashed: true }), [
        'Docs',
        'Trash',
        'a.txt',
        'B.md',
        'Pics',
        'gone',
        'c.png',
      ])
      assert.deepEqual(await walk(w.root.id, { order: 'tree', maxDepth: 1 }), ['Docs', 'Trash'])
      assert.deepEqual(await walk(w.root.id, { order: 'name', maxDepth: 2 }), [
        'Docs',
        'Trash',
        'a.txt',
        'B.md',
        'Pics',
      ])
      assert.ok([a, b, c, pics].length)
    })

    it_('walks pages of bounded size', async (w) => {
      for (let i = 0; i < 12; i++) await w.file(w.root, `f${String(i).padStart(2, '0')}`)
      const sizes: number[] = []
      for await (const page of w.store.walk(w.root.id, { order: 'tree' })) sizes.push(page.length)
      assert.equal(
        sizes.reduce((x, y) => x + y, 0),
        13,
      )
    })
  })

  describe(`${h.name} files: accounts and checks`, () => {
    it_('verify finds a clean store clean after a busy session', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const f = await w.file(d, 'f', 'abc')
      await w.store.copy(d.id, { parent: w.root.id, name: 'd2' }, { ...A, recursive: true })
      await w.store.trash([f.id], A)
      await w.store.restore([f.id], A)
      await w.store.destroy([d.id], true, A)
      assert.deepEqual(await w.store.verify(), [])
      await w.svc.sweep(ALICE)
      assert.deepEqual(await w.store.verify(), [])
    })

    it_('verify reports a blob the store lost', async (w) => {
      const f = await w.file(w.root, 'f', 'abc')
      await w.blobs.forAccount?.(ALICE).delete(f.blob as BlobId)
      assert.deepEqual(await w.store.verify(), [`blob-missing: ${f.blob}`])
    })

    it_(
      'purges expired Trash entries on a sweep and keeps younger ones',
      async (w) => {
        const old = await w.file(w.root, 'old')
        await w.store.trash([old.id], A)
        w.now += 10 * 86_400_000
        const young = await w.file(w.root, 'young')
        await w.store.trash([young.id], A)
        w.now += 25 * 86_400_000
        const r = await w.svc.sweep(ALICE)
        assert.equal(r.purged, 1)
        assert.deepEqual(await w.names(w.trash), ['young'])
        assert.deepEqual(await w.store.usage(), { bytes: 5, nodes: 1 })
        w.now += 10 * 86_400_000
        assert.equal((await w.svc.sweep(ALICE)).purged, 1)
        assert.deepEqual(await w.names(w.trash), [])
      },
      { trashKeep: 30 * 86_400_000 },
    )

    it_('keeps Trash for ever when keep is 0', async (w) => {
      const f = await w.file(w.root, 'f')
      await w.store.trash([f.id], A)
      w.now += 1000 * 86_400_000
      assert.equal((await w.svc.sweep(ALICE)).purged, 0)
      assert.deepEqual(await w.names(w.trash), ['f'])
    })

    it_('deletes an account’s rows and starts it empty again', async (w) => {
      await w.file(w.root, 'f')
      await w.svc.deleteAccount(ALICE)
      const again = await w.svc.open(ALICE)
      assert.deepEqual(await again.usage(), { bytes: 0, nodes: 0 })
      assert.deepEqual(
        (await again.list((await again.root()).id, { limit: 10 })).items.map((n) => n.name),
        ['Trash'],
      )
    })

    it_('pages a long list with a small page size', async () => {
      await scenario(
        h,
        async (w) => {
          for (let i = 0; i < 9; i++) await w.file(w.root, `f${i}`)
          const seen: string[][] = []
          for await (const page of w.svc.blobs(ALICE)) seen.push([...page])
          assert.equal(seen.flat().length, 9)
          assert.ok(seen.every((p) => p.length <= 4))
          assert.ok(seen.length >= 3)
        },
        {},
        4,
      )
    })
  })

  describe(`${h.name} files: edges`, () => {
    it_('puts a failed move back when a move placed before it took its old name', async (w) => {
      const a = await w.file(w.root, 'a')
      const x = await w.file(w.root, 'x')
      const z = await w.file(w.root, 'z')
      const { results } = await w.store.apply(
        [
          { op: 'update', id: x.id, patch: { name: 'a' } },
          { op: 'update', id: a.id, patch: { name: 'z' } },
        ],
        A,
      )
      const second = failed(results[1])
      assert.equal(second.code, 'FILES_EXISTS')
      assert.equal(second.existingId, z.id)
      const first = failed(results[0])
      assert.equal(first.code, 'FILES_EXISTS')
      assert.equal(first.existingId, a.id)
      assert.deepEqual(await w.names(w.root), ['a', 'Trash', 'x', 'z'])
      assert.equal((await w.store.child(w.root.id, 'x'))?.id, x.id)
      assert.deepEqual(await w.store.verify(), [])
    })

    it_('refuses the root, a role directory and an unknown node in the ops that change one', async (w) => {
      const root = await w.store.apply([{ op: 'update', id: w.root.id, patch: { name: 'r' } }], A)
      assert.equal(failed(root.results[0]).code, 'FILES_ROLE')
      assert.equal(failed((await w.store.trash([w.trash.id], A))[0]).code, 'FILES_ROLE')
      assert.equal(failed((await w.store.trash([id('nope')], A))[0]).code, 'FILES_NO_NODE')
      assert.equal(failed((await w.store.restore([w.trash.id], A))[0]).code, 'FILES_ROLE')
    })

    it_('replaces a file by a move, and refuses to replace a node with itself', async (w) => {
      const a = await w.file(w.root, 'a')
      const b = await w.file(w.root, 'b')
      const over = { ...A, onExists: 'replace' as const }
      const r = succeeded(await w.store.move(a.id, { parent: w.root.id, name: 'B' }, over))
      assert.deepEqual(r.destroyed, [])
      assert.deepEqual(await w.store.get([b.id]), [])
      assert.deepEqual(await w.names(w.root), ['B', 'Trash'])
      const copy = await w.store.copy(a.id, { parent: w.root.id, name: 'b' }, { ...over, recursive: false })
      assert.equal(failed(copy).code, 'FILES_CYCLE')
    })

    it_(
      'refuses new content over the size limit in a batch',
      async (w) => {
        const f = await w.file(w.root, 'f', 'a')
        const big = await w.blob('x'.repeat(30))
        assert.equal(
          failed((await w.store.apply([{ op: 'set-content', id: f.id, blob: big }], A)).results[0]).code,
          'FILES_TOO_BIG',
        )
      },
      { maxFileSize: 20 },
    )

    it_('clamps a lock without a timeout to the default and counts one without lock tokens', async (w) => {
      const f = await w.file(w.root, 'f')
      const { lock } = await w.store.lock(
        { id: f.id },
        { principal: P_ALICE, infinite: false, timeoutSeconds: null },
        { ...A, origin: DAV },
      )
      assert.equal(lock.expiresAt, w.now + 3600 * 1000)
      const err = failed(
        (await w.store.apply([{ op: 'update', id: f.id, patch: { mediaType: 'a/b' } }], { ...A, origin: DAV }))
          .results[0],
      )
      assert.equal(err.code, 'FILES_LOCKED')
    })

    it_('trims no further than the account token', async (w) => {
      await w.file(w.root, 'a')
      assert.equal(await w.svc.trimTombstones(ALICE, 99n), 2)
      assert.equal((await w.store.changesSince({ account: true }, 2n, 10)).status, 'ok')
      assert.equal((await w.store.changesSince({ account: true }, 1n, 10)).status, 'expired')
    })

    it_('takes a commit larger than the page whole', async (w) => {
      const t0 = await w.store.token()
      const blob = await w.blob('x')
      await w.store.apply(
        ['a', 'b', 'c'].map((name) => ({ op: 'create', parent: w.root.id, name, blob }) as const),
        A,
      )
      const r = await w.store.changesSince({ account: true }, t0, 1)
      assert.ok(r.status === 'ok')
      assert.equal(r.changes.length, 3)
      assert.equal(r.more, false)
    })

    it_('refuses an aborted read, write and open', async (w) => {
      const gone = AbortSignal.abort()
      await assert.rejects(w.store.get([w.root.id], gone))
      await assert.rejects(w.store.apply([{ op: 'mkdir', parent: w.root.id, name: 'x' }], { ...A, signal: gone }))
      await assert.rejects(w.svc.open(BOB, gone))
      assert.equal(await w.store.child(w.root.id, 'x'), null)
    })

    it_('stops an upload whose signal aborts and stores nothing', async (w) => {
      const abort = new AbortController()
      const stream = (async function* () {
        yield TEXT.encode('first')
        abort.abort()
        yield TEXT.encode('second')
      })()
      await assert.rejects(w.store.put({ parent: w.root.id, name: 'f' }, stream, putOpts({ signal: abort.signal })))
      assert.equal(await w.store.child(w.root.id, 'f'), null)
    })

    it_('answers a read of a file whose blob the store lost with a files error', async (w) => {
      const f = await w.file(w.root, 'f', 'abc')
      await w.blobs.forAccount?.(ALICE).delete(f.blob as BlobId)
      await assert.rejects(
        w.store.read(f.id),
        (err: unknown) => (err as FilesError)?.code?.startsWith('FILES_') === true,
      )
    })

    it_('puts a new file with a client time and an announced size that fits', async (w) => {
      const r = await w.store.put({ parent: w.root.id, name: 'f' }, body('abc'), putOpts({ modified: 99, size: 3 }))
      assert.equal(r.node.modified, 99)
    })

    it_('tells a watcher to resync when the notifier lost beacons', async (w) => {
      const seen: FilesBeacon[] = []
      w.store.watch((b) => seen.push(b))
      await w.notifier.publish(resyncBeacon(filesBeaconAccount(ALICE)))
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(seen, [{ account: ALICE, token: 0n }])
    })

    it_('still answers a write whose beacon could not be published', async (w) => {
      const failures: unknown[] = []
      const broken = await w.svc.open(BOB).then(() => openFailing(w, failures))
      await broken.mkdir((await broken.root()).id, 'x', ATOMIC)
      assert.equal(failures.length, 1)
    })

    it_('pages a big directory through walk in both orders', async (w) => {
      const blob = await w.blob('x')
      const names = Array.from({ length: 501 }, (_, i) => `f${String(i).padStart(3, '0')}`)
      await w.store.apply(
        names.map((name) => ({ op: 'create', parent: w.root.id, name, blob }) as const),
        A,
      )
      for (const order of ['tree', 'name'] as const) {
        const sizes: number[] = []
        for await (const page of w.store.walk(w.root.id, { order })) sizes.push(page.length)
        assert.equal(
          sizes.reduce((x, y) => x + y, 0),
          502,
        )
        assert.ok(sizes.length >= 2)
      }
    })

    it_('filters on later dates and sorts equal values and prefixes by the next key', async (w) => {
      const a = await w.file(w.root, 'a')
      const ab = await w.file(w.root, 'ab')
      await w.store.apply(
        [
          { op: 'update', id: a.id, patch: { mediaType: 'text/plain' } },
          { op: 'update', id: ab.id, patch: { mediaType: 'text/plain' } },
        ],
        A,
      )
      const q = (filter: Parameters<FileStore['query']>[0]['filter'], property: 'name' | 'mediaType' | 'size') =>
        w.store.query({ filter, sort: [{ property, ascending: true }], depth: null }, { position: 0, limit: null })
      assert.deepEqual((await q({ createdAfter: 2 ** 50 }, 'name')).ids, [])
      assert.deepEqual((await q({ accessedAfter: 2 ** 50 }, 'name')).ids, [])
      assert.deepEqual((await q({ nodeType: 'file' }, 'name')).ids, [a.id, ab.id])
      assert.deepEqual((await q({ nodeType: 'file' }, 'mediaType')).ids, [a.id, ab.id].toSorted())
      assert.deepEqual((await q({ nodeType: 'file' }, 'size')).ids.length, 2)
    })
  })

  describe(`${h.name} files: end state of a batch`, () => {
    it_('refuses moves that make a cycle together and leaves the tree as it was', async (w) => {
      const a = await w.mkdir(w.root, 'a')
      const b = await w.mkdir(w.root, 'b')
      const { results } = await w.store.apply(
        [
          { op: 'update', id: a.id, patch: { parent: b.id } },
          { op: 'update', id: b.id, patch: { parent: a.id } },
        ],
        A,
      )
      assert.equal(succeeded(results[0]).node.parent, b.id)
      assert.equal(failed(results[1]).code, 'FILES_CYCLE')
      assert.deepEqual(await w.store.verify(), [])
      const c = await w.mkdir(w.root, 'c')
      const d = await w.mkdir(c, 'd')
      await assert.rejects(
        w.store.apply(
          [
            { op: 'update', id: c.id, patch: { parent: d.id } },
            { op: 'update', id: d.id, patch: { parent: w.root.id } },
          ],
          ATOMIC,
        ),
        code('FILES_CYCLE'),
      )
    })

    it_('lets a move out of a directory and the destroy of that directory share a batch', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const child = await w.file(d, 'only')
      const keep = await w.mkdir(w.root, 'keep')
      const { results } = await w.store.apply(
        [
          { op: 'destroy', id: d.id, recursive: false },
          { op: 'update', id: child.id, patch: { parent: keep.id } },
        ],
        A,
      )
      succeeded(results[0])
      assert.equal(succeeded(results[1]).node.parent, keep.id)
      assert.deepEqual(await w.store.get([d.id]), [])
      assert.deepEqual(await w.names(keep), ['only'])
      const e = await w.mkdir(w.root, 'e')
      await w.file(e, 'stays')
      const stuck = await w.store.apply([{ op: 'destroy', id: e.id, recursive: false }], A)
      assert.equal(failed(stuck.results[0]).code, 'FILES_HAS_CHILDREN')
    })

    it_('replaces a directory with members by a move when asked to remove them', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      await w.file(d, 'in')
      const f = await w.file(w.root, 'f')
      const over = { ...A, onExists: 'replace' as const }
      const move = [{ op: 'update', id: f.id, patch: { name: 'D' } }] as const
      assert.equal(failed((await w.store.apply(move, over)).results[0]).code, 'FILES_HAS_CHILDREN')
      succeeded((await w.store.apply(move, { ...over, removeChildren: true })).results[0])
      assert.deepEqual(await w.names(w.root), ['D', 'Trash'])
      assert.deepEqual(await w.store.verify(), [])
    })

    it_('keeps a sharee’s own state out of the log everyone reads', async (w) => {
      const d = await w.mkdir(w.root, 'd')
      const since = await w.store.token()
      const token = await (w.store as FilesAccess).setSubscription('p-bob', d.id, true)
      assert.ok(token > since)
      assert.equal(await w.store.token(), token)
      const r = await w.store.changesSince({ account: true }, since, 100)
      assert.ok(r.status === 'ok')
      assert.deepEqual(r.changes, [])
    })
  })

  if (h.durable)
    describe(`${h.name} files: restart`, () => {
      it('keeps rows, locks, tokens and the log across a restart', async () => {
        const w = await openWorld(h)
        try {
          const d = await w.mkdir(w.root, 'd')
          const f = await w.file(d, 'f', 'abc')
          const { lock } = await w.store.lock(
            { id: f.id },
            { principal: P_ALICE, infinite: false, timeoutSeconds: 600 },
            { ...A, origin: DAV },
          )
          const token = await w.store.token()
          const driver = await w.inst.restart()
          const svc = createFilesService({
            driver,
            blobs: w.blobs,
            notifier: createInProcessNotifier(),
            now: () => w.now,
          })
          const store = await svc.open(ALICE)
          assert.equal(await store.token(), token)
          assert.equal((await store.resolve((await store.root()).id, ['d', 'f'])).node.id, f.id)
          assert.deepEqual(await store.usage(), { bytes: 3, nodes: 2 })
          assert.deepEqual(
            (await store.locksOn(f.id)).map((l) => l.token),
            [lock.token],
          )
          const c = await store.changesSince({ account: true }, 0n, 100)
          assert.ok(c.status === 'ok' && c.changes.length === 3)
          assert.deepEqual(await store.verify(), [])
          await svc.close()
        } finally {
          await w.close()
        }
      })
    })
}
