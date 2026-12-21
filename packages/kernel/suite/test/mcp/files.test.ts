import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, PrincipalId } from 'haraka/core'
import type { Principal } from '#auth'
import { type JmapPrincipal, jmapPrincipalId, principalFromDirectory, principalIdOf } from '#jmap'
import { filesTools } from '../../src/mcp/jmap/files.ts'
import { ALICE, call, caller, limited, type World, world } from './support.ts'

const DAY = 86_400_000
const alice = principalFromDirectory(ALICE) as JmapPrincipal
const BOB: Principal = {
  id: 'p-bob' as PrincipalId,
  kind: 'individual',
  name: 'bob@example.com',
  tenant: null,
  account: 'acc-bob' as AccountId,
  emails: ['bob@example.com'],
  disabled: false,
}
const READ = ['files:read']
const WRITE = ['files:write']
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z')

// biome-ignore lint/suspicious/noExplicitAny: tests walk JSON freely
type Json = Record<string, any>

/** One JMAP FileNode/Blob call as the owner, outside the tools: the way a test makes the state it needs. */
async function jmap(w: World, who: JmapPrincipal, calls: [string, Json, string][]): Promise<Record<string, Json>> {
  const res = await w.jmap.call(who, {
    using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:filenode', 'urn:ietf:params:jmap:blob'],
    methodCalls: calls.map(([name, args, id]) => [name, { accountId: who.accountId, ...args }, id]),
  })
  const out: Record<string, Json> = {}
  for (const [name, args, id] of res.methodResponses) {
    assert.notEqual(name, 'error', JSON.stringify(args))
    out[id] = args as Json
  }
  return out
}

/** A file made directly, with the times a test chooses. */
async function put(
  w: World,
  name: string,
  data: { 'data:asText'?: string; 'data:asBase64'?: string },
  extra: Json = {},
  who = alice,
): Promise<string> {
  const r = await jmap(w, who, [
    ['Blob/upload', { create: { b: { data: [data] } } }, 'u'],
    ['FileNode/set', { create: { f: { '@type': 'File', parentId: null, name, blobId: '#b', ...extra } } }, 's'],
  ])
  assert.ok(r.s?.created?.f, JSON.stringify(r.s))
  return r.s.created.f.id as string
}

async function folder(w: World, name: string, extra: Json = {}, who = alice): Promise<string> {
  const r = await jmap(w, who, [
    ['FileNode/set', { create: { d: { '@type': 'Directory', parentId: null, name, ...extra } } }, 's'],
  ])
  return r.s?.created?.d.id as string
}

const names = (r: Awaited<ReturnType<typeof call>>) =>
  (r.structuredContent.items as { name: string }[]).map((i) => i.name)

