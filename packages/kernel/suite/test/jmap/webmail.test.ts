import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createImageProxy } from '../../src/webmail/image-proxy.ts'
import { WEBMAIL_CAPABILITY } from '../../src/jmap/webmail.ts'
import { ALICE, type Harness, harness, type Json, only, USING } from './support.ts'

const A = ALICE.accountId
const using = [...USING, WEBMAIL_CAPABILITY]

describe('WebmailSettings and ImageProxy/sign', () => {
  let h: Harness
  let bare: Harness
  const proxy = createImageProxy({ key: Buffer.alloc(32, 1), path: '/webmail/image' })
  before(async () => {
    h = await harness({ server: { imageProxy: () => proxy } })
    bare = await harness()
  })
  after(async () => {
    await h.close()
    await bare.close()
  })

  it('advertises the capability in the session and the own account', async () => {
    const session = (await (await h.fetch('/jmap/session')).json()) as Json
    assert.deepEqual(session.capabilities[WEBMAIL_CAPABILITY], { authservIds: ['test.example'] })
    assert.deepEqual(session.accounts[A].accountCapabilities[WEBMAIL_CAPABILITY], {})
    assert.equal(session.primaryAccounts[WEBMAIL_CAPABILITY], A)
  })

  it('reads the defaults, then keeps what is set', async () => {
    const got = only(await h.call([['WebmailSettings/get', { accountId: A }, 'g']], { using }))
    assert.deepEqual(got.list, [{ id: 'singleton', remoteImages: 'ask', remoteImageSenders: [] }])
    const set = only(
      await h.call(
        [
          [
            'WebmailSettings/set',
            {
              accountId: A,
              update: {
                singleton: { remoteImages: 'known', remoteImageSenders: ['News@Shop.example', 'news@shop.example'] },
              },
            },
            's',
          ],
        ],
        { using },
      ),
    )
    assert.ok('singleton' in set.updated)
    const now = only(await h.call([['WebmailSettings/get', { accountId: A }, 'g']], { using }))
    assert.deepEqual(now.list, [{ id: 'singleton', remoteImages: 'known', remoteImageSenders: ['news@shop.example'] }])
    const ch = only(
      await h.call([['WebmailSettings/changes', { accountId: A, sinceState: got.state }, 'c']], { using }),
    )
    assert.deepEqual(ch.updated, ['singleton'])
  })

  it('adds and removes allow-list entries with a patch', async () => {
    const patch = (remoteImageSenders: string[]) =>
      h.call([['WebmailSettings/set', { accountId: A, update: { singleton: { remoteImageSenders } } }, 's']], { using })
    await patch(['a@x.example', 'b@y.example'])
    await patch(['b@y.example'])
    const got = only(
      await h.call([['WebmailSettings/get', { accountId: A, properties: ['remoteImageSenders'] }, 'g']], { using }),
    )
    assert.deepEqual(got.list, [{ id: 'singleton', remoteImageSenders: ['b@y.example'] }])
  })

  it('refuses unknown choices, malformed addresses and other properties', async () => {
    const bad = only(
      await h.call(
        [
          [
            'WebmailSettings/set',
            {
              accountId: A,
              update: { singleton: { remoteImages: 'sometimes', remoteImageSenders: ['not an address'], theme: 'x' } },
            },
            's',
          ],
        ],
        { using },
      ),
    )
    assert.deepEqual(bad.notUpdated.singleton.properties.sort(), ['remoteImageSenders', 'remoteImages', 'theme'])
    const many = only(
      await h.call(
        [
          [
            'WebmailSettings/set',
            {
              accountId: A,
              update: { singleton: { remoteImageSenders: Array.from({ length: 1001 }, (_, i) => `${i}@x.example`) } },
            },
            's',
          ],
        ],
        { using },
      ),
    )
    assert.deepEqual(many.notUpdated.singleton.properties, ['remoteImageSenders'])
  })

  it('signs http(s) URLs through the webmail proxy, and says when it does not run', async () => {
    const r = only(
      await h.call([['ImageProxy/sign', { accountId: A, urls: ['https://t.example/p.gif', 'javascript:x'] }, 's']], {
        using,
      }),
    )
    assert.equal(r.urls['https://t.example/p.gif'], proxy.sign('https://t.example/p.gif'))
    assert.equal(r.urls['javascript:x'], null)
    const [[, none]] = await bare.call(
      [['ImageProxy/sign', { accountId: A, urls: ['https://t.example/p.gif'] }, 's']],
      {
        using,
      },
    )
    assert.equal(none.type, 'serverUnavailable')
    const urls = Array.from({ length: 2000 }, (_, i) => `https://t.example/${i}`)
    const [[, many]] = await h.call([['ImageProxy/sign', { accountId: A, urls }, 's']], { using })
    assert.equal(many.type, 'requestTooLarge')
  })
})
