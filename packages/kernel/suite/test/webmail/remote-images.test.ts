import assert from 'node:assert/strict'
import { after, before, describe, it, test } from 'node:test'
import { AUTH_RESULTS, trustedAuthservIds } from '../../src/webmail/cal/invite.ts'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import type { Email, GetResponse, Mailbox } from '../../src/webmail/jmap/types.ts'
import {
  DEFAULT_SETTINGS,
  fromAligned,
  loadsRemoteImages,
  needsKnown,
  proxySource,
  senderOf,
  type WebmailSettings,
} from '../../src/webmail/remote-images.ts'
import { ContactsModel } from '../../src/webmail/state/contacts.ts'
import { RemoteImagesModel } from '../../src/webmail/state/images.ts'
import { type GroupwareServer, startGroupware } from './support/groupware-server.ts'

const email = (from: string, ar?: string): Email =>
  ({ from: [{ name: null, email: from }], ...(ar === undefined ? {} : { [AUTH_RESULTS]: [ar] }) }) as unknown as Email

const OURS = ['mail.example']

test('the sender is verified by DMARC, or by DKIM or SPF aligned with the From domain', () => {
  const ar = (s: string) => ` Mail.Example; ${s}`
  assert.deepEqual(senderOf(email('News@Shop.example', ar('dmarc=pass header.from=shop.example')), OURS), {
    address: 'news@shop.example',
    verified: true,
  })
  assert.equal(senderOf(email('a@shop.example', ar('dkim=pass header.d=shop.example')), OURS)?.verified, true)
  assert.equal(
    senderOf(email('a@shop.example', ar('spf=pass smtp.mailfrom=bounce@shop.example')), OURS)?.verified,
    true,
  )
  assert.equal(senderOf(email('a@shop.example', ar('spf=pass smtp.mailfrom=shop.example')), OURS)?.verified, true)
  // aligned with another domain, or failing, proves nothing about the From address
  assert.equal(senderOf(email('a@shop.example', ar('dkim=pass header.d=esp.example')), OURS)?.verified, false)
  assert.equal(senderOf(email('a@shop.example', ar('spf=pass smtp.mailfrom=b@esp.example')), OURS)?.verified, false)
  assert.equal(senderOf(email('a@shop.example', ar('dmarc=fail header.from=shop.example')), OURS)?.verified, false)
  assert.equal(senderOf(email('a@shop.example', ar('spf=fail smtp.mailfrom=shop.example')), OURS)?.verified, false)
  assert.equal(senderOf(email('a@shop.example', ar('spf=pass')), OURS)?.verified, false)
  assert.equal(senderOf(email('a@shop.example'), OURS)?.verified, false)
  assert.equal(senderOf(email('undisclosed'), OURS), null)
  assert.equal(senderOf({} as Email, OURS), null)
  assert.equal(fromAligned(' x;\r\n\tspf=pass\r\n\tsmtp.mailfrom=b@Shop.Example', 'shop.example'), true)
})

test('a field with another authserv-id on top vouches for nothing, however it claims a pass', () => {
  const e = email('a@shop.example', ' evil.example; dmarc=pass header.from=shop.example')
  assert.equal(senderOf(e, OURS)?.verified, false)
  assert.equal(senderOf(e, [])?.verified, false)
  assert.equal(senderOf(e, ['mail.example', 'evil.example'])?.verified, true)
})

test('only the first Authentication-Results field counts', () => {
  const e = {
    from: [{ name: null, email: 'a@shop.example' }],
    [AUTH_RESULTS]: [
      ' mail.example; dmarc=fail header.from=shop.example',
      ' forged; dmarc=pass header.from=shop.example',
    ],
  } as unknown as Email
  assert.equal(senderOf(e, OURS)?.verified, false)
})

test('Ask, Always and From people I know decide when images load', () => {
  const s = (o: Partial<WebmailSettings>): WebmailSettings => ({ ...DEFAULT_SETTINGS, ...o })
  const verified = { address: 'a@shop.example', verified: true }
  const forged = { address: 'a@shop.example', verified: false }
  assert.equal(loadsRemoteImages(s({}), verified, true), false)
  assert.equal(loadsRemoteImages(s({ remoteImages: 'always' }), null, false), true)
  assert.equal(loadsRemoteImages(s({ remoteImages: 'always' }), forged, false), true)
  assert.equal(loadsRemoteImages(s({ remoteImages: 'known' }), verified, true), true)
  assert.equal(loadsRemoteImages(s({ remoteImages: 'known' }), verified, false), false)
  assert.equal(loadsRemoteImages(s({ remoteImages: 'known' }), forged, true), false)
  assert.equal(loadsRemoteImages(s({ remoteImages: 'known' }), null, true), false)
  const allowed = s({ remoteImageSenders: ['a@shop.example'] })
  assert.equal(loadsRemoteImages(allowed, verified, false), true)
  assert.equal(loadsRemoteImages(allowed, forged, false), false)
  assert.equal(loadsRemoteImages(allowed, { address: 'b@shop.example', verified: true }, false), false)
  assert.equal(needsKnown(s({ remoteImages: 'known' }), verified), true)
  assert.equal(needsKnown(s({ remoteImages: 'known' }), forged), false)
  assert.equal(needsKnown(s({ remoteImages: 'known', remoteImageSenders: ['a@shop.example'] }), verified), false)
  assert.equal(needsKnown(s({}), verified), false)
})

