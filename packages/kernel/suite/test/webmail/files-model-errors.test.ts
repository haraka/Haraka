import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { JmapError } from '../../src/webmail/jmap/client.ts'
import { FilesModel, PAGE } from '../../src/webmail/state/files.ts'
import type { FileTree } from './support/files-fake.ts'
import { type Fixture, fixture } from './support/fixture.ts'

describe('FilesModel when things go wrong', () => {
  let f: Fixture
  let tree: FileTree
  let m: FilesModel
  let notes: { message: string; error: boolean; undo: (() => Promise<void>) | undefined }[]

  beforeEach(async () => {
    f = await fixture(1)
    tree = f.fake.account().files as FileTree
    notes = []
    m = new FilesModel(f.client, { notify: (message, error = false, undo) => notes.push({ message, error, undo }) })
    tree.add(null, 'a.txt', { data: 'a' })
    tree.add(null, 'b.txt', { data: 'b' })
    tree.folder('Dir')
    await m.start()
  })
  afterEach(() => f.close())

  const idOf = (name: string): string => [...tree.nodes.values()].find((n) => n.name === name)?.id as string
  const fail = (): void => {
    f.fake.failNext = 1
  }
  const lastNote = () => notes.at(-1)

  test('an account without a Trash: delete is refused for the caller to confirm; the Trash place is empty', async () => {
    tree.nodes.delete(tree.trash.id)
    const bare = new FilesModel(f.client)
    await bare.start()
    assert.equal(bare.state.trashId, null)
    assert.equal(bare.canTrash, false)
    assert.equal(await bare.trash([idOf('a.txt')]), false)
    await bare.show({ kind: 'trash' })
    assert.equal(bare.state.status, 'ready')
    assert.deepEqual(bare.state.path, [{ id: null, name: 'Trash', readable: true }])
    assert.equal(bare.state.list.total, 0)
    await bare.emptyTrash()
  })

  test('a failing first load is status error; a failing later page notifies and loads again on retry', async () => {
    fail()
    await m.show({ kind: 'folder', id: null })
    assert.equal(m.state.status, 'error')
    const big = tree.folder('Big')
    for (let i = 0; i < PAGE + 5; i++) tree.add(big.id, `f${i}`, { data: 'x' })
    await m.show({ kind: 'folder', id: big.id })
    fail()
    await m.ensureRange(PAGE, PAGE + 5)
    assert.equal(lastNote()?.error, true)
    assert.equal(m.row(PAGE), undefined)
    await m.ensureRange(PAGE, PAGE + 5)
    assert.ok(m.row(PAGE) !== undefined)
  })

  test('setFilter and setOptions that fail say so and leave the screen usable', async () => {
    fail()
    await m.setFilter('a')
    assert.equal(lastNote()?.error, true)
    await m.setOptions({ ascending: false })
    assert.equal(m.state.status, 'ready')
  })

  test('create, rename and createFolderIn return the failure as text', async () => {
    fail()
    const made = await m.createFolder('X')
    assert.match(made.ok ? '' : made.reason, /injected failure/)
    fail()
    const inside = await m.createFolderIn(null, 'Y')
    assert.match(inside.ok ? '' : inside.reason, /injected failure/)
    const id = idOf('a.txt')
    fail()
    const renamed = await m.rename(id, 'z.txt')
    assert.match(renamed.ok ? '' : renamed.reason, /injected failure/)
    assert.equal(m.nodes.get(id)?.name, 'a.txt')
    assert.equal((await m.rename(id, 'a.txt')).ok, true)
    assert.equal((await m.rename('Fnope', 'q')).ok, true)
  })

  test('undo of a rename renames back', async () => {
    const id = idOf('a.txt')
    await m.rename(id, 'z.txt')
    await m.undo()
    assert.equal(tree.nodes.get(id)?.name, 'a.txt')
    await m.undo()
  })

  test('a move, delete, copy or empty that fails notifies, and the rows come back', async () => {
    const id = idOf('a.txt')
    fail()
    await m.move([id], idOf('Dir'), 'Dir')
    assert.equal(lastNote()?.error, true)
    assert.ok(m.state.list.ids.includes(id) || m.nodes.get(id)?.parentId === null)
    assert.equal(tree.nodes.get(id)?.parentId, null)
    fail()
    await m.trash([id])
    assert.equal(lastNote()?.error, true)
    fail()
    await m.destroy([id])
    assert.equal(lastNote()?.error, true)
    assert.ok(tree.nodes.has(id))
    fail()
    await m.copy([id], idOf('Dir'), 'Dir')
    assert.equal(lastNote()?.error, true)
    tree.add(tree.trash.id, 'junk', { data: 'x' })
    fail()
    await m.emptyTrash()
    assert.equal(lastNote()?.error, true)
  })

  test('a refused delete of a folder the user may not delete says which', async () => {
    const dir = idOf('Dir')
    tree.restrict(dir, { mayDelete: false })
    await m.destroy([dir])
    assert.match(lastNote()?.message ?? '', /not deleted: You are not allowed/)
  })

  test('the cursor moves to the next row, else the previous, when its row leaves', async () => {
    const ids = m.state.list.ids as string[]
    const [, second, third] = ids
    m.setCursor(second as string)
    await m.trash([second as string])
    assert.equal(m.state.cursor, third)
    m.setCursor(third as string)
    await m.trash([third as string])
    assert.equal(m.state.cursor, ids[0])
  })

  test('replace with no Trash to use deletes the old item for good, in a move and in a copy', async () => {
    const dir = tree.folder('Target')
    tree.add(dir.id, 'a.txt', { data: 'old a' })
    tree.add(dir.id, 'b.txt', { data: 'old b' })
    tree.restrict(tree.trash.id, { mayAddChildren: false })
    const bare = new FilesModel(f.client, { notify: () => {} })
    await bare.start()
    await bare.show({ kind: 'folder', id: null })
    const oldA = [...tree.nodes.values()].find((n) => n.parentId === dir.id && n.name === 'a.txt')?.id as string
    const moving = bare.move([idOf('a.txt')], dir.id, 'Target')
    for (let i = 0; i < 200 && bare.state.conflict === null; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(bare.state.conflict?.toTrash, false)
    bare.resolveConflict('replace')
    await moving
    assert.ok(!tree.nodes.has(oldA))
    const oldB = [...tree.nodes.values()].find((n) => n.parentId === dir.id && n.name === 'b.txt')?.id as string
    const copying = bare.copy([idOf('b.txt')], dir.id, 'Target')
    for (let i = 0; i < 200 && bare.state.conflict === null; i++) await new Promise((r) => setTimeout(r, 5))
    bare.resolveConflict('replace')
    await copying
    assert.ok(!tree.nodes.has(oldB))
  })

  test('a replace the server refuses is reported once the batch is done', async () => {
    const dir = tree.folder('Target')
    const old = tree.add(dir.id, 'a.txt', { data: 'old' })
    tree.restrict(dir.id, { mayRename: false })
    const moving = m.move([idOf('a.txt')], dir.id, 'Target')
    for (let i = 0; i < 200 && m.state.conflict === null; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(m.state.conflict?.canReplace, true)
    m.resolveConflict('replace')
    await moving
    assert.equal(notes.at(-1)?.error, true)
    assert.ok(tree.nodes.has(old.id))
  })

  test('a diff that fails other than by "cannot calculate" reloads the list', async () => {
    const call = f.client.call.bind(f.client)
    f.client.call = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'FileNode/queryChanges') throw new JmapError('serverFail', 'broken')
      return call(method, args)
    }) as typeof f.client.call
    await m.createFolder('After')
    assert.ok(m.state.list.ids.some((id) => m.nodes.get(id as string)?.name === 'After'))
  })

  test('a push whose changes call fails notifies; an unknown node-change error is not swallowed by resync', async () => {
    const call = f.client.call.bind(f.client)
    f.client.call = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'FileNode/changes') throw new JmapError('serverFail', 'broken')
      return call(method, args)
    }) as typeof f.client.call
    await assert.rejects(m.resync(), /broken/)
    await m.applyChange({ '@type': 'StateChange', changed: { [f.client.accountId]: { FileNode: '9' } } })
    assert.equal(lastNote()?.message, 'broken')
  })

  test('a copy of something the user may not read says which item failed', async () => {
    const dir = tree.folder('Hidden')
    tree.restrict(dir.id, { mayRead: false })
    await m.show({ kind: 'folder', id: null })
    await m.copy([dir.id, idOf('a.txt')], null, 'My files', { duplicate: true })
    assert.match(
      lastNote()?.message ?? '',
      /Copied 1 of 2\. 1 not copied: You are not allowed to do that with “Hidden”/,
    )
    assert.equal(lastNote()?.error, false)
  })

  test('emptying a Trash that refuses some deletes reports them', async () => {
    tree.add(tree.trash.id, 'stuck', { data: 'x' })
    tree.restrict(tree.trash.id, { mayDelete: false })
    await m.emptyTrash()
    assert.match(lastNote()?.message ?? '', /1 item could not be deleted/)
  })

  test('the Undo of a toast undoes; moving a selected row out clears it from the selection', async () => {
    const id = idOf('a.txt')
    m.select('click', id)
    await m.move([id], idOf('Dir'), 'Dir')
    assert.equal(m.state.selected.size, 0)
    await notes.at(-1)?.undo?.()
    assert.equal(tree.nodes.get(id)?.parentId, null)
  })

  test('Shift+arrow from a cursor with no anchor starts the range at the cursor', async () => {
    const [first, second] = m.state.list.ids as string[]
    m.setCursor(first as string)
    await m.extendSelection(1)
    assert.deepEqual([...m.state.selected].sort(), [first, second].sort())
  })

  test('a clash whose answer fails is reported, and a model without a notifier does not break', async () => {
    const quiet = new FilesModel(f.client)
    await quiet.start()
    const dir = tree.folder('Target')
    tree.add(dir.id, 'a.txt', { data: 'old' })
    const moving = quiet.move([idOf('a.txt')], dir.id, 'Target')
    for (let i = 0; i < 200 && quiet.state.conflict === null; i++) await new Promise((r) => setTimeout(r, 5))
    const call = f.client.call.bind(f.client)
    f.client.call = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'FileNode/set') throw new JmapError('network', 'offline')
      return call(method, args)
    }) as typeof f.client.call
    quiet.resolveConflict('rename')
    await moving
    assert.equal(quiet.state.conflict, null)
  })

  test('an account that is no longer open to the user makes the screen gone, on show and on resync', async () => {
    const call = f.client.call.bind(f.client)
    let revoked = false
    f.client.call = (async (method: string, args?: Record<string, unknown>) => {
      if (revoked && method.startsWith('FileNode/')) throw new JmapError('accountNotFound', 'no account')
      return call(method, args)
    }) as typeof f.client.call
    await m.show({ kind: 'folder', id: idOf('Dir') })
    assert.equal(m.state.status, 'ready')
    revoked = true
    await m.resync()
    assert.equal(m.state.status, 'gone')
    await m.show({ kind: 'folder', id: idOf('Dir') })
    assert.equal(m.state.status, 'gone')
  })

  test('a shared account that is gone on the first load is gone, not a protocol error', async () => {
    const lost = new FilesModel(f.client.forAccount('no-such-account'))
    await lost.start()
    assert.equal(lost.state.status, 'gone')
    assert.equal(lost.state.error, null)
  })

  test('a refusal that arrives after the user has moved on does not mark the new screen gone', async () => {
    const call = f.client.call.bind(f.client)
    const gate = Promise.withResolvers<void>()
    f.client.call = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'FileNode/changes') {
        await gate.promise
        throw new JmapError('accountNotFound', 'no account')
      }
      return call(method, args)
    }) as typeof f.client.call
    const late = m.resync()
    await m.show({ kind: 'folder', id: idOf('Dir') })
    gate.resolve()
    await late
    assert.equal(m.state.status, 'ready')
  })

  test('renaming and being offline are plain state', () => {
    m.setRenaming('new-folder')
    assert.equal(m.state.renaming, 'new-folder')
    m.setOnline(false)
    assert.equal(m.state.online, false)
  })

  test('limits fall back to the defaults before the session has loaded', () => {
    const early = new FilesModel(f.client.forAccount('x'))
    assert.ok(early.limits.maxSizeFileNodeName > 0)
    const fresh = new FilesModel(
      new (f.client.constructor as new (o: { sessionUrl: string }) => typeof f.client)({ sessionUrl: 'http://x/s' }),
    )
    assert.equal(fresh.limits.maxSizeUpload, 0)
    assert.equal(fresh.available, false)
  })
})
