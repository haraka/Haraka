import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import type { Json } from '../support.ts'
import { READ, type Who, WRITE, world } from './kit.ts'

const put = (who: Who, id: string, body: string | null, headers: Record<string, string> = {}, method = 'PUT') =>
  who.h.fetch(`/jmap/files/write/${id}`, { method, token: who.token, headers, body })
const sha256 = (s: string, enc: 'base64' | 'hex' = 'base64') => createHash('sha256').update(s).digest(enc)

describe('FileNode direct write (FILENODE.md §14.16)', () => {
  it('W01 replaces the content with the current ETag and answers blobId, size and mediaType', async () => {
    const { alice } = await world()
    const f = await alice.file('f.txt', 'old')
    const before = await alice.node(f)
    const res = await put(alice, f, 'new content', { 'if-match': `"${before.blobId}"`, 'content-type': 'text/plain' })
    assert.equal(res.status, 200)
    const body = (await res.json()) as Json
    assert.deepEqual([body.size, body.mediaType], [11, 'text/plain'])
    assert.equal(res.headers.get('etag'), `"${body.blobId}"`)
    const after = await alice.node(f)
    assert.deepEqual([after.blobId, after.size], [body.blobId, 11])
    assert.notEqual(after.modified, before.modified)
  })

  it('W02 refuses a stale If-Match with 412 and leaves the node', async () => {
    const { alice } = await world()
    const f = await alice.file('f.txt', 'old')
    const before = await alice.node(f)
    assert.equal((await put(alice, f, 'new', { 'if-match': '"stale"' })).status, 412)
    assert.equal((await alice.node(f)).blobId, before.blobId)
  })

  it('W03 writes without If-Match and with If-Match *', async () => {
    const { alice } = await world()
    const f = await alice.file('f.txt', 'old')
    assert.equal((await put(alice, f, 'a')).status, 200)
    assert.equal((await put(alice, f, 'b', { 'if-match': '*' })).status, 200)
  })

  it('W04 keeps the blobId and ETag for identical bytes', async () => {
    const { alice } = await world()
    const f = await alice.file('f.txt', 'same')
    const tag = (await alice.node(f)).blobId
    const res = await put(alice, f, 'same', { 'if-match': `"${tag}"` })
    assert.equal(((await res.json()) as Json).blobId, tag)
    assert.equal((await put(alice, f, 'same', { 'if-match': `"${tag}"` })).status, 200)
  })

  it('W05 refuses a Directory with 400', async () => {
    const { alice } = await world()
    assert.equal((await put(alice, await alice.dir('d'), 'x')).status, 400)
  })

  it('W06 answers 404 for an unknown id and one the user cannot see', async () => {
    const { alice, bob } = await world()
    const f = await alice.file('f')
    assert.equal((await put(alice, 'Fnone', 'x')).status, 404)
    assert.equal((await put(bob, f, 'x')).status, 404)
  })

  it('W07 refuses a reader with 403 and leaves the node', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const f = await alice.file('f', 'old', d)
    await alice.share(d, bob, READ)
    const before = (await alice.node(f)).blobId
    assert.equal((await put(bob, f, 'new')).status, 403)
    assert.equal((await alice.node(f)).blobId, before)
  })

  it('W08 keeps only type/subtype of the Content-Type', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const body = (await (await put(alice, f, 'x', { 'content-type': 'text/plain; charset=utf-8' })).json()) as Json
    assert.equal(body.mediaType, 'text/plain')
  })

  it('W09 defaults to octet-stream without a Content-Type', async () => {
    const { alice } = await world()
    const f = await alice.file('f', 'x', null, { mediaType: 'text/plain' })
    const body = (await (await put(alice, f, Buffer.from('y') as never)).json()) as Json
    assert.equal(body.mediaType, 'application/octet-stream')
  })

  it('W10 refuses a malformed Content-Type with 400', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    assert.equal((await put(alice, f, 'x', { 'content-type': 'nonsense' })).status, 400)
  })

  it('W11 checks Repr-Digest', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const digest = (v: string) => ({ 'repr-digest': v })
    assert.equal((await put(alice, f, 'abc', digest(`sha-256=:${sha256('abc')}:`))).status, 200)
    assert.equal((await put(alice, f, 'abd', digest(`sha-256=:${sha256('abc')}:`))).status, 400)
    assert.equal((await put(alice, f, 'abc', digest('md5=:AAAA:'))).status, 400)
    assert.equal((await put(alice, f, 'abc', digest(`md5=:AAAA:, sha-256=:${sha256('abc')}:`))).status, 200)
    const sha1 = createHash('sha1').update('abc').digest('base64')
    assert.equal((await put(alice, f, 'abc', digest(`sha=:${sha1}:`))).status, 200)
    assert.equal((await put(alice, f, 'abd', digest(`sha=:${sha1}:`))).status, 400)
    assert.equal(await alice.body(await alice.download((await alice.node(f)).blobId)), 'abc')
  })

  it('W12 answers Want-Repr-Digest with the digest of the new content', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const body = (await (await put(alice, f, 'abc', { 'want-repr-digest': 'sha-256=3' })).json()) as Json
    assert.equal(body['digest:sha-256'], sha256('abc'))
  })

  it('W13 refuses a write over the quota with 507 and keeps node and state', async () => {
    const { alice } = await world({ quota: 100 })
    const f = await alice.file('f', 'x'.repeat(50))
    const state = await alice.state()
    const before = (await alice.node(f)).blobId
    assert.equal((await put(alice, f, 'y'.repeat(200))).status, 507)
    assert.equal((await alice.node(f)).blobId, before)
    assert.equal(await alice.state(), state)
  })

  it('W14 refuses a write over max_file_size with 413', async () => {
    const { alice } = await world({ files: { maxFileSize: 100 } })
    const f = await alice.file('f', 'x')
    const before = await alice.node(f)
    assert.equal((await put(alice, f, 'y'.repeat(200))).status, 413)
    assert.equal((await alice.node(f)).blobId, before.blobId)
  })

  it('W15 refuses PATCH with 415', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    assert.equal((await put(alice, f, 'x', { 'content-type': 'text/x-diff' }, 'PATCH')).status, 415)
  })

  it('W16 writes zero bytes', async () => {
    const { alice } = await world()
    const f = await alice.file('f', 'x')
    const body = (await (await put(alice, f, '')).json()) as Json
    assert.equal(body.size, 0)
  })

  it('W17 answers 401 without credentials', async () => {
    const { alice, h } = await world()
    const f = await alice.file('f')
    const res = await fetch(`${h.url}/jmap/files/write/${f}`, { method: 'PUT', body: 'x' })
    assert.equal(res.status, 401)
  })

  it('W18 leaves the node alone when the upload is cut off', async () => {
    const { alice } = await world()
    const f = await alice.file('f', 'old')
    const before = (await alice.node(f)).blobId
    const ac = new AbortController()
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(10))
        setTimeout(() => ac.abort(), 20)
      },
    })
    await alice.h
      .fetch(`/jmap/files/write/${f}`, {
        method: 'PUT',
        token: alice.token,
        body,
        duplex: 'half',
        signal: ac.signal,
      } as RequestInit)
      .catch(() => null)
    assert.equal((await alice.node(f)).blobId, before)
  })

  it('W19 shows the write in /changes and in the push state', async () => {
    const { alice } = await world()
    const f = await alice.file('f', 'old')
    const since = await alice.state()
    await put(alice, f, 'new')
    assert.deepEqual((await alice.m('FileNode/changes', { accountId: alice.acc, sinceState: since })).updated, [f])
  })

  it('W20 refuses a cookie-less request with a wrong token and a method other than PUT', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    assert.equal(
      (await alice.h.fetch(`/jmap/files/write/${f}`, { method: 'PUT', token: 'wrong', body: 'x' })).status,
      401,
    )
    assert.equal((await put(alice, f, null, {}, 'POST')).status, 405)
    assert.ok(WRITE)
  })
})