describe('files tools', () => {
  let w: World
  before(async () => {
    w = await world({ files: true })
  })
  after(() => w.close())
  const server = () => w.server(filesTools(w.jmap))
  const rw = caller([...READ, ...WRITE])

  it('writes, lists, reads and trashes a text file, and shows Trash only when asked', async () => {
    const s = server()
    const made = await call(s, rw, 'files_write', { name: 'notes.txt', text: 'first line\nsecond' })
    assert.equal(made.isError, false, made.content[0]?.text)
    const id = made.structuredContent.created.id as string
    assert.equal(made.structuredContent.contentTrust, 'untrusted')
    assert.equal(made.structuredContent.created.name, 'notes.txt')

    const list = await call(s, rw, 'files_list')
    assert.equal(list.structuredContent.contentTrust, 'untrusted')
    assert.ok(names(list).includes('notes.txt'))
    const entry = list.structuredContent.items.find((i: { name: string }) => i.name === 'notes.txt')
    assert.equal(entry.type, 'file')
    assert.equal(entry.size, 17)
    assert.equal(entry.mediaType, 'text/plain')

    const read = await call(s, rw, 'files_read', { id })
    assert.equal(read.structuredContent.content, 'first line\nsecond')
    assert.equal(read.structuredContent.truncated, false)

    const trashed = await call(s, rw, 'files_trash', { ids: [id] })
    assert.deepEqual(trashed.structuredContent, { trashed: [id] })
    assert.ok(!names(await call(s, rw, 'files_list')).includes('notes.txt'))
    assert.ok(names(await call(s, rw, 'files_list', { trash: true })).includes('notes.txt'))
    const again = await call(s, rw, 'files_trash', { ids: [id] })
    assert.deepEqual(again.structuredContent, { trashed: [], notTrashed: { [id]: 'already in Trash' } })
  })

  it('lists a folder by name with its path, matches names, and pages', async () => {
    const s = server()
    const docs = await folder(w, 'Docs')
    for (const n of ['b.md', 'a.md', 'c.txt'])
      assert.equal((await call(s, rw, 'files_write', { name: n, text: n, parentId: docs })).isError, false)
    const all = await call(s, rw, 'files_list', { folderId: docs })
    assert.deepEqual(names(all), ['a.md', 'b.md', 'c.txt'])
    assert.equal(all.structuredContent.total, 3)
    assert.deepEqual(names(await call(s, rw, 'files_list', { folderId: docs, nameMatch: '*.md' })), ['a.md', 'b.md'])
    const page = await call(s, rw, 'files_list', { folderId: docs, limit: 1, position: 1 })
    assert.deepEqual(names(page), ['b.md'])
    assert.equal(page.structuredContent.total, 3)
    const top = await call(s, rw, 'files_list')
    assert.equal(top.structuredContent.items.find((i: { name: string }) => i.name === 'Docs').type, 'folder')

    const first = all.structuredContent.items[0].id
    const got = await call(s, rw, 'files_get', { id: first })
    assert.equal(got.structuredContent.path, 'Docs/a.md')
    assert.equal(got.structuredContent.type, 'file')
    const dir = await call(s, rw, 'files_get', { id: docs })
    assert.equal(dir.structuredContent.type, 'folder')
    assert.equal(dir.structuredContent.path, 'Docs')
  })

  it('refuses a name that is taken, replaces it only with overwrite, and keeps the old file in Trash', async () => {
    const s = server()
    const first = await call(s, rw, 'files_write', { name: 'plan.txt', text: 'v1' })
    const taken = await call(s, rw, 'files_write', { name: 'plan.txt', text: 'v2' })
    assert.equal(taken.isError, true)
    assert.match(taken.content[0]?.text ?? '', /alreadyExists/)
    const clash = await call(s, rw, 'files_write', { name: 'PLAN.txt', text: 'v2' })
    assert.match(clash.content[0]?.text ?? '', /alreadyExists/)

    const over = await call(s, rw, 'files_write', { name: 'plan.txt', text: 'v2', overwrite: true })
    assert.equal(over.isError, false, over.content[0]?.text)
    const id = over.structuredContent.created.id
    assert.notEqual(id, first.structuredContent.created.id)
    assert.equal((await call(s, rw, 'files_read', { id })).structuredContent.content, 'v2')
    // the old content is in Trash, restorable
    const trashList = await call(s, rw, 'files_list', { trash: true })
    const old = trashList.structuredContent.items.find(
      (i: { id: string }) => i.id === first.structuredContent.created.id,
    )
    assert.ok(old, 'the replaced file is in Trash')
    assert.equal((await call(s, rw, 'files_read', { id: old.id })).structuredContent.content, 'v1')

    const dir = await folder(w, 'plan-dir')
    const folderClash = await call(s, rw, 'files_write', { name: 'plan-dir', text: 'x', overwrite: true })
    assert.equal(folderClash.isError, true)
    assert.match(folderClash.content[0]?.text ?? '', /alreadyExists/)
    assert.ok(dir)
  })

  it('reads text up to the size limit, marks the cut, and withholds binary files', async () => {
    const s = server()
    const long = await put(w, 'long.txt', { 'data:asText': 'x'.repeat(5000) })
    const cut = await call(s, rw, 'files_read', { id: long })
    assert.equal(cut.structuredContent.content.length, 2000)
    assert.equal(cut.structuredContent.truncated, true)

    // a multi-byte character that straddles the end of the fetched octets does not make the text binary
    const wide = await put(w, 'wide.txt', { 'data:asText': '€'.repeat(3000) })
    const wideRead = await call(s, rw, 'files_read', { id: wide })
    assert.equal(wideRead.structuredContent.content, '€'.repeat(2000))
    assert.equal(wideRead.structuredContent.truncated, true)

    const bin = await put(w, 'logo.png', {
      'data:asBase64': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]).toString('base64'),
    })
    const png = await call(s, rw, 'files_read', { id: bin })
    assert.equal(png.isError, false)
    assert.equal(png.structuredContent.contentOmitted, 'binary')
    assert.equal(png.structuredContent.content, undefined)
    assert.equal(png.structuredContent.name, 'logo.png')

    const nul = await put(w, 'data.txt', { 'data:asText': 'a\u0000b' })
    assert.equal((await call(s, rw, 'files_read', { id: nul })).structuredContent.contentOmitted, 'binary')

    const empty = await put(w, 'empty.txt', { 'data:asText': '' })
    assert.equal((await call(s, rw, 'files_read', { id: empty })).structuredContent.content, '')

    const dir = await folder(w, 'a-folder')
    const asFolder = await call(s, rw, 'files_read', { id: dir })
    assert.equal(asFolder.isError, true)
    assert.match(asFolder.content[0]?.text ?? '', /folder/)
  })

  it('refuses text over the limit and names the server refuses', async () => {
    const s = server()
    const big = await call(s, rw, 'files_write', { name: 'big.txt', text: 'y'.repeat(2001) })
    assert.equal(big.isError, true)
    assert.match(big.content[0]?.text ?? '', /2000 characters/)
    const bad = await call(s, rw, 'files_write', { name: 'a:b.txt', text: 'z' })
    assert.equal(bad.isError, true)
    assert.match(bad.content[0]?.text ?? '', /invalidProperties/)
    const missing = await call(s, rw, 'files_write', { name: 'orphan.txt', text: 'z', parentId: 'no-such-folder' })
    assert.equal(missing.isError, true)
  })

  it('answers an unknown id the same way for every tool that takes one', async () => {
    const s = server()
    for (const [tool, args] of [
      ['files_get', { id: 'nope' }],
      ['files_read', { id: 'nope' }],
    ] as const) {
      const r = await call(s, rw, tool, args)
      assert.equal(r.isError, true)
      assert.equal(r.content[0]?.text, 'nope: notFound')
    }
    const t = await call(s, rw, 'files_trash', { ids: ['nope'] })
    assert.deepEqual(t.structuredContent, { trashed: [], notTrashed: { nope: 'notFound' } })
  })

  it('shows tools by scope: files:write brings files:read', async () => {
    const s = server()
    const tools = async (who: ReturnType<typeof caller>) => {
      const res = (await s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, who)) as unknown as {
        result: { tools: { name: string }[] }
      }
      return res.result.tools.map((t) => t.name).sort()
    }
    assert.deepEqual(await tools(caller(READ)), ['files_get', 'files_list', 'files_read'])
    assert.deepEqual(await tools(caller(WRITE)), [
      'files_get',
      'files_list',
      'files_read',
      'files_trash',
      'files_write',
    ])
    assert.deepEqual(await tools(caller(['mail:read'])), [])
  })
})

