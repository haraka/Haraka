import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { JmapError } from '../../src/webmail/jmap/client.ts'
import type { FileNode } from '../../src/webmail/jmap/types.ts'
import { FilesModel, PAGE } from '../../src/webmail/state/files.ts'
import type { FileTree } from './support/files-fake.ts'
import { type Fixture, fixture } from './support/fixture.ts'

interface Note {
  readonly message: string
  readonly error: boolean
  readonly undo: (() => Promise<void>) | undefined
}

const names = (m: FilesModel): (string | undefined)[] =>
  m.state.list.ids.map((id) => (id === undefined ? undefined : m.nodes.get(id)?.name))

describe('FilesModel', () => {
  let f: Fixture
  let tree: FileTree
  let m: FilesModel
  let notes: Note[]

  const open = async (opts: Parameters<typeof fixture>[1] = {}) => {
    f = await fixture(1, opts)
    tree = f.fake.account().files as FileTree
    notes = []
    m = new FilesModel(f.client, { notify: (message, error = false, undo) => notes.push({ message, error, undo }) })
  }

  beforeEach(async () => {
    await open()
    const projects = tree.folder('Projects')
    tree.add(projects.id, 'report.pdf', { data: 'pdf bytes', type: 'application/pdf' })
    tree.add(projects.id, 'notes.txt', { data: 'hello', type: 'text/plain' })
    tree.folder('Projects/2026')
    tree.add(null, 'readme.md', { data: '# hi', type: 'text/markdown' })
    tree.folder('Photos')
  })
  afterEach(() => f.close())

  const idOf = (name: string, parent: string | null = null): string =>
    [...tree.nodes.values()].find((n) => n.name === name && n.parentId === parent)?.id as string

  test('start loads the Trash id, the quota and the first page of My files, folders first', async () => {
    await m.start()
    const s = m.state
    assert.equal(s.status, 'ready')
    assert.equal(s.trashId, tree.trash.id)
    assert.deepEqual(names(m), ['Photos', 'Projects', 'readme.md'])
    assert.equal(s.list.total, 3)
    assert.deepEqual(s.path, [{ id: null, name: 'My files', readable: true }])
    assert.ok(s.quota !== null && s.quota.limit === 2 ** 30)
  })

  test('start is a no-op once started, and an error shows as status error', async () => {
    await m.start()
    await m.start()
    assert.equal(m.state.status, 'ready')
    const broken = new FilesModel(f.client)
    f.fake.failNext = 1
    await broken.start()
    assert.equal(broken.state.status, 'error')
    assert.match(broken.state.error ?? '', /injected failure/)
  })

  test('folders sort before files for every sort and direction', async () => {
    await m.start()
    for (const sort of ['name', 'modified', 'size', 'kind', 'created'] as const)
      for (const ascending of [true, false]) {
        await m.setOptions({ sort, ascending })
        const kinds = m.state.list.ids.map((id) => m.nodes.get(id as string)?.['@type'])
        assert.deepEqual(kinds, ['Directory', 'Directory', 'File'], `${sort} ${ascending}`)
      }
    await m.setOptions({ sort: 'name', ascending: false })
    assert.deepEqual(names(m), ['Projects', 'Photos', 'readme.md'])
  })

  test('show(folder) loads the path and the rights; the Trash has its own crumb', async () => {
    await m.start()
    await m.show({ kind: 'folder', id: idOf('2026', idOf('Projects')) })
    assert.deepEqual(
      m.state.path.map((c) => c.name),
      ['My files', 'Projects', '2026'],
    )
    assert.equal(m.state.folder?.mayAddChildren, true)
    await m.show({ kind: 'trash' })
    assert.deepEqual(
      m.state.path.map((c) => c.name),
      ['Trash'],
    )
    assert.equal(m.state.list.total, 0)
  })

  test('a folder that does not exist is gone, without saying why', async () => {
    await m.start()
    await m.show({ kind: 'folder', id: 'Fnope' })
    assert.equal(m.state.status, 'gone')
  })

  test('paging: a folder of 250 loads by page, and a response for a left folder is dropped', async () => {
    const big = tree.folder('Big')
    for (let i = 0; i < 250; i++) tree.add(big.id, `f${String(i).padStart(3, '0')}.txt`, { data: 'x' })
    await m.start()
    await m.show({ kind: 'folder', id: big.id })
    assert.equal(m.state.list.total, 250)
    assert.equal(m.state.list.ids.filter(Boolean).length, PAGE)
    assert.equal(m.row(PAGE), undefined)
    await m.ensureRange(PAGE, 250)
    assert.equal(m.state.list.ids.filter(Boolean).length, 250)
    const late = m.ensureRange(0, 0)
    await m.show({ kind: 'folder', id: null })
    await late
    assert.equal(m.state.list.total, 4)
  })

  test('the filter narrows by name and clears when the folder changes', async () => {
    await m.start()
    await m.show({ kind: 'folder', id: idOf('Projects') })
    await m.setFilter('NOTES')
    assert.deepEqual(names(m), ['notes.txt'])
    await m.show({ kind: 'folder', id: idOf('Projects') })
    assert.equal(m.state.options.filter, '')
    assert.equal(m.state.list.total, 3)
  })

  test('createFolder adds the row and selects it; a taken name returns text and adds nothing', async () => {
    await m.start()
    const ok = await m.createFolder('Docs')
    assert.equal(ok.ok, true)
    assert.deepEqual(names(m), ['Docs', 'Photos', 'Projects', 'readme.md'])
    assert.deepEqual([...m.state.selected], [ok.ok ? ok.id : ''])
    const taken = await m.createFolder('photos')
    assert.equal(taken.ok, false)
    assert.match(taken.ok ? '' : taken.reason, /already exists here/)
    assert.equal(m.state.list.total, 4)
    const bad = await m.createFolder('a:b')
    assert.match(bad.ok ? '' : bad.reason, /cannot contain “:”/)
  })

  test('rename is optimistic and a taken name leaves the old one', async () => {
    await m.start()
    const id = idOf('readme.md')
    const wait = m.rename(id, 'README.txt')
    assert.equal(m.nodes.get(id)?.name, 'README.txt')
    assert.equal((await wait).ok, true)
    assert.deepEqual(names(m), ['Photos', 'Projects', 'README.txt'])
    const clash = await m.rename(id, 'projects')
    assert.equal(clash.ok, false)
    assert.equal(m.nodes.get(id)?.name, 'README.txt')
    assert.equal(m.state.canUndo, true)
  })

  test('move removes the rows at once, undo puts them back; the server refuses a move into the folder itself', async () => {
    await m.start()
    const id = idOf('readme.md')
    const photos = idOf('Photos')
    const wait = m.move([id], photos, 'Photos')
    assert.deepEqual(names(m), ['Photos', 'Projects'])
    await wait
    assert.equal(notes.at(-1)?.message, 'Moved “readme.md” to “Photos”')
    assert.equal(tree.nodes.get(id)?.parentId, photos)
    await m.undo()
    assert.equal(tree.nodes.get(id)?.parentId, null)
    assert.deepEqual(names(m), ['Photos', 'Projects', 'readme.md'])
    await m.move([photos], photos, 'Photos')
    assert.equal(notes.at(-1)?.error, true)
    assert.match(notes.at(-1)?.message ?? '', /cannot go there/)
    assert.equal(tree.nodes.get(photos)?.parentId, null)
  })

  test('a partly refused batch reverts only the refused rows', async () => {
    await m.start()
    const readme = idOf('readme.md')
    const photos = idOf('Photos')
    const projects = idOf('Projects')
    tree.restrict(projects, { mayRename: false })
    await m.move([readme, projects], photos, 'Photos')
    assert.equal(tree.nodes.get(readme)?.parentId, photos)
    assert.equal(tree.nodes.get(projects)?.parentId, null)
    assert.match(notes.at(-1)?.message ?? '', /^Moved 1 of 2 to “Photos”\. 1 not moved: You are not allowed/)
    assert.deepEqual(names(m), ['Photos', 'Projects'])
    assert.equal(m.nodes.get(projects)?.parentId, null)
  })

  test('move conflict: keep both renames, replace sends the old node to Trash, skip changes nothing', async () => {
    const photos = idOf('Photos')
    tree.add(photos, 'readme.md', { data: 'old' })
    tree.add(null, 'a.txt', { data: 'a' })
    tree.add(photos, 'a.txt', { data: 'old a' })
    tree.add(null, 'b.txt', { data: 'b' })
    tree.add(photos, 'b.txt', { data: 'old b' })
    await m.start()
    const run = async (name: string, choice: 'rename' | 'replace' | 'skip') => {
      const moving = m.move([idOf(name)], photos, 'Photos')
      for (let i = 0; i < 200 && m.state.conflict === null; i++) await new Promise((r) => setTimeout(r, 5))
      assert.equal(m.state.conflict?.name, name)
      assert.equal(m.state.conflict?.toTrash, true)
      m.resolveConflict(choice)
      await moving
    }
    await run('readme.md', 'rename')
    assert.deepEqual(
      [...tree.nodes.values()]
        .filter((n) => n.parentId === photos && n.name.startsWith('readme'))
        .map((n) => n.name)
        .sort(),
      ['readme (2).md', 'readme.md'],
    )
    const aOld = idOf('a.txt', photos)
    await run('a.txt', 'replace')
    assert.equal(tree.nodes.get(aOld)?.parentId, tree.trash.id)
    assert.equal(tree.nodes.get(aOld)?.trashedFrom?.parentId, photos)
    assert.equal(idOf('a.txt', null), undefined)
    const bTop = idOf('b.txt')
    await run('b.txt', 'skip')
    assert.equal(tree.nodes.get(bTop)?.parentId, null)
    assert.equal(m.state.conflict, null)
  })

  test('"do this for all" settles the rest of the batch with one choice', async () => {
    const photos = idOf('Photos')
    for (const n of ['x1', 'x2', 'x3']) {
      tree.add(null, n, { data: n })
      tree.add(photos, n, { data: `old ${n}` })
    }
    await m.start()
    const moving = m.move(
      ['x1', 'x2', 'x3'].map((n) => idOf(n)),
      photos,
      'Photos',
    )
    for (let i = 0; i < 200 && m.state.conflict === null; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(m.state.conflict?.remaining, 2)
    m.resolveConflict('rename', true)
    await moving
    assert.deepEqual(
      [...tree.nodes.values()]
        .filter((n) => n.parentId === photos)
        .map((n) => n.name)
        .sort(),
      ['x1', 'x1 (2)', 'x2', 'x2 (2)', 'x3', 'x3 (2)'],
    )
  })

  test('cancelling a conflict leaves the rest alone', async () => {
    const photos = idOf('Photos')
    tree.add(photos, 'readme.md', { data: 'old' })
    await m.start()
    const moving = m.move([idOf('readme.md')], photos, 'Photos')
    for (let i = 0; i < 200 && m.state.conflict === null; i++) await new Promise((r) => setTimeout(r, 5))
    m.resolveConflict('cancel')
    await moving
    assert.equal(tree.nodes.get(idOf('readme.md'))?.parentId, null)
  })

  test('trash moves to Trash with onExists rename; restore goes back to the original parent; undo restores', async () => {
    await m.start()
    const id = idOf('report.pdf', idOf('Projects'))
    await m.show({ kind: 'folder', id: idOf('Projects') })
    assert.equal(await m.trash([id]), true)
    assert.equal(notes.at(-1)?.message, 'Deleted “report.pdf”')
    assert.equal(tree.nodes.get(id)?.parentId, tree.trash.id)
    assert.ok(!names(m).includes('report.pdf'))
    await m.undo()
    assert.equal(tree.nodes.get(id)?.parentId, idOf('Projects'))
    await m.trash([id])
    await m.show({ kind: 'trash' })
    assert.deepEqual(names(m), ['report.pdf'])
    await m.restore([id])
    assert.equal(tree.nodes.get(id)?.parentId, idOf('Projects'))
    assert.equal(notes.at(-1)?.message, 'Restored “report.pdf”')
    assert.equal(m.state.list.total, 0)
  })

  test('two items of one name trash without a clash; restore to a folder that is gone goes to the top level and says so', async () => {
    await m.start()
    const a = idOf('notes.txt', idOf('Projects'))
    const other = tree.add(idOf('Photos'), 'notes.txt', { data: 'o' })
    await m.show({ kind: 'folder', id: idOf('Projects') })
    await m.trash([a])
    await m.show({ kind: 'folder', id: idOf('Photos') })
    await m.trash([other.id])
    const inTrash = [...tree.nodes.values()]
      .filter((n) => n.parentId === tree.trash.id)
      .map((n) => n.name)
      .sort()
    assert.deepEqual(inTrash, ['notes (2).txt', 'notes.txt'])
    tree.discard(idOf('Photos'))
    await m.show({ kind: 'trash' })
    await m.restore([other.id])
    assert.equal(tree.nodes.get(other.id)?.parentId, null)
    assert.equal(tree.nodes.get(other.id)?.name, 'notes.txt')
    assert.match(notes.at(-1)?.message ?? '', /^Restored “notes\.txt” to My files$/)
  })

  test('with no Trash to use trash does nothing and says so; destroy deletes for good', async () => {
    await m.start()
    tree.restrict(tree.trash.id, { mayAddChildren: false })
    await m.resync().catch(() => {})
    const noTrash = new FilesModel(f.client, { notify: () => {} })
    await noTrash.start()
    const id = idOf('readme.md')
    assert.equal(noTrash.canTrash, false)
    assert.equal(await noTrash.trash([id]), false)
    assert.ok(tree.nodes.has(id))
    await noTrash.destroy([id])
    assert.ok(!tree.nodes.has(id))
  })

  test('emptyTrash destroys in chunks of maxObjectsInSet and reloads the quota', async () => {
    await f.close()
    await open({ maxObjectsInSet: 5 })
    for (let i = 0; i < 12; i++) tree.add(tree.trash.id, `t${i}.bin`, { data: 'x'.repeat(100) })
    await m.start()
    await m.show({ kind: 'trash' })
    assert.equal(m.state.list.total, 12)
    const before = m.state.quota?.used
    await m.emptyTrash()
    assert.equal([...tree.nodes.values()].filter((n) => n.parentId === tree.trash.id).length, 0)
    assert.equal(m.state.list.total, 0)
    assert.equal(notes.at(-1)?.message, 'Trash emptied')
    await m.loadQuota()
    assert.equal((before ?? 0) - (m.state.quota?.used ?? 0), 1200)
  })

  test('copy copies a file and a folder tree; duplicate keeps the name unique', async () => {
    await m.start()
    const projects = idOf('Projects')
    const photos = idOf('Photos')
    await m.copy([projects, idOf('readme.md')], photos, 'Photos')
    assert.equal(notes.at(-1)?.message, 'Copied 2 items to “Photos”')
    const copied = [...tree.nodes.values()].filter((n) => n.parentId === photos)
    assert.deepEqual(copied.map((n) => n.name).sort(), ['Projects', 'readme.md'])
    const copiedProjects = copied.find((n) => n.name === 'Projects') as { id: string }
    assert.deepEqual(
      [...tree.nodes.values()]
        .filter((n) => n.parentId === copiedProjects.id)
        .map((n) => n.name)
        .sort(),
      ['2026', 'notes.txt', 'report.pdf'],
    )
    await m.duplicate([idOf('readme.md')])
    assert.deepEqual(names(m), ['Photos', 'Projects', 'readme (2).md', 'readme.md'])
  })

  test('copy into a folder that holds the name asks, and replace sends the old one to Trash', async () => {
    await m.start()
    const photos = idOf('Photos')
    const old = tree.add(photos, 'readme.md', { data: 'old' })
    const copying = m.copy([idOf('readme.md')], photos, 'Photos')
    for (let i = 0; i < 200 && m.state.conflict === null; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(m.state.conflict?.existing?.id, old.id)
    m.resolveConflict('replace')
    await copying
    assert.equal(tree.nodes.get(old.id)?.parentId, tree.trash.id)
    assert.equal([...tree.nodes.values()].filter((n) => n.parentId === photos && n.name === 'readme.md').length, 1)
  })

  test('quota: the FileNode quota; "Mail and files" when the pool is shared; separate files quota; none without', async () => {
    await m.start()
    assert.equal(m.state.quota?.shared, true)
    await f.close()
    await open({ files: { pool: 'separate', limit: 5000 } })
    tree.add(null, 'a', { data: 'x'.repeat(1000) })
    await m.start()
    assert.deepEqual(m.state.quota, { used: 1000, limit: 5000, shared: false })
    await f.close()
    await open({ quota: false })
    await m.start()
    assert.equal(m.state.quota, null)
  })

  test('applyChange refreshes the list on a FileNode change and the meter on Quota; other types are ignored', async () => {
    await m.start()
    const id = f.client.accountId
    tree.add(null, 'pushed.txt', { data: 'p' })
    await m.applyChange({ '@type': 'StateChange', changed: { [id]: { Mailbox: '9' } } })
    assert.equal(m.state.list.total, 3)
    await m.applyChange({ '@type': 'StateChange', changed: { other: { FileNode: '9' } } })
    assert.equal(m.state.list.total, 3)
    await m.applyChange({ '@type': 'StateChange', changed: { [id]: { FileNode: '9', Quota: '9' } } })
    assert.equal(m.state.list.total, 4)
    assert.ok((m.state.quota?.used ?? 0) > 0)
  })

  test('resync refreshes the list, the path names and the quota for changes made while no push arrived', async () => {
    await m.start()
    const sub = idOf('2026', idOf('Projects'))
    await m.show({ kind: 'folder', id: sub })
    const used = m.state.quota?.used ?? 0
    tree.add(sub, 'late.txt', { data: 'x'.repeat(500) })
    tree.patch(idOf('Projects'), { name: 'Work' })
    await m.resync()
    assert.deepEqual(names(m), ['late.txt'])
    assert.deepEqual(
      m.state.path.map((c) => c.name),
      ['My files', 'Work', '2026'],
    )
    assert.equal((m.state.quota?.used ?? 0) - used, 500)
  })

  test('resync falls back to a reload when the server cannot calculate changes', async () => {
    await m.start()
    tree.add(null, 'late.txt', { data: 'x' })
    const call = f.client.call.bind(f.client)
    let refused = 0
    f.client.call = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'FileNode/changes' || method === 'FileNode/queryChanges') {
        refused++
        throw new JmapError('cannotCalculateChanges', 'no')
      }
      return call(method, args)
    }) as typeof f.client.call
    await m.resync()
    assert.ok(refused >= 1)
    assert.deepEqual(names(m), ['Photos', 'Projects', 'late.txt', 'readme.md'])
  })

  test('resync marks the screen gone when the open folder was deleted, and brings it back when it returns', async () => {
    await m.start()
    const photos = idOf('Photos')
    await m.show({ kind: 'folder', id: photos })
    const saved = tree.nodes.get(photos)
    tree.discard(photos)
    await m.resync()
    assert.equal(m.state.status, 'gone')
    tree.nodes.set(photos, saved as NonNullable<typeof saved>)
    tree.patch(photos, {})
    await m.resync()
    assert.equal(m.state.status, 'ready')
  })

  test('a resync that is still waiting for the changes does not put its folder back after the user went to the Trash', async () => {
    await m.start()
    await m.show({ kind: 'folder', id: idOf('Photos') })
    const call = f.client.call.bind(f.client)
    const gate = Promise.withResolvers<void>()
    f.client.call = (async (method: string, args?: Record<string, unknown>) => {
      if (method === 'FileNode/changes') await gate.promise
      return call(method, args)
    }) as typeof f.client.call
    const late = m.resync()
    await m.show({ kind: 'trash' })
    gate.resolve()
    await late
    assert.deepEqual(
      m.state.path.map((c) => c.name),
      ['Trash'],
    )
  })

  test('resync re-finds the Trash id and refreshes the node in the details pane', async () => {
    await m.start()
    const id = idOf('readme.md')
    await m.openDetails(id)
    tree.patch(id, { name: 'RENAMED.md' })
    await m.resync()
    assert.equal(m.nodes.get(id)?.name, 'RENAMED.md')
  })

  test('in a restricted folder: rights come from myRights, a path-only folder has null dates, new items are refused', async () => {
    const shared = tree.folder('Shared')
    tree.add(shared.id, 'in.txt', { data: 'x' })
    tree.restrict(shared.id, { mayAddChildren: false, mayRename: false, mayDelete: false })
    tree.restrict(idOf('Photos'), { mayRead: false })
    await m.start()
    await m.show({ kind: 'folder', id: shared.id })
    assert.equal(m.state.folder?.mayAddChildren, false)
    const made = await m.createFolder('nope')
    assert.match(made.ok ? '' : made.reason, /not allowed/)
    const gone = await m.rename(idOf('in.txt', shared.id), 'out.txt')
    assert.equal(gone.ok, false)
    await m.show({ kind: 'folder', id: null })
    assert.equal(m.nodes.get(idOf('Photos'))?.created, null)
    assert.equal(m.nodes.get(idOf('Photos'))?.myRights?.mayRead, false)
  })

  test('selection: range, toggle, extend and select-all behave as the mail list', async () => {
    await m.start()
    assert.equal(m.state.list.total, 3)
    const [a, b, c] = m.state.list.ids as string[]
    m.select('click', a as string)
    m.select('range', c as string)
    assert.deepEqual([...m.state.selected].sort(), [a, b, c].sort())
    m.select('toggle', b as string)
    assert.deepEqual([...m.state.selected].sort(), [a, c].sort())
    m.clearSelection()
    m.setCursor(a as string)
    await m.moveCursor(1)
    assert.equal(m.state.cursor, b)
    await m.extendSelection(1)
    assert.ok(m.state.selected.has(c as string))
    m.selectAll()
    assert.equal(m.state.selected.size, 3)
    assert.deepEqual(m.targets().sort(), [a, b, c].sort())
    m.clearSelection()
    assert.deepEqual(m.targets(), [c])
  })

  test('listFolders lists the subfolders (never the Trash) with the path, and createFolderIn adds one without selecting it', async () => {
    await m.start()
    const top = await m.listFolders(null)
    assert.deepEqual(
      top.folders.map((x) => x.name),
      ['Photos', 'Projects'],
    )
    assert.deepEqual(top.path, [{ id: null, name: 'My files', readable: true }])
    assert.equal(top.rights, null)
    const inProjects = await m.listFolders(idOf('Projects'))
    assert.deepEqual(
      inProjects.folders.map((x) => x.name),
      ['2026'],
    )
    assert.deepEqual(
      inProjects.path.map((c) => c.name),
      ['My files', 'Projects'],
    )
    const made = await m.createFolderIn(idOf('Projects'), 'Archive')
    assert.equal(made.ok, true)
    assert.equal(m.state.selected.size, 0)
    assert.deepEqual(
      (await m.listFolders(idOf('Projects'))).folders.map((x) => x.name),
      ['2026', 'Archive'],
    )
    assert.equal((await m.createFolderIn(null, 'photos')).ok, false)
    assert.equal((await m.createFolderIn(null, 'a/b')).ok, false)
  })

  test('limits read the account capability and the core limits; downloadUrl asks for a neutral type', async () => {
    await m.start()
    assert.equal(m.limits.maxSizeFileNodeName, 255)
    assert.equal(m.limits.maxSizeUpload, 50_000_000)
    const file = m.nodes.get(idOf('readme.md')) as FileNode
    const url = m.downloadUrl(file) as string
    assert.match(url, /\/readme\.md\?type=application%2Foctet-stream$/)
    assert.equal(m.downloadUrl({ ...file, blobId: null }), null)
  })

  test('shared overview shows nothing here; available follows the capability', async () => {
    await m.start()
    assert.equal(m.available, true)
    await m.show({ kind: 'shared' })
    assert.equal(m.state.status, 'ready')
    assert.equal(m.state.list.total, 0)
    const g = await fixture(1, { files: false })
    try {
      assert.equal(new FilesModel(g.client).available, false)
    } finally {
      await g.close()
    }
  })

  test('a deep link to a node opens the details pane', async () => {
    await m.start()
    const id = idOf('readme.md')
    await m.show({ kind: 'folder', id: null }, id)
    assert.equal(m.state.details, id)
    assert.equal(m.nodes.get(id)?.name, 'readme.md')
  })
})
