import assert from 'node:assert/strict'
import { afterEach, before, beforeEach, describe, test } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import '../../src/webmail/files.i18n.ts'
import { FilesModel } from '../../src/webmail/state/files.ts'
import type { FileTree } from './support/files-fake.ts'
import { type Fixture, fixture } from './support/fixture.ts'

const NB = '\u00a0'

before(async () => {
  assert.deepEqual(await loadCatalogs('fr-CA', ['webmail-files']), [])
})

describe('FilesModel text in French', () => {
  let f: Fixture
  let tree: FileTree
  let m: FilesModel
  let notes: { message: string; error: boolean }[]

  beforeEach(async () => {
    f = await fixture(1)
    tree = f.fake.account().files as FileTree
    notes = []
    m = new FilesModel(f.client, { notify: (message, error = false) => notes.push({ message, error }) })
    tree.add(null, 'a.txt', { data: 'a' })
    tree.add(null, 'b.txt', { data: 'b' })
    tree.folder('Dir')
  })
  afterEach(async () => {
    setLocale('en')
    await f.close()
  })

  const idOf = (name: string, parent: string | null = null): string =>
    [...tree.nodes.values()].find((n) => n.name === name && n.parentId === parent)?.id as string
  const last = () => notes.at(-1)?.message

  test('a move says what moved where; a partial one names the counts, then the first refusal', async () => {
    const locked = tree.folder('Locked')
    tree.restrict(locked.id, { mayRename: false })
    await m.start()
    setLocale('fr-CA')
    const dir = idOf('Dir')
    await m.move([idOf('a.txt')], dir, 'Dir')
    assert.equal(last(), `Élément «${NB}a.txt${NB}» déplacé vers «${NB}Dir${NB}»`)
    await m.move([locked.id, idOf('b.txt')], dir, 'Dir')
    assert.equal(
      last(),
      `Éléments déplacés vers «${NB}Dir${NB}»${NB}: 1 sur 2. Non déplacés${NB}: 1. Vous n’avez pas le droit de faire cela avec «${NB}Locked${NB}».`,
    )
    tree.add(null, 'c.txt', { data: 'c' })
    await m.resync()
    await m.move([idOf('c.txt'), idOf('a.txt', dir)], null, 'Mes fichiers')
    assert.equal(last(), `2 éléments déplacés vers «${NB}Mes fichiers${NB}»`)
  })

  test('delete, undo, restore and delete for good each have their own sentence', async () => {
    const dir = idOf('Dir')
    const a = tree.add(dir, 'a.txt', { data: 'a' }).id
    const b = tree.add(dir, 'b.txt', { data: 'b' }).id
    await m.start()
    await m.show({ kind: 'folder', id: dir })
    setLocale('fr-CA')
    assert.equal(await m.trash([a]), true)
    assert.equal(last(), `Élément «${NB}a.txt${NB}» mis à la corbeille`)
    await m.undo()
    assert.equal(last(), `Élément «${NB}a.txt${NB}» remis à sa place`)
    await m.trash([a, b])
    assert.equal(last(), '2 éléments mis à la corbeille')
    await m.show({ kind: 'trash' })
    await m.restore([a])
    assert.equal(last(), `Élément «${NB}a.txt${NB}» restauré`)
    await m.destroy([b])
    assert.equal(last(), `Élément «${NB}b.txt${NB}» supprimé définitivement`)
  })

  test('a restore that lands at the top level names the top level in the language on screen', async () => {
    const photos = tree.folder('Photos')
    const x = tree.add(photos.id, 'x.txt', { data: 'x' })
    await m.start()
    await m.show({ kind: 'folder', id: photos.id })
    await m.trash([x.id])
    tree.discard(photos.id)
    await m.show({ kind: 'trash' })
    setLocale('fr-CA')
    await m.restore([x.id])
    assert.equal(last(), `Élément «${NB}x.txt${NB}» restauré dans «${NB}Mes fichiers${NB}»`)
  })

  const copyWithOneClash = async (): Promise<void> => {
    tree.add(idOf('Dir'), 'b.txt', { data: 'old' })
    await m.start()
    const copying = m.copy([idOf('a.txt'), idOf('b.txt')], idOf('Dir'), 'Dir')
    for (let i = 0; i < 200 && m.state.conflict === null; i++) await new Promise((r) => setTimeout(r, 5))
    m.resolveConflict('skip')
    await copying
  }

  test('copying two items of which one clashes says "1 item", never "1 items"', async () => {
    await copyWithOneClash()
    assert.equal(notes[0]?.message, 'Copied 1 item to “Dir”')
  })

  test('the same copy in French agrees with the count, and a duplicate names the item', async () => {
    setLocale('fr-CA')
    await copyWithOneClash()
    assert.equal(notes[0]?.message, `1 élément copié vers «${NB}Dir${NB}»`)
    const photos = tree.folder('Photos').id
    await m.copy([idOf('a.txt'), idOf('Dir')], photos, 'Photos')
    assert.equal(last(), `2 éléments copiés vers «${NB}Photos${NB}»`)
    await m.copy([idOf('a.txt')], null, 'Mes fichiers', { duplicate: true })
    assert.equal(last(), `Élément «${NB}a.txt${NB}» copié`)
  })

  test('emptying a Trash that refuses some counts them with the right plural', async () => {
    tree.add(tree.trash.id, 'stuck', { data: 'x' })
    tree.restrict(tree.trash.id, { mayDelete: false })
    await m.start()
    await m.emptyTrash()
    assert.equal(last(), 'Trash emptied. 1 item could not be deleted.')
    tree.add(tree.trash.id, 'stuck 2', { data: 'x' })
    setLocale('fr-CA')
    await m.emptyTrash()
    assert.equal(last(), 'Corbeille vidée. 2 éléments n’ont pas pu être supprimés.')
  })

  test('the crumbs of the top level and the Trash follow the language, and the screen knows they are stale', async () => {
    await m.start()
    assert.equal(m.state.path[0]?.name, 'My files')
    assert.equal(m.languageChanged, false)
    setLocale('fr-CA')
    assert.equal(m.languageChanged, true)
    await m.show({ kind: 'folder', id: null })
    assert.equal(m.state.path[0]?.name, 'Mes fichiers')
    assert.equal(m.languageChanged, false)
    await m.show({ kind: 'trash' })
    assert.equal(m.state.path[0]?.name, 'Corbeille')
  })
})