describe('files tools with a history limit', () => {
  let w: World
  const ids: Record<string, string> = {}
  const last30 = limited([...READ, ...WRITE], 30)
  const everything = caller([...READ, ...WRITE])
  const server = () => w.server(filesTools(w.jmap))
  const ago = (days: number) => iso(Date.now() - days * DAY)

  before(async () => {
    w = await world({ files: true })
    ids.old = await put(w, 'old.txt', { 'data:asText': 'old' }, { created: ago(100), modified: ago(100) })
    ids.recent = await put(w, 'recent.txt', { 'data:asText': 'recent' })
    ids.touched = await put(w, 'touched.txt', { 'data:asText': 'touched' }, { created: ago(100), modified: ago(2) })
    ids.edge = await put(w, 'edge.txt', { 'data:asText': 'edge' }, { created: ago(29), modified: ago(29) })
    ids.past = await put(w, 'past.txt', { 'data:asText': 'past' }, { created: ago(31), modified: ago(31) })
    ids.dir = await folder(w, 'Archive', { created: ago(300), modified: ago(300) })
    ids.inDir = await put(
      w,
      'inside.txt',
      { 'data:asText': 'inside' },
      { parentId: ids.dir, created: ago(200), modified: ago(200) },
    )
  })
  after(() => w.close())

  it('lists files added or changed inside the window, and every folder by name', async () => {
    const s = server()
    assert.deepEqual(names(await call(s, everything, 'files_list')).sort(), [
      'Archive',
      'edge.txt',
      'old.txt',
      'past.txt',
      'recent.txt',
      'touched.txt',
    ])
    const r = await call(s, last30, 'files_list')
    assert.deepEqual(names(r).sort(), ['Archive', 'edge.txt', 'recent.txt', 'touched.txt'])
    assert.equal(r.structuredContent.total, 4)
    assert.match(r.structuredContent.historyLimit, /last 30 days/)
    assert.equal((await call(s, everything, 'files_list')).structuredContent.historyLimit, undefined)
    const inFolder = await call(s, last30, 'files_list', { folderId: ids.dir })
    assert.deepEqual(names(inFolder), [])
    assert.equal(inFolder.structuredContent.total, 0)
  })

  it('answers about a file outside the window as it does about an unknown id', async () => {
    const s = server()
    const shape = (r: Awaited<ReturnType<typeof call>>, id: string) =>
      JSON.parse(JSON.stringify(r).replaceAll(id, '<id>')) as unknown
    for (const [tool, args] of [
      ['files_get', (id: string) => ({ id })],
      ['files_read', (id: string) => ({ id })],
      ['files_trash', (id: string) => ({ ids: [id] })],
    ] as const) {
      const old = await call(s, last30, tool, args(ids.old as string))
      const none = await call(s, last30, tool, args('no-such-id'))
      assert.deepEqual(shape(old, ids.old as string), shape(none, 'no-such-id'), tool)
    }
    // nothing was moved
    assert.ok(names(await call(s, everything, 'files_list')).includes('old.txt'))
    assert.equal((await call(s, last30, 'files_get', { id: ids.touched })).isError, false)
    assert.equal((await call(s, last30, 'files_read', { id: ids.edge })).structuredContent.content, 'edge')
  })

  it('does not replace a file the window hides, and will not trash a folder', async () => {
    const s = server()
    const over = await call(s, last30, 'files_write', { name: 'old.txt', text: 'new', overwrite: true })
    assert.equal(over.isError, true)
    assert.match(over.content[0]?.text ?? '', /alreadyExists/)
    assert.equal((await call(s, everything, 'files_read', { id: ids.old })).structuredContent.content, 'old')
    const folderTrash = await call(s, last30, 'files_trash', { ids: [ids.dir] })
    assert.equal(folderTrash.structuredContent.trashed.length, 0)
    assert.match(folderTrash.structuredContent.notTrashed[ids.dir as string], /history limit/)
    const ok = await call(s, everything, 'files_trash', { ids: [ids.dir] })
    assert.deepEqual(ok.structuredContent, { trashed: [ids.dir] })
  })

  it('names the window in the tool descriptions of a limited connection only', async () => {
    const s = server()
    const list = async (who: ReturnType<typeof caller>) => {
      const res = (await s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, who)) as unknown as {
        result: { tools: { name: string; description: string }[] }
      }
      return new Map(res.result.tools.map((t) => [t.name, t.description]))
    }
    for (const [, d] of await list(last30)) assert.match(d, /last 30 days only/)
    for (const [, d] of await list(everything)) assert.doesNotMatch(d, /last 30 days/)
  })
})

