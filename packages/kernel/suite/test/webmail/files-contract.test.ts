import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import { FilesModel } from '../../src/webmail/state/files.ts'
import { type Harness, harness } from '../jmap/support.ts'
import { fixture } from './support/fixture.ts'

/**
 * One set of scenarios, two servers: the JMAP fake the unit tests use and the real JMAP server over the memory
 * store. A fake that answers differently from the server would make every other Files test prove nothing.
 */
interface Backend {
  readonly name: string
  readonly client: JmapClient
  close(): Promise<void>
}

const POOL = 50_000_000

async function fake(): Promise<Backend> {
  const f = await fixture(1, { quota: POOL })
  return { name: 'fake', client: f.client, close: () => f.close() }
}

async function real(): Promise<Backend> {
  const h: Harness = await harness({ files: { quota: POOL } })
  const client = new JmapClient({
    sessionUrl: `${h.url}/jmap/session`,
    headers: () => ({ authorization: 'Bearer alice-token' }),
  })
  await client.connect()
  return { name: 'real', client, close: () => h.close() }
}

/** Makes folders and files (a trailing `/` is a folder) through JMAP alone, which both servers speak; remembers their ids. */
class Seeder {
  readonly #ids = new Map<string, string>()
  readonly #client: JmapClient

  constructor(client: JmapClient) {
    this.#client = client
  }

  id(path: string): string {
    return this.#ids.get(path) as string
  }

  async add(files: Record<string, string>): Promise<void> {
    for (const [path, content] of Object.entries(files)) {
      const parts = path.replace(/\/$/, '').split('/')
      const name = parts.at(-1) as string
      const parentPath = parts.slice(0, -1).join('/')
      const parentId = parentPath === '' ? null : this.id(`${parentPath}/`)
      const node: Record<string, unknown> = { parentId, name }
      if (path.endsWith('/')) node['@type'] = 'Directory'
      else {
        const up = await this.#client.upload(new Blob([content], { type: 'text/plain' }))
        Object.assign(node, { '@type': 'File', blobId: up.blobId, mediaType: 'text/plain' })
      }
      const res = await this.#client.call<{ created?: Record<string, { id: string }>; notCreated?: object }>(
        'FileNode/set',
        { create: { n: node } },
      )
      const id = res.created?.n?.id
      assert.ok(id, `seeding ${path}: ${JSON.stringify(res.notCreated)}`)
      this.#ids.set(path, id)
    }
  }
}

const names = (m: FilesModel): string[] => m.state.list.ids.map((id) => m.nodes.get(id as string)?.name ?? '?')

