import assert from 'node:assert/strict'
import { after, before, describe, it, test } from 'node:test'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import { CAPABILITY } from '../../src/webmail/jmap/types.ts'
import { returnTo } from '../../src/webmail/return-to.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { BookingModel, newPage, slugFrom } from '../../src/webmail/state/booking.ts'
import { BOB, type GroupwareServer, startGroupware } from './support/groupware-server.ts'

test('a page address comes from its title', () => {
  assert.equal(slugFrom('Intro call: 30 min!'), 'intro-call-30-min')
  assert.equal(slugFrom('Café Über'), 'cafe-uber')
  assert.equal(slugFrom(`${'a'.repeat(63)} b`), 'a'.repeat(63))
  assert.equal(slugFrom('!!!'), '')
})

test('the video call provider of the session decides whether the editor offers video', () => {
  const model = (videoProvider: string | null | undefined) =>
    new BookingModel({
      hasCapability: () => true,
      session: { capabilities: { [CAPABILITY.booking]: { url: 'https://mail.test/book/', videoProvider } } },
    } as unknown as JmapClient)
  assert.equal(model('jitsi').videoProvider, 'jitsi')
  assert.equal(model(null).videoProvider, null)
  // a server from before the seam
  assert.equal(model(undefined).videoProvider, null)
  assert.equal(newPage('UTC').video, false)
})

test('a page is linked on its own mail domain, with the scheme and port of the session’s pages address', () => {
  const model = new BookingModel({
    hasCapability: () => true,
    session: { capabilities: { [CAPABILITY.booking]: { url: 'https://moved.test:8443/book/', videoProvider: null } } },
  } as unknown as JmapClient)
  assert.equal(model.link({ slug: 'meet', domain: 'old.test' }), 'https://old.test:8443/book/meet')
  assert.equal(model.baseFor('moved.test'), 'https://moved.test:8443/book/')
  assert.equal(model.baseUrl, 'https://moved.test:8443/book/')
})

test('a return address is a same-origin path, and nothing else', () => {
  assert.equal(returnTo('/book/alice/h/tOKEN-_'), '/book/alice/h/tOKEN-_')
  assert.equal(returnTo('/webmail/#/settings/booking'), '/webmail/#/settings/booking')
  assert.equal(returnTo('/book/a/b/t?x=1'), '/book/a/b/t?x=1')
  for (const bad of [null, '', 'https://evil.example/', '//evil.example/', '/\\evil.example/', 'javascript:alert(1)'])
    assert.equal(returnTo(bad), null, String(bad))
})

test('a server without the capability has no pages', async () => {
  const model = new BookingModel({ hasCapability: () => false } as unknown as JmapClient)
  assert.equal(model.supported, false)
  await model.load()
  assert.deepEqual(model.store.get().pages, [])
})

test('a domain that refuses pages leaves the settings without them, though its events keep video calls', () => {
  const model = new BookingModel({
    hasCapability: () => true,
    session: {
      capabilities: { [CAPABILITY.booking]: { url: 'https://mail.test/book/', videoCalls: true, pages: false } },
    },
  } as unknown as JmapClient)
  assert.equal(model.supported, false)
})

describe('BookingModel against the server', () => {
  let gw: GroupwareServer
  let client: JmapClient
  before(async () => {
    gw = await startGroupware()
    client = await gw.client()
  })
  after(() => gw.close())

  it('creates, edits, links, disables and deletes pages, and explains refusals', async () => {
    const model = new BookingModel(client)
    assert.equal(model.supported, true)
    await model.load()
    const page = await model.create({ ...newPage('Europe/Berlin'), slug: 'alice-chat', title: 'Chat' })
    assert.equal(page.timeZone, 'Europe/Berlin')
    assert.equal(model.link(page), `${gw.url.replace('127.0.0.1', 'cal.test')}/book/alice-chat`)
    await model.update(page.id, { enabled: false, duration: 45 })
    assert.deepEqual(
      model.store.get().pages.map((p) => [p.slug, p.enabled, p.duration]),
      [['alice-chat', false, 45]],
    )
    const bob = new BookingModel(await gw.client(BOB))
    await assert.rejects(bob.create({ ...newPage('UTC'), slug: 'alice-chat', title: 'Mine' }), {
      message: 'That address is taken. Choose another.',
    })
    await assert.rejects(model.create({ ...newPage('UTC'), slug: 'x', title: '', duration: 1 }), {
      message: 'Check the address, title, and duration.',
    })
    await assert.rejects(model.update('nope', { title: 'x' }), { name: 'JmapError' })
    await model.destroy(page.id)
    assert.deepEqual(model.store.get().pages, [])
  })

  it('explains the page limit with the server’s text', async () => {
    const model = new BookingModel(await gw.client(BOB))
    for (let i = 0; i < 50; i++) await model.create({ ...newPage('UTC'), slug: `limit-${i}`, title: `Page ${i}` })
    const refused = await model.create({ ...newPage('UTC'), slug: 'limit-51', title: 'One too many' }).catch((e) => e)
    assert.equal(errorText(refused), 'at most 50 booking pages')
    for (const page of model.store.get().pages) await model.destroy(page.id)
  })

  it('follows changes from elsewhere once loaded', async () => {
    const mine = new BookingModel(client)
    await mine.applyChange({ '@type': 'StateChange', changed: { [client.ownAccountId]: { BookingPage: 'x' } } })
    assert.deepEqual(mine.store.get().pages, [])
    await mine.load()
    const other = new BookingModel(await gw.client())
    await other.create({ ...newPage('UTC'), slug: 'elsewhere', title: 'Elsewhere' })
    await mine.applyChange({ '@type': 'StateChange', changed: { [client.ownAccountId]: { Email: 'x' } } })
    assert.equal(mine.store.get().pages.length, 0)
    await mine.applyChange({ '@type': 'StateChange', changed: { [client.ownAccountId]: { BookingPage: 'new' } } })
    assert.equal(mine.store.get().pages.length, 1)
    await mine.applyChange({ '@type': 'StateChange', changed: {} })
    await other.destroy(mine.store.get().pages[0]?.id as string)
    await mine.applyChange({ '@type': 'StateChange', changed: { [client.ownAccountId]: { CalendarEvent: 'n' } } })
    assert.equal(mine.store.get().pages.length, 0)
  })
})
