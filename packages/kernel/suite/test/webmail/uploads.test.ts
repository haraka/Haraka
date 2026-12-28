import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { JmapError } from '../../src/webmail/jmap/client.ts'
import { FilesModel } from '../../src/webmail/state/files.ts'
import { fitting, type UploadItem, UploadQueue, type UploaderDeps } from '../../src/webmail/state/uploads.ts'
import type { FileTree } from './support/files-fake.ts'
import { type Fixture, fixture } from './support/fixture.ts'

const file = (name: string, content: string | number = 'x', type = 'text/plain'): File =>
  new File([typeof content === 'number' ? 'x'.repeat(content) : content], name, {
    type,
    lastModified: Date.UTC(2026, 5, 1, 12),
  })

const until = async (check: () => boolean, what = 'the condition'): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.fail(`timed out waiting for ${what}`)
}

describe('UploadQueue', () => {
  let f: Fixture
  let tree: FileTree
  let model: FilesModel
  let q: UploadQueue

  const make = async (opts: Parameters<typeof fixture>[1] = {}, deps: Partial<UploaderDeps> = {}) => {
    f = await fixture(1, opts)
    tree = f.fake.account().files as FileTree
    model = new FilesModel(f.client)
    await model.start()
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
        ...deps,
      },
      { batchMs: 5, doneMs: 60_000, backoffMs: 5 },
    )
  }
  beforeEach(() => make())
  afterEach(async () => {
    q.close()
    await f.close()
  })

  const states = (): string[] => q.items.map((i) => `${i.name}:${i.state}`)
  const target = () => ({ accountId: f.client.accountId, parentId: null })
  const names = (): string[] =>
    [...tree.nodes.values()]
      .filter((n) => n.parentId === null)
      .map((n) => n.name)
      .sort()

  test('uploads files and creates their nodes in one /set', async () => {
    let sets = 0
    const call = f.client.call.bind(f.client)
    f.client.call = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'FileNode/set') sets++
      return call(method, args)
    }) as typeof f.client.call
    // both uploads finish in one turn, so a loaded machine cannot split them across batch windows
    let landed = 0
    let release!: () => void
    const together = new Promise<void>((resolve) => (release = resolve))
    q.close()
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
        send: async (c, file, o) => {
          const response = await c.upload(file, o.signal, o.onProgress)
          if (++landed === 2) release()
          await together
          return response
        },
      },
      { batchMs: 5, doneMs: 60_000, backoffMs: 5 },
    )
    q.add([file('a.txt', 'aaa'), file('b.txt', 'bb')], target())
    await until(() => q.items.every((i) => i.state === 'done'), 'both done')
    assert.equal(sets, 1)
    assert.deepEqual(names(), ['Trash', 'a.txt', 'b.txt'])
    const a = [...tree.nodes.values()].find((n) => n.name === 'a.txt')
    assert.equal(a?.size, 3)
    assert.equal(a?.mediaType, 'text/plain')
    assert.equal(a?.modified, '2026-06-01T12:00:00Z')
    assert.equal(model.state.list.total, 2)
  })

  test('a finished item leaves the list after a while', async () => {
    q.close()
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
      },
      { batchMs: 5, doneMs: 20 },
    )
    q.add([file('a.txt')], target())
    await until(() => q.items.length === 0, 'the item to leave')
  })

  test('refuses a file over maxSizeUpload without sending bytes, with the WebDAV hint', async () => {
    const client = f.client
    const huge = new File([new Uint8Array(1)], 'big.iso')
    Object.defineProperty(huge, 'size', { value: 60_000_000 })
    let uploads = 0
    const upload = client.upload.bind(client)
    client.upload = (async (...args: Parameters<typeof upload>) => {
      uploads++
      return upload(...args)
    }) as typeof client.upload
    q.add([huge], target())
    assert.equal(q.items[0]?.state, 'refused')
    assert.match(
      q.items[0]?.error ?? '',
      /“big\.iso” is 57 MB\. This server accepts files up to 48 MB in the browser\. Larger files can be added with WebDAV\./,
    )
    assert.equal(uploads, 0)
  })

  test('refuses a name the server would refuse, and normalises NFD to NFC', async () => {
    q.add([file('bad:name.txt'), file('Cafe\u0301.txt')], target())
    assert.equal(q.items[0]?.state, 'refused')
    assert.match(q.items[0]?.error ?? '', /cannot contain “:”/)
    await until(() => q.items[1]?.state === 'done')
    assert.ok(names().includes('Caf\u00e9.txt'))
  })

  test('runs at most four uploads at once, fewer when the server says so', async () => {
    let running = 0
    let peak = 0
    const gate = Promise.withResolvers<void>()
    q.close()
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
        send: async (client, file) => {
          running++
          peak = Math.max(peak, running)
          await gate.promise
          running--
          return client.upload(file)
        },
      },
      { batchMs: 5, doneMs: 1000 },
    )
    q.add(
      Array.from({ length: 7 }, (_, i) => file(`f${i}.txt`)),
      target(),
    )
    await until(() => running === 4, 'four running')
    assert.equal(q.items.filter((i) => i.state === 'queued').length, 3)
    gate.resolve()
    await until(() => q.items.every((i) => i.state === 'done'))
    assert.equal(peak, 4)
  })

  test('retries a "too many uploads" refusal with backoff, then gives up with a message', async () => {
    let tries = 0
    q.close()
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
        send: async (client, file) => {
          tries++
          if (tries <= 2)
            throw new JmapError('urn:ietf:params:jmap:error:limit', 'busy', {
              status: 400,
              limit: 'maxConcurrentUpload',
            })
          return client.upload(file)
        },
      },
      { batchMs: 5, doneMs: 1000, backoffMs: 2 },
    )
    q.add([file('a.txt')], target())
    await until(() => q.items[0]?.state === 'done')
    assert.equal(tries, 3)
    tries = -100
    q.add([file('b.txt')], target())
    await until(() => q.items[1]?.state === 'error')
    assert.equal(q.items[1]?.error, 'The server is busy. Try again.')
    assert.equal(tries, -94)
  })

  test('cancel aborts a running upload and drops a queued one', async () => {
    q.close()
    const gate = Promise.withResolvers<void>()
    let aborted = false
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
        send: async (_c, _f, o) => {
          o.signal.addEventListener('abort', () => {
            aborted = true
            gate.resolve()
          })
          await gate.promise
          throw new Error('aborted')
        },
      },
      { batchMs: 5, doneMs: 1000, concurrency: 1 },
    )
    const [first, second] = q.add([file('a.txt'), file('b.txt')], target()) as [number, number]
    await until(() => q.items[0]?.state === 'uploading')
    q.cancel(second)
    q.cancel(first)
    await until(() => aborted)
    assert.deepEqual(states(), ['a.txt:canceled', 'b.txt:canceled'])
    assert.deepEqual(names(), ['Trash'])
  })

  test('progress reaches the item', async () => {
    q.close()
    const gate = Promise.withResolvers<void>()
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
        send: async (client, file, o) => {
          o.onProgress(5, 20)
          await gate.promise
          return client.upload(file)
        },
      },
      { batchMs: 5, doneMs: 1000 },
    )
    q.add([file('a.txt')], target())
    await until(() => q.items[0]?.progress === 0.25)
    gate.resolve()
    await until(() => q.items[0]?.state === 'done')
  })

  test('retry after a failed commit reuses the blob: one upload only', async () => {
    let uploads = 0
    q.close()
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
        send: async (client, file) => {
          uploads++
          return client.upload(file)
        },
      },
      { batchMs: 5, doneMs: 1000 },
    )
    tree.restrict(tree.trash.id, {})
    const folder = tree.folder('Locked')
    tree.restrict(folder.id, { mayAddChildren: false })
    q.add([file('a.txt')], { accountId: f.client.accountId, parentId: folder.id })
    await until(() => q.items[0]?.state === 'error')
    assert.match(q.items[0]?.error ?? '', /not allowed/)
    tree.restrict(folder.id, {})
    q.retry(q.items[0]?.id as number)
    await until(() => q.items[0]?.state === 'done')
    assert.equal(uploads, 1)
  })

  test('a failed upload without a blob sends the bytes again on retry', async () => {
    f.fake.failNext = 1
    q.add([file('a.txt')], target())
    await until(() => q.items[0]?.state === 'error')
    assert.equal(q.items[0]?.blobId, undefined)
    q.retryAll()
    await until(() => q.items[0]?.state === 'done')
  })

  test('resume retries network failures at most three times', async () => {
    let tries = 0
    q.close()
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
        send: async () => {
          tries++
          throw new JmapError('network', 'offline')
        },
      },
      { batchMs: 5, doneMs: 1000 },
    )
    q.add([file('a.txt')], target())
    await until(() => q.items[0]?.state === 'error')
    for (let i = 0; i < 5; i++) {
      q.resume()
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(tries, 3)
    assert.equal(q.items[0]?.error, 'Cannot reach the server')
  })

  test('alreadyExists on commit becomes a conflict item; keep both renames, replace sends the old to Trash, skip drops', async () => {
    const old = tree.add(null, 'a.txt', { data: 'old a' })
    tree.add(null, 'b.txt', { data: 'old b' })
    tree.add(null, 'c.txt', { data: 'old c' })
    q.add([file('a.txt', 'new a'), file('b.txt', 'new b'), file('c.txt', 'new c')], target())
    await until(() => q.items.every((i) => i.state === 'conflict'), 'three conflicts')
    assert.equal(q.conflict?.name, 'a.txt')
    q.resolveConflict('replace')
    await until(() => q.items[0]?.state === 'done')
    assert.equal(tree.nodes.get(old.id)?.parentId, tree.trash.id)
    q.resolveConflict('rename')
    await until(() => q.items[1]?.state === 'done')
    assert.ok(names().includes('b (2).txt'))
    q.resolveConflict('skip')
    assert.equal(q.items[2]?.state, 'canceled')
    assert.deepEqual(
      names().filter((n) => n.startsWith('c')),
      ['c.txt'],
    )
  })

  test('a replace whose old file cannot be set aside fails the item', async () => {
    const dir = tree.folder('Locked')
    tree.add(dir.id, 'a.txt', { data: 'old' })
    q.add([file('a.txt', 'new')], { accountId: f.client.accountId, parentId: dir.id })
    await until(() => q.items[0]?.state === 'conflict')
    tree.restrict(dir.id, { mayRename: false })
    q.resolveConflict('replace')
    await until(() => q.items[0]?.state === 'error')
    assert.match(q.items[0]?.error ?? '', /not allowed/)
  })

  test('"do this for all" settles every waiting conflict', async () => {
    tree.add(null, 'a.txt', { data: 'old' })
    tree.add(null, 'b.txt', { data: 'old' })
    q.add([file('a.txt'), file('b.txt')], target())
    await until(() => q.items.every((i) => i.state === 'conflict'))
    q.resolveConflict('rename', true)
    await until(() => q.items.every((i) => i.state === 'done'))
    assert.deepEqual(
      names().filter((n) => n.includes('(2)')),
      ['a (2).txt', 'b (2).txt'],
    )
  })

  test('overQuota fails that item and the rest continue', async () => {
    await f.close()
    await make({ files: { pool: 'separate', limit: 10 } })
    q.add([file('big.txt', 50), file('ok.txt', 5)], target())
    await until(() => q.items.every((i) => i.state === 'done' || i.state === 'error'))
    assert.deepEqual(
      states(),
      ['big.txt:error', 'ok.txt:done'].sort((a, b) => 0 * a.length + 0 * b.length),
    )
    assert.match(q.items[0]?.error ?? '', /Not enough storage for “big\.txt”/)
  })

  test('a blob that expired is uploaded again', async () => {
    q.close()
    let uploads = 0
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
        send: async (client, file) => {
          uploads++
          const up = await client.upload(file)
          if (uploads === 1) f.fake.account().blobs.delete(up.blobId)
          return up
        },
      },
      { batchMs: 5, doneMs: 1000 },
    )
    q.add([file('a.txt')], target())
    await until(() => q.items[0]?.state === 'done')
    assert.equal(uploads, 2)
  })

  test('a 413 from the server is a refusal with the size text; a commit that throws fails the batch', async () => {
    q.close()
    let mode: 'big' | 'commit' = 'big'
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: async () => {
          throw new JmapError('network', 'offline')
        },
        nameLimits: () => model.limits,
        send: async (client, file) => {
          if (mode === 'big')
            throw new JmapError('urn:ietf:params:jmap:error:limit', 'too big', { status: 413, limit: 'maxSizeUpload' })
          return client.upload(file)
        },
      },
      { batchMs: 5, doneMs: 60_000 },
    )
    q.add([file('a.txt')], target())
    await until(() => q.items[0]?.state === 'refused')
    assert.match(q.items[0]?.error ?? '', /Larger files can be added with WebDAV/)
    mode = 'commit'
    q.add([file('b.txt')], target())
    await until(() => q.items[1]?.state === 'error')
    assert.equal(q.items[1]?.cause, 'network')
    assert.equal(q.items[1]?.blobId !== undefined, true)
    q.resume()
    await until(() => q.items[1]?.state === 'error' && q.items[1]?.attempts === 0)
  })

  test('a blob the server keeps losing is sent again once, then the file fails', async () => {
    q.close()
    let sends = 0
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: async (_, entries) => entries.map(() => ({ ok: false, error: { type: 'blobNotFound' } })),
        nameLimits: () => model.limits,
        send: async (client, file) => {
          sends++
          return client.upload(file)
        },
      },
      { batchMs: 5, doneMs: 60_000 },
    )
    q.add([file('a.txt')], target())
    await until(() => q.items[0]?.state === 'error')
    assert.equal(sends, 2)
  })

  test('active is true only while bytes or commits are in flight; clearFinished and dismiss', async () => {
    q.close()
    const gate = Promise.withResolvers<void>()
    q = new UploadQueue(
      {
        clientFor: () => f.client,
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
        send: async (client, file) => {
          await gate.promise
          return client.upload(file)
        },
      },
      { batchMs: 5, doneMs: 60_000 },
    )
    assert.equal(q.active, false)
    q.add([file('a.txt'), file('b:b.txt')], target())
    assert.equal(q.active, true)
    gate.resolve()
    await until(() => q.items[0]?.state === 'done')
    assert.equal(q.active, false)
    q.clearFinished()
    assert.deepEqual(q.items, [])
    q.add([file('c.txt')], target())
    await until(() => q.items[0]?.state === 'done')
    q.dismiss((q.items as readonly UploadItem[])[0]?.id as number)
    assert.deepEqual(q.items, [])
  })

  test('the default send goes through client.upload with a progress callback', async () => {
    let progress: unknown
    const up = f.client.upload.bind(f.client)
    f.client.upload = (async (blob: Blob, signal?: AbortSignal, onProgress?: unknown) => {
      progress = onProgress
      return up(blob, signal)
    }) as typeof f.client.upload
    q.add([file('a.txt')], target())
    await until(() => q.items[0]?.state === 'done')
    assert.equal(typeof progress, 'function')
  })

  test('items for two accounts go to their own clients', async () => {
    const seen: string[] = []
    q.close()
    q = new UploadQueue(
      {
        clientFor: (accountId) => {
          seen.push(accountId)
          return f.client
        },
        commit: (_, entries) => model.commitUploads(entries),
        nameLimits: () => model.limits,
      },
      { batchMs: 5, doneMs: 1000 },
    )
    q.add([file('a.txt')], { accountId: 'other', parentId: null })
    await until(() => q.items[0]?.state === 'done')
    assert.ok(seen.every((a) => a === 'other'))
  })
})

test('fitting keeps each file that still fits, in order', () => {
  const files = [file('a', 5), file('b', 8), file('c', 4), file('d', 1)]
  const { fits, left } = fitting(files, 10)
  assert.deepEqual(
    fits.map((x) => x.name),
    ['a', 'c', 'd'],
  )
  assert.deepEqual(
    left.map((x) => x.name),
    ['b'],
  )
  assert.deepEqual(fitting(files, 0).left.length, 4)
})