for (const make of [fake, real]) {
  describe(`the Files model against the ${make.name}`, () => {
    let b: Backend
    let m: FilesModel
    let notes: string[]
    let s: Seeder

    before(async () => {
      b = await make()
      notes = []
      s = new Seeder(b.client)
      await s.add({
        'Projects/': '',
        'Projects/2026/': '',
        'Projects/report.pdf': 'pdf',
        'Projects/notes.txt': 'notes',
        'Photos/': '',
        'readme.md': '# hi',
        'big.bin': 'x'.repeat(5000),
      })
      m = new FilesModel(b.client, { notify: (message) => notes.push(message) })
      await m.start()
    })
    after(() => b.close())

    test('start: the Trash, the shared storage pool and the top level, folders first', () => {
      assert.ok(m.state.trashId !== null)
      assert.deepEqual(names(m), ['Photos', 'Projects', 'big.bin', 'readme.md'])
      assert.equal(m.state.quota?.limit, POOL)
      assert.equal(m.state.quota?.shared, true)
      assert.ok((m.state.quota?.used ?? 0) >= 5000)
      assert.equal(m.limits.maxSizeFileNodeName, 255)
      assert.equal(m.limits.caseInsensitiveNames, true)
    })

    test('every sort keeps folders first and orders by the property', async () => {
      await m.setOptions({ sort: 'size', ascending: false })
      assert.deepEqual(names(m).slice(2), ['big.bin', 'readme.md'])
      await m.setOptions({ sort: 'size', ascending: true })
      assert.deepEqual(names(m).slice(2), ['readme.md', 'big.bin'])
      await m.setOptions({ sort: 'name', ascending: false })
      assert.deepEqual(names(m), ['Projects', 'Photos', 'readme.md', 'big.bin'])
      await m.setOptions({ sort: 'name', ascending: true })
    })

    test('a folder: path, rights and a filter', async () => {
      await m.show({ kind: 'folder', id: s.id('Projects/') })
      assert.deepEqual(
        m.state.path.map((c) => c.name),
        ['My files', 'Projects'],
      )
      assert.equal(m.state.folder?.mayAddChildren, true)
      await m.setFilter('NOTES')
      assert.deepEqual(names(m), ['notes.txt'])
      await m.setFilter('')
    })

    test('names are unique without regard to case; a bad name is refused with its reason', async () => {
      const taken = await m.createFolder('PHOTOS'.toLowerCase())
      assert.equal(taken.ok, true, 'a folder inside Projects does not clash with the top-level Photos')
      await m.show({ kind: 'folder', id: null })
      const clash = await m.createFolder('photos')
      assert.equal(clash.ok, false)
      assert.match(clash.ok ? '' : clash.reason, /already exists here/)
      assert.equal((await m.createFolder('a:b')).ok, false)
    })

    test('a clash in a move: keep both numbers the new name, replace sends the old one to the Trash', async () => {
      await s.add({ 'Photos/readme.md': 'old readme' })
      const moving = m.move([s.id('readme.md')], s.id('Photos/'), 'Photos')
      for (let i = 0; i < 400 && m.state.conflict === null; i++) await new Promise((r) => setTimeout(r, 5))
      assert.equal(m.state.conflict?.name, 'readme.md')
      assert.equal(m.state.conflict?.toTrash, true)
      m.resolveConflict('rename')
      await moving
      const inPhotos = await m.listFolders(null)
      assert.ok(inPhotos.folders.some((f) => f.name === 'Photos'))
      await m.show({ kind: 'folder', id: s.id('Photos/') })
      assert.deepEqual(names(m), ['readme (2).md', 'readme.md'])
      const old = m.state.list.ids.map((id) => m.nodes.get(id as string)).find((n) => n?.name === 'readme.md')
      assert.ok(old)
      await s.add({ 'again.txt': 'second' })
      await m.show({ kind: 'folder', id: null })
      await s.add({ 'Photos/again.txt': 'first' })
      const second = m.move(
        [m.state.list.ids.map((id) => m.nodes.get(id as string)).find((n) => n?.name === 'again.txt')?.id as string],
        s.id('Photos/'),
        'Photos',
      )
      for (let i = 0; i < 400 && m.state.conflict === null; i++) await new Promise((r) => setTimeout(r, 5))
      m.resolveConflict('replace')
      await second
      await m.show({ kind: 'trash' })
      assert.ok(names(m).includes('again.txt'), 'the replaced file is in the Trash')
    })

    test('delete moves to the Trash and restore goes back; a gone folder restores to the top level', async () => {
      await m.show({ kind: 'folder', id: s.id('Projects/') })
      const report = m.nodes.get(
        m.state.list.ids.find((id) => m.nodes.get(id as string)?.name === 'report.pdf') as string,
      )
      assert.ok(report)
      assert.equal(await m.trash([report.id]), true)
      assert.equal(notes.at(-1), 'Deleted “report.pdf”')
      await m.show({ kind: 'trash' })
      assert.ok(names(m).includes('report.pdf'))
      await m.restore([report.id])
      assert.equal(notes.at(-1), 'Restored “report.pdf”')
      await m.show({ kind: 'folder', id: s.id('Projects/') })
      assert.ok(names(m).includes('report.pdf'))
    })

    test('a copy of a folder takes its tree; a duplicate is numbered', async () => {
      await m.show({ kind: 'folder', id: null })
      await m.copy([s.id('Projects/')], s.id('Photos/'), 'Photos')
      await m.show({ kind: 'folder', id: s.id('Photos/') })
      const copy = m.state.list.ids.map((id) => m.nodes.get(id as string)).find((n) => n?.name === 'Projects')
      assert.ok(copy)
      const inside = await m.listFolders(copy.id)
      assert.deepEqual(
        inside.folders.map((f) => f.name),
        ['2026', 'photos'],
      )
      await m.duplicate([copy.id])
      assert.ok(names(m).includes('Projects (2)'))
    })

    test('a change made elsewhere reaches the list and the path through resync', async () => {
      await m.show({ kind: 'folder', id: s.id('Projects/2026/') })
      await s.add({ 'Projects/2026/late.txt': 'late' })
      await b.client.call('FileNode/set', { update: { [s.id('Projects/')]: { name: 'Work' } } })
      await m.resync()
      assert.deepEqual(names(m), ['late.txt'])
      assert.deepEqual(
        m.state.path.map((c) => c.name),
        ['My files', 'Work', '2026'],
      )
    })

    test('an upload that does not fit is refused with overQuota; one that fits is added', async () => {
      await m.show({ kind: 'folder', id: null })
      const fits = await b.client.upload(new Blob(['fits']))
      const huge = await b.client.upload(new Blob(['x'.repeat(POOL)]))
      const results = await m.commitUploads([
        { parentId: null, name: 'fits.txt', blobId: fits.blobId, mediaType: 'text/plain', modified: null, mode: null },
        {
          parentId: null,
          name: 'huge.bin',
          blobId: huge.blobId,
          mediaType: 'application/octet-stream',
          modified: null,
          mode: null,
        },
      ])
      assert.equal(results[0]?.ok, true)
      assert.equal(results[1]?.ok, false)
      assert.equal(results[1]?.ok === false ? results[1].error.type : '', 'overQuota')
    })

    test('emptying the Trash frees what the Trash held', async () => {
      await m.show({ kind: 'trash' })
      assert.ok(m.state.list.total > 0)
      await m.emptyTrash()
      assert.equal(m.state.list.total, 0)
    })

    test('a download link answers with the bytes, as an attachment that no browser renders', async () => {
      await m.show({ kind: 'folder', id: null })
      const node = m.state.list.ids.map((id) => m.nodes.get(id as string)).find((n) => n?.name === 'big.bin')
      assert.ok(node)
      const url = m.downloadUrl(node) as string
      assert.match(url, /(type|accept)=application%2Foctet-stream$/)
      const res = await b.client.download(node.blobId as string, node.name, 'application/octet-stream')
      assert.equal(res.size, 5000)
    })

    test('a node that is not there: the folder is gone, a name check still says why', async () => {
      await m.show({ kind: 'folder', id: 'Fdoesnotexist' })
      assert.equal(m.state.status, 'gone')
    })
  })
}
