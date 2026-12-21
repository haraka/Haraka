import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import type { AccountId, BlobId } from 'haraka/core'
import type { FileNodeId, FilesError } from '#files'
import { createSqliteDriver, FrameReader, serveDriver } from '#store-sqlite'
import { ALICE, openWorld, ORIGIN } from '../../../../../conformance/files/kit.ts'
import { sqliteProcessFilesHarness } from '../../../../../conformance/files/sqlite-service.ts'

const missing = { id: 'f'.repeat(64) as BlobId, size: 3 }
const A = { onExists: 'fail', origin: ORIGIN, atomic: false } as const
const DAV = { ...A, origin: { ...ORIGIN, protocol: 'webdav' } } as const

/**
 * The store processes run their own clock, so these scenarios keep clear of time; the kit's time travel runs in
 * process (`files.test.ts`).
 */
it('sqlite store processes: files rows, errors and locks cross the socket intact', async () => {
  const w = await openWorld(sqliteProcessFilesHarness)
  try {
    const docs = await w.mkdir(w.root, 'Docs')
    const a = await w.file(docs, 'a.txt', 'hello')
    assert.equal(await w.text(a), 'hello')
    assert.deepEqual(await w.names(docs), ['a.txt'])
    assert.equal(typeof a.modseq, 'bigint')
    assert.equal(a.trashed, null)

    // one op fails by the engine (the name is taken), one is refused by the service before it runs
    const results = (
      await w.store.apply(
        [
          { op: 'create', parent: docs.id, name: 'A.TXT', blob: await w.blob('x') },
          { op: 'create', parent: docs.id, name: 'b.txt', blob: missing },
          { op: 'mkdir', parent: docs.id, name: 'Sub' },
        ],
        A,
      )
    ).results
    const [taken, gone, ok] = results
    assert.ok(taken && !taken.ok)
    assert.equal(taken.error.code, 'FILES_EXISTS')
    assert.equal(taken.error.existingId, a.id)
    assert.ok(gone && !gone.ok)
    assert.equal(gone.error.code, 'FILES_BLOB_MISSING')
    assert.ok(ok?.ok)

    // an atomic batch throws the first op's error with its fields
    const thrown = await w.store
      .apply([{ op: 'create', parent: docs.id, name: 'a.txt', blob: await w.blob('y') }], { ...A, atomic: true })
      .catch((err: FilesError) => err)
    assert.equal((thrown as FilesError).code, 'FILES_EXISTS')
    assert.equal((thrown as FilesError).existingId, a.id)

    // a lock in the way arrives with the lock row
    const held = await w.store.lock(
      { id: a.id },
      { principal: ORIGIN.principal as never, timeoutSeconds: 600, infinite: false, owner: '<owner/>' },
      DAV,
    )
    const blocked = await w.store
      .apply([{ op: 'set-content', id: a.id, blob: await w.blob('z') }], { ...DAV, atomic: true })
      .catch((err: FilesError) => err)
    assert.equal((blocked as FilesError).code, 'FILES_LOCKED')
    assert.equal((blocked as FilesError).lock?.token, held.lock.token)
    assert.equal((blocked as FilesError).lock?.owner, '<owner/>')

    // an unknown node is an unknown id
    assert.deepEqual(await w.store.get(['N-nope' as FileNodeId]), [])
    assert.deepEqual(await w.store.verify(), [])
  } finally {
    await w.close()
  }
})

it('sqlite store processes: rows survive a restart of the processes, and a deleted account is gone', async () => {
  const w = await openWorld(sqliteProcessFilesHarness)
  try {
    const docs = await w.mkdir(w.root, 'Docs')
    await w.file(docs, 'a.txt', 'hello')
    const token = await w.store.token()
    const driver = await w.inst.restart()
    const account = await driver.open(ALICE, false)
    assert.equal(await account.token(), token)
    assert.equal((await account.child(docs.id, 'a.txt'))?.name, 'a.txt')
    const seen: AccountId[] = []
    for await (const page of driver.accounts()) seen.push(...page)
    assert.deepEqual(seen, [ALICE])
    const referenced: BlobId[] = []
    for await (const page of account.blobs()) referenced.push(...page)
    assert.equal(referenced.length, 1)

    await driver.deleteAccount(ALICE)
    const again = await driver.open(ALICE, true)
    assert.deepEqual(await again.usage(), { bytes: 0, nodes: 0 })
    assert.equal(await again.child((await again.root()).id, 'Docs'), null)
    assert.ok((await again.token()) > token)
  } finally {
    await w.inst.destroy()
  }
})

it('sqlite store processes: only the listed files.* methods are served, and an unknown one touches nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-files-rpc-'))
  const socket = path.join(dir, 's.sock')
  const driver = createSqliteDriver({ dir })
  const server = await serveDriver(driver, socket)
  const ask = (json: string) =>
    new Promise<string>((resolve, reject) => {
      const c = net.connect(socket)
      const frames = new FrameReader()
      c.on('data', (chunk: Buffer) =>
        frames.push(chunk, (h) => {
          c.destroy()
          resolve(h)
        }),
      )
      c.once('error', reject)
      const head = Buffer.alloc(8)
      head.writeUInt32BE(Buffer.byteLength(json), 0)
      c.write(Buffer.concat([head, Buffer.from(json)]))
    })
  try {
    await driver.createAccount(ALICE, { mailboxes: [{ name: 'INBOX', specialUse: [] }] })
    const account = await driver.files.open(ALICE, true)
    const token = await account.token()
    assert.match(await ask(`{"id":1,"a":null,"m":"files.deleteAcount","p":["${ALICE}"]}`), /unknown RPC method/)
    assert.match(await ask(`{"id":2,"a":"${ALICE}","m":"files.reset","p":[]}`), /unknown RPC method/)
    assert.equal(await account.token(), token)
    assert.ok(await account.child((await account.root()).id, 'Trash'))
  } finally {
    await new Promise((r) => server.close(r))
    await driver.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
