import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type Json, message } from '../support.ts'
import { READ, WRITE, type Who, world } from './kit.ts'

const post = (
  who: Who,
  body: string | Uint8Array | null,
  account: string = who.acc,
  type = 'application/octet-stream',
) =>
  who.h.fetch(`/jmap/upload/${account}/`, { method: 'POST', token: who.token, headers: { 'content-type': type }, body })

describe('FileNode blobs, upload and download (FILENODE.md §14.15)', () => {
  it('B01 refuses an upload over max_file_size and stores nothing', async () => {
    const { alice } = await world({ limits: { maxSizeBlob: 100 }, files: { maxFileSize: 1000 } })
    const res = await post(alice, 'x'.repeat(1001))
    assert.equal(res.status, 413)
    assert.equal(((await res.json()) as Json).limit, 'maxSizeUpload')
  })

  it('B02 takes an upload above the mail limit for a File but not for an attachment', async () => {
    const { alice } = await world({ limits: { maxSizeBlob: 100 }, files: { maxFileSize: 100_000 } })
    const blobId = await alice.upload('x'.repeat(5000))
    const id = await alice.make({ '@type': 'File', parentId: null, name: 'big', blobId })
    assert.equal((await alice.node(id)).size, 5000)
    const using = [...alice.h.jmap.capabilities]
    const [mailbox] = await alice.h.call([['Mailbox/get', { accountId: alice.acc, ids: null }, 'm']], {
      token: alice.token,
      using,
    })
    const inbox = mailbox?.[1].list[0].id
    const [made] = await alice.h.call(
      [
        [
          'Email/set',
          {
            accountId: alice.acc,
            create: {
              e: {
                mailboxIds: { [inbox]: true },
                from: [{ email: 'a@example.com' }],
                subject: 's',
                bodyStructure: {
                  type: 'multipart/mixed',
                  subParts: [
                    { partId: 't', type: 'text/plain' },
                    { blobId, type: 'application/octet-stream', disposition: 'attachment', name: 'x' },
                  ],
                },
                bodyValues: { t: { value: 'hi' } },
              },
            },
          },
          'e',
        ],
      ],
      { token: alice.token, using },
    )
    assert.equal(made?.[1].notCreated?.e.type, 'tooLarge')
  })

  it('B03 refuses a Content-Length over the cap before the body', async () => {
    const { alice } = await world({ limits: { maxSizeBlob: 100 }, files: { maxFileSize: 1000 } })
    const res = await post(alice, 'x'.repeat(2000))
    assert.equal(res.status, 413)
  })

  it('B04 registers no blob for an upload the client aborted', async () => {
    const { alice, h } = await world()
    const before = h.blobCount()
    const ac = new AbortController()
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(10))
        setTimeout(() => ac.abort(), 20)
      },
    })
    await alice.h
      .fetch(`/jmap/upload/${alice.acc}/`, {
        method: 'POST',
        token: alice.token,
        body,
        duplex: 'half',
        signal: ac.signal,
      } as RequestInit)
      .catch(() => null)
    assert.equal(h.blobCount(), before)
  })

  it('B05 refuses the fifth concurrent upload of one user', async () => {
    const { alice } = await world({ limits: { maxConcurrentUpload: 4 } })
    const slow = () => {
      let release = () => {}
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(1))
        },
        async pull(c) {
          await new Promise<void>((r) => {
            release = r
          })
          c.close()
        },
      })
      return { body, release: () => release() }
    }
    const open = Array.from({ length: 4 }, slow)
    const pending = open.map((s) =>
      alice.h.fetch(`/jmap/upload/${alice.acc}/`, {
        method: 'POST',
        token: alice.token,
        body: s.body,
        duplex: 'half',
      } as RequestInit),
    )
    await new Promise((r) => setTimeout(r, 100))
    const fifth = await post(alice, 'x')
    assert.equal(fifth.status, 400)
    assert.equal(((await fifth.json()) as Json).limit, 'maxConcurrentUpload')
    for (const s of open) s.release()
    await Promise.all(pending)
  })

  it('B06 lets a user upload into an account only with mayAddChildren somewhere', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    await alice.share(d, bob, READ)
    assert.equal((await post(bob, 'x', alice.acc)).status, 404)
    await alice.share(d, bob, { mayRead: true, mayAddChildren: true })
    assert.equal((await post(bob, 'x', alice.acc)).status, 201)
  })

  it('B07 answers an upload to an account without mail with the usual four members', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    await alice.share(d, bob, WRITE)
    const body = (await (await post(bob, 'abc', alice.acc, 'text/plain')).json()) as Json
    assert.deepEqual(Object.keys(body).toSorted(), ['accountId', 'blobId', 'size', 'type'])
    assert.deepEqual([body.accountId, body.size, body.type], [alice.acc, 3, 'text/plain'])
  })

  it('B08 lets only the uploader reference an upload', async () => {
    const { alice, bob, carol } = await world()
    const blobId = await bob.upload('x')
    for (const who of [alice, carol]) {
      const r = await who.set({ create: { n: { '@type': 'File', parentId: null, name: 'f', blobId } } })
      assert.equal(r.notCreated.n.type, 'blobNotFound')
    }
  })

  it('B09 keeps an upload referenceable after the account was dropped from memory', async () => {
    const { alice } = await world({ server: { accountIdleMs: 10 } })
    const blobId = await alice.upload('x')
    await new Promise((r) => setTimeout(r, 200))
    const r = await alice.set({ create: { n: { '@type': 'File', parentId: null, name: 'f', blobId } } })
    assert.ok(r.created.n, JSON.stringify(r))
  })

  it('B10 keeps an unreferenced upload through a GC pass within its lifetime', async () => {
    const clock = { now: Date.parse('2026-12-21T00:00:00Z') }
    const { alice, h } = await world({ now: () => clock.now })
    const blobId = await alice.upload('kept')
    clock.now += 2 * 3_600_000
    await h.gc()
    const r = await alice.set({ create: { n: { '@type': 'File', parentId: null, name: 'f', blobId } } })
    assert.ok(r.created.n)
  })

  it('B11 collects an unreferenced blob after its lifetime', async () => {
    const clock = { now: Date.parse('2026-12-21T00:00:00Z') }
    const { alice, h } = await world({ now: () => clock.now })
    const blobId = await alice.upload('gone soon')
    clock.now += 3 * 86_400_000
    await h.gc()
    assert.equal(await h.hasBlob(blobId), false)
  })

  it('B12 keeps a referenced blob and removes it after its File was destroyed and the grace passed', async () => {
    const clock = { now: Date.parse('2026-12-21T00:00:00Z') }
    const { alice, h } = await world({ now: () => clock.now })
    const f = await alice.file('f', 'referenced')
    const blobId = (await alice.node(f)).blobId
    clock.now += 3 * 86_400_000
    await h.gc()
    assert.equal(await h.hasBlob(blobId), true)
    await alice.set({ destroy: [f] })
    // the rows of a destroyed node count as references until the sweep removes them
    await h.gc()
    assert.equal(await h.hasBlob(blobId), true)
    await h.sweepFiles(alice.principal.accountId)
    await h.gc()
    assert.equal(await h.hasBlob(blobId), false)
  })

  it('B13 keeps the bytes of the other File with the same content', async () => {
    const { alice, h } = await world()
    const a = await alice.file('a', 'twin')
    const b = await alice.file('b', 'twin')
    await alice.set({ destroy: [a] })
    await h.gc()
    assert.equal(await alice.body(await alice.download((await alice.node(b)).blobId)), 'twin')
  })

  it('B14 refuses uploads over max_pending_upload', async () => {
    const { alice } = await world({ files: { maxPendingUpload: 100 } })
    assert.equal((await post(alice, 'x'.repeat(60))).status, 201)
    const res = await post(alice, 'x'.repeat(60))
    assert.equal(res.status, 413)
    assert.equal(((await res.json()) as Json).limit, 'maxPendingUpload')
  })

  it('B15 serves a File blob with the shared download headers', async () => {
    const { alice } = await world()
    const f = await alice.file('r\u00e9sum\u00e9.txt', 'hello', null, { mediaType: 'text/plain' })
    const blobId = (await alice.node(f)).blobId
    const res = await alice.download(blobId, 'r\u00e9sum\u00e9.txt')
    assert.match(
      res.headers.get('content-disposition') ?? '',
      /^attachment; filename=".*"; filename\*=UTF-8''r%C3%A9sum%C3%A9\.txt$/,
    )
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox")
    assert.equal(res.headers.get('etag'), `"${blobId}"`)
    assert.equal(res.headers.get('accept-ranges'), 'bytes')
    assert.match(res.headers.get('cache-control') ?? '', /immutable/)
  })

  it('B16 serves a script type as octet-stream', async () => {
    const { alice } = await world()
    const blobId = (await alice.node(await alice.file('a.js', 'alert(1)'))).blobId
    const res = await alice.download(blobId, 'a.js?accept=text/javascript')
    assert.equal(res.headers.get('content-type'), 'application/octet-stream')
  })

  it('B17 answers byte ranges with 206', async () => {
    const { alice } = await world()
    const blobId = (await alice.node(await alice.file('d.bin', '0123456789'))).blobId
    for (const [range, body, header] of [
      ['bytes=0-3', '0123', 'bytes 0-3/10'],
      ['bytes=5-', '56789', 'bytes 5-9/10'],
      ['bytes=-3', '789', 'bytes 7-9/10'],
    ] as const) {
      const res = await alice.download(blobId, 'd.bin', alice.acc, { headers: { range } })
      assert.equal(res.status, 206, range)
      assert.equal(res.headers.get('content-range'), header)
      assert.equal(await alice.body(res), body)
    }
  })

  it('B18 answers a range past the end with 416 and ignores a malformed one', async () => {
    const { alice } = await world()
    const blobId = (await alice.node(await alice.file('d.bin', '0123456789'))).blobId
    const past = await alice.download(blobId, 'd.bin', alice.acc, { headers: { range: 'bytes=999999-' } })
    assert.equal(past.status, 416)
    assert.equal(past.headers.get('content-range'), 'bytes */10')
    const bad = await alice.download(blobId, 'd.bin', alice.acc, { headers: { range: 'bytes=abc' } })
    assert.equal(bad.status, 200)
  })

  it('B19 answers 304 for If-None-Match and honours If-Range', async () => {
    const { alice } = await world()
    const blobId = (await alice.node(await alice.file('d.bin', '0123456789'))).blobId
    const same = await alice.download(blobId, 'd.bin', alice.acc, { headers: { 'if-none-match': `"${blobId}"` } })
    assert.equal(same.status, 304)
    const match = await alice.download(blobId, 'd.bin', alice.acc, {
      headers: { range: 'bytes=0-1', 'if-range': `"${blobId}"` },
    })
    assert.equal(match.status, 206)
    const stale = await alice.download(blobId, 'd.bin', alice.acc, {
      headers: { range: 'bytes=0-1', 'if-range': '"other"' },
    })
    assert.equal(stale.status, 200)
  })

  it('B20 answers HEAD with headers and no body', async () => {
    const { alice } = await world()
    const blobId = (await alice.node(await alice.file('d.bin', '0123456789'))).blobId
    const res = await alice.download(blobId, 'd.bin', alice.acc, { method: 'HEAD' })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-length'), '10')
    assert.equal((await res.arrayBuffer()).byteLength, 0)
  })

  it('B21 answers 404 without a grant and 401 without credentials', async () => {
    const { alice, bob, h } = await world()
    const blobId = (await alice.node(await alice.file('d.bin', 'x'))).blobId
    assert.equal((await bob.download(blobId, 'd.bin', alice.acc)).status, 404)
    const anon = await fetch(`${h.url}/jmap/download/${alice.acc}/${blobId}/d.bin`)
    assert.equal(anon.status, 401)
  })

  it('B22 answers 404 after the grant was revoked', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const blobId = (await alice.node(await alice.file('f', 'x', d))).blobId
    await alice.share(d, bob, READ)
    assert.equal((await bob.download(blobId, 'f', alice.acc)).status, 200)
    await alice.set({ update: { [d]: { [`shareWith/${bob.pid}`]: null } } })
    assert.equal((await bob.download(blobId, 'f', alice.acc)).status, 404)
  })

  it('B23 turns a message part into a real blob of the File', async () => {
    const { alice, h } = await world()
    const raw = [
      'From: a@example.org',
      'To: alice@example.com',
      'Subject: s',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary=b',
      '',
      '--b',
      'Content-Type: text/plain',
      '',
      'hi',
      '--b',
      'Content-Type: text/plain; name=n.txt',
      'Content-Disposition: attachment; filename=n.txt',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('decoded part').toString('base64'),
      '--b--',
      '',
    ].join('\n')
    await h.deliver(raw)
    const using = [...h.jmap.capabilities]
    const [list] = await h.call(
      [
        ['Email/query', { accountId: alice.acc }, 'q'],
        [
          'Email/get',
          {
            accountId: alice.acc,
            '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
            properties: ['bodyStructure', 'blobId'],
          },
          'g',
        ],
      ],
      { token: alice.token, using },
    )
    void list
    const [, got] = await h.call(
      [
        ['Email/query', { accountId: alice.acc }, 'q'],
        [
          'Email/get',
          {
            accountId: alice.acc,
            '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
            properties: ['bodyStructure', 'blobId'],
          },
          'g',
        ],
      ],
      { token: alice.token, using },
    )
    const email = got?.[1].list[0]
    const part = email.bodyStructure.subParts.find((p: Json) => p.name === 'n.txt')
    const r = await alice.set({
      create: { n: { '@type': 'File', parentId: null, name: 'n.txt', blobId: part.blobId } },
    })
    assert.notEqual(r.created.n.blobId, part.blobId)
    assert.equal(await alice.body(await alice.download(r.created.n.blobId)), 'decoded part')
    assert.ok(message)
  })

  it('B24 creates a File from the blob of another File the user can read', async () => {
    const { alice } = await world()
    const blobId = (await alice.node(await alice.file('a', 'shared bytes'))).blobId
    const r = await alice.set({ create: { n: { '@type': 'File', parentId: null, name: 'b', blobId } } })
    assert.equal(r.created.n.size, 12)
  })

  it('B25 attaches a File blob to an email', async () => {
    const { alice } = await world()
    const blobId = (await alice.node(await alice.file('a.txt', 'attach me'))).blobId
    const using = [...alice.h.jmap.capabilities]
    const [mailbox] = await alice.h.call([['Mailbox/get', { accountId: alice.acc, ids: null }, 'm']], {
      token: alice.token,
      using,
    })
    const inbox = mailbox?.[1].list[0].id
    const [made] = await alice.h.call(
      [
        [
          'Email/set',
          {
            accountId: alice.acc,
            create: {
              e: {
                mailboxIds: { [inbox]: true },
                from: [{ email: 'a@example.com' }],
                subject: 's',
                bodyStructure: {
                  type: 'multipart/mixed',
                  subParts: [
                    { partId: 't', type: 'text/plain' },
                    { blobId, type: 'text/plain', disposition: 'attachment', name: 'a.txt' },
                  ],
                },
                bodyValues: { t: { value: 'hi' } },
              },
            },
          },
          'e',
        ],
      ],
      { token: alice.token, using },
    )
    assert.ok(made?.[1].created?.e, JSON.stringify(made))
  })

  it('B26 looks up the Files that use a blob', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const hidden = await alice.dir('hidden')
    const a = await alice.file('a', 'same', d)
    const b = await alice.file('b', 'same', hidden)
    const blobId = (await alice.node(a)).blobId
    const lookup = (who: Who, acc: string) =>
      who.m('Blob/lookup', { accountId: acc, typeNames: ['FileNode'], ids: [blobId] })
    assert.deepEqual((await lookup(alice, alice.acc)).list[0].matchedIds.FileNode.toSorted(), [a, b].toSorted())
    await alice.share(d, bob, READ)
    assert.deepEqual((await lookup(bob, alice.acc)).list[0].matchedIds.FileNode, [a])
  })

  it('B27 refuses FileNode as a lookup type without the capability in using', async () => {
    const { alice } = await world()
    const blobId = (await alice.node(await alice.file('a', 'x'))).blobId
    const type = await alice.fails('Blob/lookup', { accountId: alice.acc, typeNames: ['FileNode'], ids: [blobId] }, [
      'urn:ietf:params:jmap:core',
      'urn:ietf:params:jmap:blob',
      'urn:ietf:params:jmap:mail',
    ])
    assert.equal(type, 'unknownDataType')
  })
})