describe('files tools in a shared folder', () => {
  let w: World
  before(async () => {
    w = await world({ files: true })
    w.directory.register(principalFromDirectory(BOB) as JmapPrincipal)
  })
  after(() => w.close())

  it("lets a sharee write and trash in the owner's account: the trashed file goes to the owner's Trash", async () => {
    const bob = principalFromDirectory(BOB) as JmapPrincipal
    const shared = await folder(w, 'Team', {
      shareWith: {
        [jmapPrincipalId(principalIdOf(bob))]: {
          mayRead: true,
          mayAddChildren: true,
          mayRename: true,
          mayDelete: true,
          mayModifyContent: true,
        },
      },
    })
    const s = w.server(filesTools(w.jmap))
    const asBob = caller([...READ, ...WRITE], BOB)
    const account = ALICE.account as string
    const made = await call(s, asBob, 'files_write', { account, parentId: shared, name: 'from-bob.txt', text: 'hi' })
    assert.equal(made.isError, false, made.content[0]?.text)
    const id = made.structuredContent.created.id
    assert.deepEqual(names(await call(s, asBob, 'files_list', { account, folderId: shared })), ['from-bob.txt'])
    const over = await call(s, asBob, 'files_write', {
      account,
      parentId: shared,
      name: 'from-bob.txt',
      text: 'v2',
      overwrite: true,
    })
    assert.equal(over.isError, false, over.content[0]?.text)
    const trashed = await call(s, asBob, 'files_trash', { account, ids: [over.structuredContent.created.id] })
    assert.deepEqual(trashed.structuredContent, { trashed: [over.structuredContent.created.id] })
    assert.deepEqual(names(await call(s, asBob, 'files_list', { account, folderId: shared })), [])
    const ownersTrash = await call(s, caller(READ), 'files_list', { trash: true })
    assert.ok(names(ownersTrash).includes('from-bob.txt'))
    assert.ok(id)
    const noTrash = await call(s, asBob, 'files_list', { account, trash: true })
    assert.equal(noTrash.isError, true)
  })

  it('does not read a file in a folder where the caller may only add', async () => {
    const bob = principalFromDirectory(BOB) as JmapPrincipal
    const dropbox = await folder(w, 'Dropbox', {
      shareWith: { [jmapPrincipalId(principalIdOf(bob))]: { mayAddChildren: true } },
    })
    const secret = await put(w, 'secret.txt', { 'data:asText': 'secret' }, { parentId: dropbox })
    const s = w.server(filesTools(w.jmap))
    const asBob = caller(READ, BOB)
    const read = await call(s, asBob, 'files_read', { account: ALICE.account as string, id: secret })
    assert.equal(read.isError, true)
    assert.match(read.content[0]?.text ?? '', /no permission/)
    assert.ok(!JSON.stringify(read).includes('secret"'))
  })
})

describe('files tools on a server without file storage', () => {
  let w: World
  before(async () => {
    w = await world()
  })
  after(() => w.close())

  it('answers with the server error rather than empty lists', async () => {
    const r = await call(w.server(filesTools(w.jmap)), caller(READ), 'files_list')
    assert.equal(r.isError, true)
    assert.ok((r.content[0]?.text ?? '') !== '')
  })
})
