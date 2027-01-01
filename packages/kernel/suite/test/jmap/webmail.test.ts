import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createLanguageOf } from '../../src/i18n-server.ts'
import { createImageProxy } from '../../src/webmail/image-proxy.ts'
import { WEBMAIL_CAPABILITY } from '../../src/jmap/webmail.ts'
import { ALICE, type Harness, harness, type Json, only, USING } from './support.ts'

const A = ALICE.accountId
const using = [...USING, WEBMAIL_CAPABILITY]

describe('the default language in the session', () => {
  const session = async (h: Harness, token = 'alice-token') =>
    ((await (await h.fetch('/jmap/session', { token })).json()) as Json).capabilities[WEBMAIL_CAPABILITY]
  const languageOf = (serverDefault: string, domains: Record<string, string>) =>
    createLanguageOf({
      serverDefault: () => serverDefault,
      principal: async () => null,
      principalOfAccount: async () => null,
      accounts: () => undefined,
      domainDefault: async (domain) => domains[domain] ?? null,
    })
  const person = (p: { username: string; emails: readonly string[]; accountId: string; principalId?: string }) => ({
    id: (p.principalId ?? p.username) as never,
    account: p.accountId as never,
    emails: p.emails,
    name: p.username,
  })

  it('is the domain’s language for a person whose domain has one, else the server’s', async () => {
    const of = languageOf('en', { 'example.com': 'fr-CA' })
    const h = await harness({
      server: { defaultLanguage: (principal, signal) => of.defaultForPerson(person(principal), signal) },
    })
    try {
      assert.equal((await session(h)).defaultLanguage, 'fr-CA')
      assert.equal((await session(h, 'bob-token')).defaultLanguage, 'fr-CA')
    } finally {
      await h.close()
    }
    const plain = languageOf('fr-CA', {})
    const hs = await harness({
      server: { defaultLanguage: (principal, signal) => plain.defaultForPerson(person(principal), signal) },
    })
    try {
      assert.equal((await session(hs)).defaultLanguage, 'fr-CA', 'the server default')
    } finally {
      await hs.close()
    }
  })

  it('is English where the server default is English and the domain has none, and absent without a resolver', async () => {
    const of = languageOf('en', {})
    const h = await harness({
      server: { defaultLanguage: (principal, signal) => of.defaultForPerson(person(principal), signal) },
    })
    const bare = await harness()
    try {
      assert.equal((await session(h)).defaultLanguage, 'en')
      assert.deepEqual(await session(bare), { authservIds: ['test.example'] })
    } finally {
      await h.close()
      await bare.close()
    }
  })
})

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
    assert.deepEqual(got.list, [
      { id: 'singleton', remoteImages: 'ask', remoteImageSenders: [], language: '', appearance: {}, labels: {} },
    ])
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
    assert.deepEqual(now.list, [
      {
        id: 'singleton',
        remoteImages: 'known',
        remoteImageSenders: ['news@shop.example'],
        language: '',
        appearance: {},
        labels: {},
      },
    ])
    const ch = only(
      await h.call([['WebmailSettings/changes', { accountId: A, sinceState: got.state }, 'c']], { using }),
    )
    assert.deepEqual(ch.updated, ['singleton'])
  })

  it('keeps the language as a setting of its own: automatic, English or Canadian French', async () => {
    const set = (language: unknown) =>
      h.call([['WebmailSettings/set', { accountId: A, update: { singleton: { language } } }, 's']], { using })
    const language = async () =>
      only(await h.call([['WebmailSettings/get', { accountId: A, properties: ['language'] }, 'g']], { using })).list[0]
        .language
    assert.equal(await language(), '')
    for (const value of ['fr-CA', 'en', '']) {
      assert.ok('singleton' in only(await set(value)).updated, value)
      assert.equal(await language(), value)
    }
    await set('fr-CA')
    // a patch of another property leaves it alone
    await h.call([['WebmailSettings/set', { accountId: A, update: { singleton: { remoteImages: 'always' } } }, 's']], {
      using,
    })
    assert.equal(await language(), 'fr-CA')
    await set('')
  })

  it('refuses a language with no catalog, a loose tag and a non-string', async () => {
    for (const bad of ['de', 'fr', 'fr_CA', 'EN', 'en-XA', 'fr-CA ', 7, null]) {
      const r = only(
        await h.call([['WebmailSettings/set', { accountId: A, update: { singleton: { language: bad } } }, 's']], {
          using,
        }),
      )
      assert.deepEqual(r.notUpdated.singleton.properties, ['language'], String(bad))
    }
  })

  describe('appearance', () => {
    const set = (update: Record<string, unknown>) =>
      h.call([['WebmailSettings/set', { accountId: A, update: { singleton: update } }, 's']], { using })
    const appearance = async () =>
      only(await h.call([['WebmailSettings/get', { accountId: A, properties: ['appearance'] }, 'g']], { using }))
        .list[0].appearance

    it('reads as nothing chosen, keeps one key per patch path, and leaves the other settings alone', async () => {
      await set({ appearance: {} })
      assert.deepEqual(await appearance(), {})
      assert.ok('singleton' in only(await set({ 'appearance/density': 'compact' })).updated)
      assert.ok('singleton' in only(await set({ 'appearance/pane': 'bottom', 'appearance/preview': false })).updated)
      assert.deepEqual(await appearance(), { density: 'compact', pane: 'bottom', preview: false })
      assert.ok('singleton' in only(await set({ 'appearance/density': null })).updated, 'a null patch removes the key')
      assert.deepEqual(await appearance(), { pane: 'bottom', preview: false })
      await set({ remoteImages: 'known' })
      assert.deepEqual(await appearance(), { pane: 'bottom', preview: false })
      await set({ appearance: {} })
    })

    it('refuses an unknown choice of a known key, and a value that is no record', async () => {
      for (const bad of [{ theme: 'sepia' }, { accent: 'pink' }, { avatars: 'yes' }, { pane: 1 }, [], 'dark', null]) {
        const r = only(await set({ appearance: bad }))
        assert.deepEqual(r.notUpdated.singleton.properties, ['appearance'], JSON.stringify(bad))
      }
      const path = only(await set({ 'appearance/density': 'tiny' }))
      assert.deepEqual(path.notUpdated.singleton.properties, ['appearance'])
    })

    it('drops a key another version wrote instead of refusing the patch', async () => {
      assert.ok('singleton' in only(await set({ appearance: { theme: 'dark', font: 'serif' } })).updated)
      assert.deepEqual(await appearance(), { theme: 'dark' })
      await set({ appearance: {} })
    })
  })

  describe('labels', () => {
    const def = (name: string, color = 'red', icon = 'tag') => ({ name, color, icon })
    const set = (update: Record<string, unknown>) =>
      h.call([['WebmailSettings/set', { accountId: A, update: { singleton: update } }, 's']], { using })
    const labels = async () =>
      only(await h.call([['WebmailSettings/get', { accountId: A, properties: ['labels'] }, 'g']], { using })).list[0]
        .labels

    it('reads as none, keeps one label per patch path, and leaves the other settings alone', async () => {
      await set({ labels: {} })
      assert.deepEqual(await labels(), {})
      assert.ok('singleton' in only(await set({ 'labels/work': def('Work') })).updated)
      assert.ok('singleton' in only(await set({ 'labels/home': def('Home', 'teal', 'home') })).updated)
      assert.deepEqual(await labels(), { work: def('Work'), home: def('Home', 'teal', 'home') })
      assert.ok('singleton' in only(await set({ 'labels/work/name': 'Job', 'labels/work/color': 'blue' })).updated)
      assert.equal((await labels()).work.name, 'Job')
      assert.equal((await labels()).work.color, 'blue')
      await set({ remoteImages: 'known', 'appearance/theme': 'dark' })
      assert.deepEqual(Object.keys(await labels()).sort(), ['home', 'work'])
      assert.ok('singleton' in only(await set({ 'labels/work': null })).updated, 'a null patch removes the label')
      assert.deepEqual(Object.keys(await labels()), ['home'])
      await set({ labels: {}, 'appearance/theme': null, remoteImages: 'ask' })
    })

    it('stores the three known properties and drops the rest', async () => {
      assert.ok('singleton' in only(await set({ labels: { a: { ...def('  A  '), sortOrder: 1, note: 'x' } } })).updated)
      assert.deepEqual(await labels(), { a: def('A') })
      await set({ labels: {} })
    })

    it('refuses a colour or icon outside the palette, a bad name or slug, a duplicate name and a value that is no record', async () => {
      const bad: unknown[] = [
        { a: def('A', '#ff0000') },
        { a: def('A', 'red', 'rocket') },
        { a: def('') },
        { a: def('x'.repeat(65)) },
        { 'Bad Slug': def('A') },
        { a: def('Same'), b: def('same') },
        { a: null },
        [],
        'x',
        null,
      ]
      for (const value of bad) {
        const r = only(await set({ labels: value }))
        assert.deepEqual(r.notUpdated.singleton.properties, ['labels'], JSON.stringify(value))
      }
      const path = only(await set({ 'labels/a': def('A', 'chartreuse') }))
      assert.deepEqual(path.notUpdated.singleton.properties, ['labels'])
      assert.deepEqual(await labels(), {})
    })

    it('holds 100 labels and refuses the 101st', async () => {
      const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`l${i}`, def(`Label ${i}`)]))
      assert.ok('singleton' in only(await set({ labels: many(100) })).updated)
      assert.equal(Object.keys(await labels()).length, 100)
      assert.deepEqual(only(await set({ 'labels/one-more': def('One more') })).notUpdated.singleton.properties, [
        'labels',
      ])
      await set({ labels: {} })
    })

    it('reports a change of the labels in /changes', async () => {
      const before = only(await h.call([['WebmailSettings/get', { accountId: A, ids: [] }, 'g']], { using })).state
      await set({ 'labels/news': def('News') })
      const ch = only(await h.call([['WebmailSettings/changes', { accountId: A, sinceState: before }, 'c']], { using }))
      assert.deepEqual(ch.updated, ['singleton'])
      await set({ labels: {} })
    })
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
