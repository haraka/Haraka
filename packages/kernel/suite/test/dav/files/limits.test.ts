import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createFilesHandler } from '#dav'
import { createLogger, textSink } from 'haraka/core'
import { davConfig, USERS } from '../support.ts'
import { PROPFIND, textOfFirst, XML } from './support.ts'
import { type HandlerWorld, handlerWorld } from './world.ts'

let w: HandlerWorld
before(async () => {
  w = await handlerWorld({ config: { limits: { max_results: 3 } } })
})
after(() => w.close())

const R = '/dav/files/acct-alice'
const report = (path: string, token: string) =>
  w.send('REPORT', path, {
    headers: { ...XML, depth: '0' },
    body: `<d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`,
  })

describe('sync-collection past max_results', () => {
  it('ends a first sync with a 507 element and a token to continue from', async () => {
    await w.send('MKCOL', `${R}/many`)
    for (let i = 0; i < 5; i++) await w.send('PUT', `${R}/many/f${i}`, { body: 'x' })
    const res = await report(`${R}/many/`, '')
    const text = await res.text()
    assert.equal(res.status, 207)
    assert.equal((text.match(/<d:response>/g) ?? []).length, 4)
    assert.match(text, /507/)
    assert.match(text, /number-of-matches-within-limits/)
  })
  it('lists the changes of an incremental sync up to the limit and says there is more', async () => {
    await w.send('MKCOL', `${R}/inc`)
    const first = await report(`${R}/inc/`, '')
    const token = textOfFirst((await import('#dav')).parseXml(await first.text()), '{DAV:}sync-token')
    for (let i = 0; i < 5; i++) await w.send('PUT', `${R}/inc/f${i}`, { body: 'x' })
    const res = await report(`${R}/inc/`, token)
    const text = await res.text()
    assert.equal(res.status, 207)
    assert.match(text, /507/)
  })
})

describe('what the handler does not answer itself', () => {
  const broken = createFilesHandler({
    sharing: () => {
      throw new Error('the store service is gone')
    },
    authenticate: async () => ({ ok: true, principal: USERS.alice as never }),
    config: () => davConfig(),
    log: createLogger({ sinks: [textSink(() => undefined)] }, { scope: 'boot' }),
  })
  it('hands an unexpected failure to the listener', async () => {
    await assert.rejects(
      broken(new Request(`http://dav.test${R}/`, { method: 'PROPFIND', headers: { depth: '0' } }), undefined as never),
      /the store service is gone/,
    )
  })
  it('answers 499 for a request the client abandoned', async () => {
    const controller = new AbortController()
    controller.abort()
    const res = await broken(
      new Request(`http://dav.test${R}/`, { method: 'PROPFIND', headers: { depth: '0' } }),
      controller.signal,
    )
    assert.equal(res.status, 499)
  })
  it('answers OPTIONS for a malformed path as for any other', async () => {
    const res = await w.send('OPTIONS', `${R}//x`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('dav'), '1, 2, 3')
  })
  it('lists the Shared with me folder empty', async () => {
    const res = await w.send('PROPFIND', `${R}/Shared%20with%20me/`, {
      headers: { ...XML, depth: '1' },
      body: PROPFIND('d:displayname'),
    })
    assert.equal(res.status, 207)
  })
})

describe('a directory larger than a page', () => {
  it('lists and syncs all of it', async () => {
    const big = await handlerWorld({ config: { files: { max_propfind_members: 2000 }, limits: { max_results: 2000 } } })
    try {
      await big.send('MKCOL', `${R}/paged`)
      for (let i = 0; i < 520; i++) await big.send('PUT', `${R}/paged/f${String(i).padStart(3, '0')}`, { body: '' })
      const list = await big.send('PROPFIND', `${R}/paged/`, {
        headers: { ...XML, depth: '1' },
        body: PROPFIND('d:displayname'),
      })
      assert.equal(((await list.text()).match(/<d:response>/g) ?? []).length, 521)
      const sync = await big.send('REPORT', `${R}/paged/`, {
        headers: { ...XML, depth: '0' },
        body: '<d:sync-collection xmlns:d="DAV:"><d:sync-token/><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>',
      })
      assert.equal(((await sync.text()).match(/<d:response>/g) ?? []).length, 520)
    } finally {
      await big.close()
    }
  })
  it('K20 an If tag below a missing folder names nothing: false, and Not of it true', async () => {
    await w.send('PUT', `${R}/tagged`, { body: 'x' })
    const tag = `<${R}/nowhere/x>`
    const token = 'urn:uuid:00000000-0000-4000-8000-000000000000'
    assert.equal(
      (await w.send('PUT', `${R}/tagged`, { body: 'y', headers: { if: `${tag} (<${token}>)` } })).status,
      412,
    )
    assert.equal(
      (await w.send('PUT', `${R}/tagged`, { body: 'y', headers: { if: `${tag} (Not <${token}>)` } })).status,
      204,
    )
    assert.equal(
      (await w.send('PUT', `${R}/tagged`, { body: 'y', headers: { if: `</dav/files/nobody/x> (Not <${token}>)` } }))
        .status,
      204,
    )
  })
})