test('the frame admits the proxy path on the page origin', () => {
  assert.equal(
    proxySource('/webmail/image/abc/aHR0cHM', 'https://mail.example/webmail/#/mailbox/1'),
    'https://mail.example/webmail/image/',
  )
})

describe('RemoteImagesModel against the server', () => {
  let gw: GroupwareServer
  let client: JmapClient
  let sent: string
  before(async () => {
    gw = await startGroupware()
    client = await gw.client()
    const boxes = await client.call<GetResponse<Mailbox>>('Mailbox/get', { ids: null })
    sent = (boxes.list.find((m) => m.role === 'sent') as Mailbox).id
    await new ContactsModel(client).addSender({ name: 'Ann', email: 'ann@friends.example' })
    await client.call('Email/set', {
      create: {
        s: {
          mailboxIds: { [sent]: true },
          from: [{ name: null, email: 'alice@cal.test' }],
          to: [{ name: null, email: 'bob@pen.example' }],
          bcc: [{ name: null, email: 'carol@pen.example' }],
          subject: 'hi',
          textBody: [{ partId: 't', type: 'text/plain' }],
          bodyValues: { t: { value: 'hi' } },
        },
      },
    })
  })
  after(() => gw.close())

  it('keeps the settings on the server, so another device reads them', async () => {
    const m = new RemoteImagesModel(client, () => sent)
    assert.equal(m.supported, true)
    assert.equal(m.store.get().loaded, false)
    await m.load()
    assert.equal(m.store.get().loaded, true)
    assert.deepEqual(m.settings, DEFAULT_SETTINGS)
    await m.save({ remoteImages: 'known' })
    await m.allowSender('News@Shop.example')
    await m.allowSender('news@shop.example')
    await m.allowSender('b@x.example')
    const other = new RemoteImagesModel(await gw.client(), () => sent)
    await other.load()
    assert.deepEqual(other.settings, {
      remoteImages: 'known',
      remoteImageSenders: ['news@shop.example', 'b@x.example'],
      language: '',
      appearance: {},
      labels: {},
    })
    await m.removeSender('news@shop.example')
    await other.applyChange({ '@type': 'StateChange', changed: { [client.ownAccountId]: { Email: 'x' } } })
    assert.deepEqual(other.settings.remoteImageSenders, ['news@shop.example', 'b@x.example'])
    await other.applyChange({ '@type': 'StateChange', changed: { [client.ownAccountId]: { WebmailSettings: 'new' } } })
    assert.deepEqual(other.settings.remoteImageSenders, ['b@x.example'])
    await assert.rejects(m.save({ remoteImages: 'sometimes' as never }), { name: 'JmapError' })
  })

  it('shares the language with every device, which follows a change by the push state', async () => {
    const m = new RemoteImagesModel(client, () => sent)
    const other = new RemoteImagesModel(await gw.client(), () => sent)
    await Promise.all([m.load(), other.load()])
    assert.equal(other.settings.language, '')
    await m.save({ language: 'fr-CA' })
    assert.equal(m.settings.language, 'fr-CA')
    await other.applyChange({ '@type': 'StateChange', changed: { [client.ownAccountId]: { WebmailSettings: 'next' } } })
    assert.equal(other.settings.language, 'fr-CA')
    await assert.rejects(m.save({ language: 'de' as never }), { name: 'JmapError' })
    assert.equal(m.settings.language, 'fr-CA')
    await m.save({ language: '' })
  })

  it('shares the display preferences key by key, and does not lose a key another device set', async () => {
    const m = new RemoteImagesModel(client, () => sent)
    const other = new RemoteImagesModel(await gw.client(), () => sent)
    await Promise.all([m.load(), other.load()])
    assert.deepEqual(m.settings.appearance, {})
    await m.saveAppearance({ density: 'compact', theme: 'dark' })
    await other.saveAppearance({ pane: 'bottom' })
    assert.deepEqual(other.settings.appearance, { pane: 'bottom' }, 'a device shows what it has loaded and saved')
    await other.load()
    assert.deepEqual(other.settings.appearance, { density: 'compact', theme: 'dark', pane: 'bottom' })
    await assert.rejects(m.saveAppearance({ accent: 'pink' as never }), { name: 'JmapError' })
    await m.saveAppearance({ density: 'comfortable', theme: 'system', pane: 'off' })
  })

  it('knows contacts and people written to, exactly and once per session', async () => {
    const m = new RemoteImagesModel(client, () => sent)
    assert.equal(await m.known('Ann@Friends.example'), true)
    assert.equal(await m.known('bob@pen.example'), true)
    assert.equal(await m.known('carol@pen.example'), true)
    assert.equal(await m.known('ob@pen.example'), false)
    assert.equal(await m.known('stranger@else.example'), false)
    assert.equal(m.known('bob@pen.example'), m.known('BOB@pen.example'))
    assert.equal(await new RemoteImagesModel(client, () => null).known('bob@pen.example'), false)
  })

  it('signing needs the webmail’s proxy', async () => {
    await assert.rejects(
      new RemoteImagesModel(client, () => sent).sign(['https://t.example/p.gif']),
      /image proxy is not running/,
    )
  })
})

test('a setting the client does not know yet survives a load and a save', async () => {
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/session'))
      return Response.json({
        capabilities: {
          'urn:ietf:params:jmap:core': { maxCallsInRequest: 16 },
          'https://harakamail.com/jmap/webmail': {},
        },
        accounts: {},
        primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
        apiUrl: '/api',
        downloadUrl: '/d',
        uploadUrl: '/u',
        eventSourceUrl: '/e',
      })
    const [[name, , id]] = JSON.parse(String(init?.body)).methodCalls as [[string, unknown, string]]
    return Response.json({
      methodResponses:
        name === 'WebmailSettings/get'
          ? [
              [
                name,
                {
                  state: 's1',
                  list: [
                    {
                      id: 'singleton',
                      remoteImages: 'always',
                      remoteImageSenders: [],
                      language: 'fr-CA',
                      digest: 'weekly',
                    },
                  ],
                },
                id,
              ],
            ]
          : [[name, { newState: 's2', updated: { singleton: null } }, id]],
    })
  }
  const client = new JmapClient({ sessionUrl: 'http://mail.example/session', fetch })
  await client.connect()
  const m = new RemoteImagesModel(client, () => null)
  await m.load()
  await m.save({ remoteImages: 'ask' })
  assert.deepEqual(m.settings, {
    remoteImages: 'ask',
    remoteImageSenders: [],
    language: 'fr-CA',
    appearance: {},
    labels: {},
    digest: 'weekly',
  } as WebmailSettings)
})

test('the default language of the session reaches the store, and is empty when the server names none', async () => {
  const session = (webmail: object) => ({
    capabilities: {
      'urn:ietf:params:jmap:core': { maxCallsInRequest: 16 },
      'https://harakamail.com/jmap/webmail': webmail,
    },
    accounts: {},
    primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
    apiUrl: '/api',
    downloadUrl: '/d',
    uploadUrl: '/u',
    eventSourceUrl: '/e',
  })
  const load = async (webmail: object) => {
    const fetch = async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/session')) return Response.json(session(webmail))
      const [[name, , id]] = JSON.parse(String(init?.body)).methodCalls as [[string, unknown, string]]
      return Response.json({ methodResponses: [[name, { state: 's', list: [{ id: 'singleton' }] }, id]] })
    }
    const client = new JmapClient({ sessionUrl: 'http://mail.example/session', fetch })
    await client.connect()
    const m = new RemoteImagesModel(client, () => null)
    await m.load()
    return m.store.get().defaultLanguage
  }
  assert.equal(await load({ authservIds: [], defaultLanguage: 'fr-CA' }), 'fr-CA')
  assert.equal(await load({ authservIds: [] }), '')
  assert.equal(await load({ defaultLanguage: 7 }), '')
})

test('signed URLs come back by original; unsigned ones are left out', async () => {
  const fetch = async (url: string | URL | Request) =>
    String(url).endsWith('/session')
      ? Response.json({
          capabilities: {
            'urn:ietf:params:jmap:core': { maxCallsInRequest: 16 },
            'https://harakamail.com/jmap/webmail': { authservIds: ['mail.example'] },
          },
          accounts: {},
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
          apiUrl: '/api',
          downloadUrl: '/d',
          uploadUrl: '/u',
          eventSourceUrl: '/e',
        })
      : Response.json({
          methodResponses: [
            ['ImageProxy/sign', { urls: { 'https://t.example/a': '/webmail/image/m/a', 'x:y': null } }, 'c1'],
          ],
        })
  const c = new JmapClient({ sessionUrl: 'http://mail.example/session', fetch })
  await c.connect()
  assert.deepEqual(trustedAuthservIds(c), ['mail.example'])
  assert.deepEqual(trustedAuthservIds(new JmapClient({ sessionUrl: '/s', fetch })), [])
  const m = new RemoteImagesModel(c, () => null)
  assert.deepEqual([...(await m.sign(['https://t.example/a', 'x:y']))], [['https://t.example/a', '/webmail/image/m/a']])
  assert.equal(await m.known('a@b.example'), false)
  await new RemoteImagesModel(new JmapClient({ sessionUrl: '/s', fetch }), () => null).load()
})
