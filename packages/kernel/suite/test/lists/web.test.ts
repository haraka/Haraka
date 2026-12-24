import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { type ListsHttpOptions, listsAdminHandler, listsPublicHandler } from '../../src/lists/web.ts'
import type { RequestLimits } from '../../src/lists/limits.ts'
import { invalid, type ListSettings, listSettingsDefaults } from '../../src/lists/settings.ts'
import { listMac } from '../../src/lists/tokens.ts'
import type { PrincipalId } from 'haraka/core'
import { LIST, mail, setup } from './support.ts'

const signal = new AbortController().signal
const closers: (() => Promise<void>)[] = []
after(async () => {
  for (const c of closers) await c()
})

async function web(settings = {}, limits?: Partial<RequestLimits>, extra: Partial<ListsHttpOptions> = {}) {
  const s = await setup(settings, {}, limits)
  closers.push(s.close)
  const options = {
    engine: s.engine,
    store: s.store,
    directory: s.directory,
    url: 'https://mail.example.com/',
    ...(s.limiter && { limiter: s.limiter }),
    ...extra,
  }
  const pub = listsPublicHandler(options)
  const admin = listsAdminHandler(options)
  const call = (
    handler: typeof pub,
    method: string,
    path: string,
    body?: string | FormData,
    type?: string,
    client?: { readonly ip: string },
    headers: Record<string, string> = {},
  ) =>
    handler(
      new Request(`https://mail.example.com${path}`, {
        method,
        headers: { ...(body !== undefined && { 'content-type': type ?? 'application/json' }), ...headers },
        ...(body !== undefined && { body }),
      }),
      signal,
      client,
    )
  /** A subscribe form post from `ip`. */
  const ask = (email: string, ip = '198.51.100.1', headers: Record<string, string> = {}, l = 'team@example.com') =>
    call(
      pub,
      'POST',
      '/lists/subscribe',
      new URLSearchParams({ l, email }).toString(),
      'application/x-www-form-urlencoded',
      { ip },
      headers,
    )
  return {
    ...s,
    ask,
    pub: (m: string, p: string, b?: string | FormData, t?: string) => call(pub, m, p, b, t),
    post: (p: string, headers: Record<string, string>) =>
      call(pub, 'POST', p, 'List-Unsubscribe=One-Click', 'application/x-www-form-urlencoded', undefined, headers),
    admin: (m: string, p: string, b?: unknown) => call(admin, m, p, b === undefined ? undefined : JSON.stringify(b)),
  }
}

describe('lists public pages', () => {
  it('RFC 8058 one-click: a POST unsubscribes, a GET only asks', async () => {
    const s = await web()
    const t = listMac('test-secret', 'unsubscribe', LIST.id, 'bob@remote.test')
    const path = `/lists/unsubscribe?l=${LIST.id}&a=bob%40remote.test&t=${t}`
    const get = await s.pub('GET', path)
    assert.equal(get.status, 200)
    assert.equal(get.headers.get('cache-control'), 'no-store')
    assert.match(await get.text(), /<form method="post"/)
    assert.deepEqual(await s.store.subscribers(LIST.id), [])
    const post = await s.pub('POST', path, 'List-Unsubscribe=One-Click', 'application/x-www-form-urlencoded')
    assert.equal(post.status, 200)
    assert.deepEqual(
      (await s.store.subscribers(LIST.id)).map((r) => r.status),
      ['unsubscribed'],
    )
    const multipart = new FormData()
    multipart.set('List-Unsubscribe', 'One-Click')
    assert.equal((await s.pub('POST', path.replace(t, '0'.repeat(20)), multipart, undefined)).status, 400)
    assert.equal((await s.pub('POST', path, 'x', 'text/plain')).status, 200)
  })

  it('confirms by link with a POST, and the subscribe form never tells who is subscribed', async () => {
    const s = await web()
    const form = await s.pub('GET', '/lists/subscribe?l=team%40example.com')
    assert.match(await form.text(), /name="email"/)
    const ask = (email: string, l = 'team@example.com') =>
      s.pub(
        'POST',
        '/lists/subscribe',
        new URLSearchParams({ l, email }).toString(),
        'application/x-www-form-urlencoded',
      )
    assert.equal((await ask('nope')).status, 400)
    const a = await (await ask('new@else.test')).text()
    const b = await (await ask('alice@example.com')).text()
    const c = await (await ask('x@else.test', 'nolist@example.com')).text()
    for (const t of [a, b, c]) assert.match(t, /If .* can subscribe, a confirmation request is on its way/)
    assert.equal(s.sent.length, 1)
    const token = /confirm\?t=([0-9a-f]{32})/.exec(s.text(s.sent[0] as never))?.[1] as string
    assert.equal((await s.pub('GET', `/lists/confirm?t=${token}`)).status, 200)
    assert.deepEqual(await s.store.subscribers(LIST.id), [])
    assert.equal((await s.pub('POST', '/lists/confirm?t=nottoken')).status, 400)
    assert.equal((await s.pub('POST', `/lists/confirm?t=${token}`)).status, 200)
    assert.deepEqual(
      (await s.store.subscribers(LIST.id)).map((r) => [r.address, r.status]),
      [['new@else.test', 'active']],
    )
    assert.equal((await s.pub('POST', `/lists/confirm?t=${token}`)).status, 400)
    assert.equal((await s.pub('DELETE', '/lists/confirm')).status, 405)
    assert.equal((await s.pub('GET', '/lists/other')).status, 404)
  })
  it('refuses a subscribe or confirm form posted from another site, as the sign-in form does', async () => {
    const s = await web()
    const cross: Record<string, string>[] = [
      { origin: 'https://evil.test' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
    ]
    for (const headers of cross) {
      const r = await s.ask('v@victim.test', '192.0.2.1', headers)
      assert.equal(r.status, 403)
      assert.match(await r.text(), /another site/)
    }
    assert.equal(s.sent.length, 0)
    const same: Record<string, string>[] = [
      { origin: 'https://mail.example.com' },
      { 'sec-fetch-site': 'same-origin' },
      {},
    ]
    for (const [n, headers] of same.entries())
      assert.equal((await s.ask(`v${n}@victim.test`, '192.0.2.1', headers)).status, 200)
    assert.equal(s.sent.length, 3)
    const token = /confirm\?t=([0-9a-f]{32})/.exec(s.text(s.sent[0] as never))?.[1] as string
    assert.equal((await s.post(`/lists/confirm?t=${token}`, { origin: 'https://evil.test' })).status, 403)
    assert.equal((await s.post(`/lists/confirm?t=${token}`, { origin: 'https://mail.example.com' })).status, 200)
    // RFC 8058 §3.2: one-click POSTs come from the mail provider, not from this site
    const t = listMac('test-secret', 'unsubscribe', LIST.id, 'bob@remote.test')
    const unsub = `/lists/unsubscribe?l=${LIST.id}&a=bob%40remote.test&t=${t}`
    assert.equal((await s.post(unsub, { origin: 'https://mail.provider.test' })).status, 200)
  })
})

describe('the list homepage', () => {
  const HOME = '/lists/team@example.com/'
  const archive = async () => new Response('archive')
  const kept = (posts: number) => ({ setup: async () => {}, posts: async () => posts })

  it('a public list shows its name, description, full posting address, archive link and subscribe form', async () => {
    const s = await web({ archiveAccess: 'public', archive: true, description: 'Plans & <news>' }, undefined, {
      archive,
      listArchive: kept(1),
    })
    const r = await s.pub('GET', HOME)
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-security-policy') ?? '', /form-action 'self'/)
    const body = await r.text()
    assert.match(body, /<h1>Team<\/h1>/)
    assert.match(body, /Plans &amp; &lt;news&gt;/)
    // the list's own address is public (every post carries it in List-Post): shown in full, on the wider page
    assert.match(body, /Post to <strong>team@example\.com<\/strong>/)
    assert.doesNotMatch(body, /te…@example\.com/)
    assert.match(body, /<body class="wide">/)
    assert.doesNotMatch(body, /Addresses are shortened/)
    assert.match(body, /<a href="\/lists\/team@example\.com\/archive\/">/)
    // the archive's look
    assert.match(body, /--link:#0b57d0/)

    const action = /<form method="post" action="([^"]+)"/.exec(body)?.[1]
    const list = /name="l" value="([^"]+)"/.exec(body)?.[1]
    assert.equal(action, '/lists/subscribe?lang=en')
    const sent = await s.pub(
      'POST',
      action,
      new URLSearchParams({ l: list as string, email: 'new@else.test' }).toString(),
      'application/x-www-form-urlencoded',
    )
    assert.match(await sent.text(), /a confirmation request is on its way/)
    assert.equal(s.sent.length, 1)
    assert.match(s.text(s.sent[0] as never), /\/lists\/confirm\?t=[0-9a-f]{32}/)

    const bare = await s.pub('GET', '/lists/team@example.com')
    assert.equal(bare.status, 301)
    assert.equal(bare.headers.get('location'), HOME)
  })

  it('leaves out an archive no one can read or without posts, and the form of a closed list', async () => {
    const link = async (settings: object, extra: Partial<ListsHttpOptions>) =>
      /Read the archive/.test(await (await (await web(settings, undefined, extra)).pub('GET', HOME)).text())
    assert.equal(await link({ archiveAccess: 'public' }, { archive, listArchive: kept(1) }), false)
    assert.equal(await link({ archiveAccess: 'public', archive: true }, { listArchive: kept(1) }), false)
    assert.equal(await link({ archiveAccess: 'public', archive: true }, { archive }), false)
    assert.equal(await link({ archiveAccess: 'public', archive: true }, { archive, listArchive: kept(0) }), false)
    assert.equal(await link({ archiveAccess: 'public', archive: true }, { archive, listArchive: kept(1) }), true)
    const closed = await (
      await (await web({ archiveAccess: 'public', subscription: 'closed' })).pub('GET', HOME)
    ).text()
    assert.doesNotMatch(closed, /<form/)
    assert.match(closed, /owners add members/)
  })

  it('is 404 unless the list is public, for an unknown list, and for another address of it', async () => {
    for (const archiveAccess of ['off', 'members']) {
      const s = await web({ archiveAccess, archive: true }, undefined, { archive, listArchive: kept(1) })
      assert.equal((await s.pub('GET', HOME)).status, 404)
    }
    const s = await web({ archiveAccess: 'public' })
    for (const p of ['/lists/nolist@example.com/', '/lists/TEAM@example.com/x', '/lists/%E0%A4%A@example.com/'])
      assert.equal((await s.pub('GET', p)).status, 404, p)
    assert.equal((await s.pub('POST', HOME, '', 'application/x-www-form-urlencoded')).status, 404)
    const down = await web({ archiveAccess: 'public' }, undefined, {
      directory: {
        principal: async () => null,
        resolveAddress: () => Promise.reject(new Error('directory down')),
      },
    })
    assert.equal((await down.pub('GET', HOME)).status, 404)
  })

  it("the operator API gives a public list's homepage URL", async () => {
    const s = await web({ archiveAccess: 'public' })
    const home = async () =>
      ((await (await s.admin('GET', `/api/v1/lists/${LIST.id}`)).json()) as { homepage: unknown }).homepage
    assert.equal(await home(), 'https://mail.example.com/lists/team@example.com/')
    await s.admin('PUT', `/api/v1/lists/${LIST.id}`, { archiveAccess: 'members' })
    assert.equal(await home(), null)
  })

  it('the operator API sets the archive up before saving it, and refuses it without the mail store', async () => {
    const setups: [boolean, string][] = []
    let fail = false
    const listArchive = {
      async setup(_list: unknown, st: ListSettings) {
        if (fail) throw invalid('archive: the directory gives this list no store account')
        setups.push([st.archive, st.archiveAccess])
      },
      posts: async () => 0,
    }
    const s = await web({}, undefined, { listArchive })
    const put = async (body: object) => (await s.admin('PUT', `/api/v1/lists/${LIST.id}`, body)).status
    assert.equal(await put({ subjectPrefix: '[t]' }), 200)
    assert.equal(await put({ archive: true, archiveAccess: 'members' }), 200)
    assert.equal(await put({ archiveAccess: 'off' }), 200)
    assert.equal(await put({ archive: false }), 200)
    assert.equal(await put({ subjectPrefix: '' }), 200)
    assert.deepEqual(setups, [
      [true, 'members'],
      [true, 'off'],
      [false, 'off'],
    ])
    fail = true
    assert.equal(await put({ archive: true }), 400)
    assert.equal((await s.store.settings(LIST.id))?.archive, false)
    fail = false
    assert.equal(await put({ archive: true }), 200)
    // the list's subscribers go with it, and so do their shares
    assert.equal((await s.admin('DELETE', `/api/v1/lists/${LIST.id}`)).status, 204)
    assert.deepEqual(setups.slice(-2), [
      [true, 'off'],
      [false, 'off'],
    ])
    const none = await web()
    const refused = await none.admin('PUT', `/api/v1/lists/${LIST.id}`, { archive: true })
    assert.equal(refused.status, 400)
    assert.match(await refused.text(), /archive: the mail store is not running/)
  })
})

describe('lists subscribe form limits', () => {
  it('refuses a flood from one client (an IPv6 /64 counts as one) with 429, whatever the addresses', async () => {
    const s = await web({}, { perIp: 3, perAddress: 0, global: 0 })
    for (const n of [1, 2, 3]) assert.equal((await s.ask(`v${n}@victim.test`, '2001:db8::1')).status, 200)
    const over = await s.ask('v4@victim.test', '2001:db8::2')
    assert.equal(over.status, 429)
    assert.equal(over.headers.get('retry-after'), '3600')
    assert.match(await over.text(), /Too many requests/)
    assert.equal(s.sent.length, 3)
    assert.equal((await s.ask('v5@victim.test', '2001:db8:1::1')).status, 200)
    assert.equal(s.lines.filter((l) => l.includes('2001:db8::/64')).length, 1, 'logged once per window')
    s.tick(3_600_000)
    assert.equal((await s.ask('v6@victim.test', '2001:db8::1')).status, 200)
    assert.equal(s.sent.length, 5)
  })

  it('caps all clients together, and a client over its own bound uses none of the shared budget', async () => {
    const s = await web({}, { perIp: 2, perAddress: 0, global: 4 })
    for (const n of [1, 2, 3, 4]) assert.equal((await s.ask('a@victim.test', '203.0.113.1')).status, n > 2 ? 429 : 200)
    for (const n of [1, 2]) assert.equal((await s.ask(`b${n}@victim.test`, `192.0.2.${n}`)).status, 200)
    assert.equal((await s.ask('c@victim.test', '192.0.2.9')).status, 429)
    assert.ok(s.lines.some((l) => l.includes('more than 4 requests in all')))
  })

  it('bounds the requests naming one address from many clients', async () => {
    const s = await web({}, { perIp: 0, perAddress: 2, global: 0 })
    assert.equal((await s.ask('Victim@Else.test', '192.0.2.1')).status, 200)
    assert.equal((await s.ask('victim@else.test', '192.0.2.2')).status, 200)
    assert.equal((await s.ask('victim@else.test', '192.0.2.3')).status, 429)
    assert.equal((await s.ask('other@else.test', '192.0.2.3')).status, 200)
  })

  it('counts before it looks: an over-limit answer is the same for members, strangers and unknown lists', async () => {
    const s = await web({}, { perIp: 1, perAddress: 0, global: 0 })
    await s.ask('x@else.test', '192.0.2.1')
    const answers = [
      await s.ask('alice@example.com', '192.0.2.1'),
      await s.ask('new@else.test', '192.0.2.1'),
      await s.ask('new@else.test', '192.0.2.1', {}, 'nolist@example.com'),
    ]
    assert.deepEqual(
      answers.map((r) => r.status),
      [429, 429, 429],
    )
    const bodies = await Promise.all(answers.map((r) => r.text()))
    assert.equal(new Set(bodies.map((b) => b.replace(/[^>]*@[^<]*/g, ''))).size, 1)
  })

  it('a bad address and a GET use none of the budget; without a client only the shared bounds apply', async () => {
    const s = await web({}, { perIp: 1, perAddress: 0, global: 2 })
    assert.equal((await s.ask('nope', '192.0.2.1')).status, 400)
    assert.equal((await s.pub('GET', '/lists/subscribe?l=team%40example.com')).status, 200)
    assert.equal((await s.ask('a@else.test', '192.0.2.1')).status, 200)
    const noClient = () =>
      s.pub(
        'POST',
        '/lists/subscribe',
        new URLSearchParams({ l: 'team@example.com', email: 'b@else.test' }).toString(),
        'application/x-www-form-urlencoded',
      )
    assert.equal((await noClient()).status, 200)
    assert.equal((await noClient()).status, 429)
  })
})

describe('lists admin API', () => {
  it('lists, reads, updates and deletes a mailing list', async () => {
    const s = await web()
    const all = (await (await s.admin('GET', '/api/v1/lists')).json()) as { items: { address: string; held: number }[] }
    assert.deepEqual(
      all.items.map((i) => [i.address, i.held]),
      [['team@example.com', 0]],
    )
    assert.equal((await s.admin('POST', '/api/v1/lists')).status, 405)
    const one = (await (await s.admin('GET', `/api/v1/lists/${LIST.id}`)).json()) as { members: string[] }
    assert.deepEqual(one.members, ['alice@example.com', 'bob@remote.test'])
    const put = await s.admin('PUT', `/api/v1/lists/${LIST.id}`, { subjectPrefix: '[t]' })
    assert.equal(((await put.json()) as { subjectPrefix: string }).subjectPrefix, '[t]')
    assert.equal((await s.admin('PUT', `/api/v1/lists/${LIST.id}`, { subjectPrefix: 'a\r\nb' })).status, 400)
    const bad = await s.admin('PUT', `/api/v1/lists/${LIST.id}`)
    assert.equal(bad.status, 400)
    assert.equal((await s.admin('GET', '/api/v1/lists/p-none')).status, 404)
    assert.equal((await s.admin('GET', '/api/v1/lists/%E0%A4%A')).status, 400)
    assert.equal((await s.admin('PATCH', `/api/v1/lists/${LIST.id}`)).status, 405)
    assert.equal((await s.admin('DELETE', `/api/v1/lists/${LIST.id}`)).status, 204)
    assert.equal((await s.admin('GET', `/api/v1/lists/${LIST.id}`)).status, 404)
    assert.equal((await s.admin('DELETE', `/api/v1/lists/${LIST.id}`)).status, 404)
    assert.equal((await s.admin('GET', `/api/v1/lists/${LIST.id}/held`)).status, 404)
    // a list principal becomes a mailing list with its first PUT
    assert.equal((await s.admin('PUT', `/api/v1/lists/${LIST.id}`, {})).status, 200)
  })

  it('saves the language of the list, reads it back and refuses an unknown one', async () => {
    const s = await web()
    const url = `/api/v1/lists/${LIST.id}`
    const read = async () => ((await (await s.admin('GET', url)).json()) as { settings: { language: string } }).settings
    assert.equal((await read()).language, '')
    const put = await s.admin('PUT', url, { language: 'fr' })
    assert.equal(((await put.json()) as { language: string }).language, 'fr-CA')
    assert.equal((await read()).language, 'fr-CA')
    assert.equal((await s.admin('PUT', url, { subjectPrefix: '[t]' })).status, 200)
    assert.equal((await read()).language, 'fr-CA')
    const refused = await s.admin('PUT', url, { language: 'klingon' })
    assert.equal(refused.status, 400)
    assert.match(((await refused.json()) as { detail: string }).detail, /^language: en or fr-CA/)
    assert.equal((await s.admin('PUT', url, { language: '' })).status, 200)
    assert.equal((await read()).language, '')
    const all = (await (await s.admin('GET', '/api/v1/lists')).json()) as { items: { language: string }[] }
    assert.equal(all.items[0]?.language, '')
  })

  it('lists every mailing list with the number of posts held on it; a decision changes it', async () => {
    const s = await web()
    await s.deliver('From: eve@else.test\r\n\r\nx\r\n', null, 'eve@else.test')
    await s.deliver('From: eve@else.test\r\n\r\ny\r\n', null, 'eve@else.test')
    const other = 'p-other' as PrincipalId
    await s.store.putSettings(listSettingsDefaults(other))
    await s.store.hold({
      list: other,
      sender: 'eve@else.test',
      senderName: null,
      subject: 'z',
      mailFrom: 'eve@else.test',
      remoteIp: null,
      bytes: Buffer.from('z'),
    })
    const counts = () =>
      s.admin('GET', '/api/v1/lists').then((r) => r.json() as Promise<{ items: { list: string; held: number }[] }>)
    assert.deepEqual(
      (await counts()).items.map((i) => [i.list, i.held]),
      [
        [other, 1],
        [LIST.id, 2],
      ],
    )
    assert.deepEqual(
      [...(await s.store.heldCounts())].sort(([a], [b]) => a.localeCompare(b)),
      [
        [other, 1],
        [LIST.id, 2],
      ],
    )
    // a decision is reflected
    const [first] = await s.store.held(LIST.id)
    await s.engine.reject(LIST.id, first?.id as string)
    assert.deepEqual(
      (await counts()).items.map((i) => [i.list, i.held]),
      [
        [other, 1],
        [LIST.id, 1],
      ],
    )
  })

  it('manages subscribers and decides held posts', async () => {
    const s = await web()
    const sub = `/api/v1/lists/${LIST.id}/subscribers/New%40Else.test`
    assert.equal((await s.admin('PUT', sub, {})).status, 204)
    assert.equal((await s.admin('PUT', sub, { status: 'gone' })).status, 400)
    assert.equal((await s.admin('PUT', `/api/v1/lists/${LIST.id}/subscribers/bad`, {})).status, 400)
    assert.equal((await s.admin('POST', sub)).status, 405)
    assert.equal((await s.admin('DELETE', sub)).status, 204)
    assert.equal((await s.admin('DELETE', sub)).status, 404)
    await s.deliver('From: eve@else.test\r\n\r\nx\r\n', null, 'eve@else.test')
    await s.deliver('From: eve@else.test\r\n\r\ny\r\n', null, 'eve@else.test')
    const [a, b] = await s.store.held(LIST.id)
    assert.equal((await s.admin('POST', `/api/v1/lists/${LIST.id}/held/${a?.id}/approve`)).status, 204)
    assert.equal((await s.admin('POST', `/api/v1/lists/${LIST.id}/held/${a?.id}/approve`)).status, 404)
    assert.equal((await s.admin('POST', `/api/v1/lists/${LIST.id}/held/${b?.id}/reject`)).status, 204)
    assert.equal((await s.admin('GET', `/api/v1/lists/${LIST.id}/nothing`)).status, 404)
  })

  it('lists held posts newest first with the sender, date, size and subject', async () => {
    const s = await web()
    const first = mail({ From: 'eve@else.test', Subject: 'First' }, 'one\r\n')
    await s.deliver(first, null, 'eve@else.test')
    s.tick(60_000)
    const second = mail({ From: '=?utf-8?q?J=C3=BCrgen?= <jurgen@else.test>', Subject: '=?utf-8?q?Zw=C3=B6lf?=' })
    await s.deliver(second, null, 'jurgen@else.test')
    const { held } = (await (await s.admin('GET', `/api/v1/lists/${LIST.id}`)).json()) as {
      held: { sender: string; senderName: string | null; subject: string; size: number; receivedAt: number }[]
    }
    assert.deepEqual(
      held.map((h) => [h.sender, h.senderName, h.subject, h.size, h.receivedAt]),
      [
        ['jurgen@else.test', 'Jürgen', 'Zwölf', Buffer.byteLength(second), 1_060_000],
        ['eve@else.test', null, 'First', Buffer.byteLength(first), 1_000_000],
      ],
    )
  })

  it('opens a held post: its headers, the text body and its attachments; reading it leaves it held', async () => {
    const s = await web()
    const raw = [
      'From: "Smith, John" <john@else.test>',
      'To: team@example.com',
      'Subject: =?utf-8?q?Caf=C3=A9?= plans',
      'Date: Sat, 12 Dec 2026 19:49:00 +0000',
      'Content-Type: multipart/mixed; boundary="b"',
      '',
      '--b',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Join us for tea?=3D',
      '--b',
      'Content-Type: application/pdf; name="plan.pdf"',
      'Content-Disposition: attachment; filename="plan.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      'JVBERi0xLjQK',
      '--b--',
      '',
    ].join('\r\n')
    await s.deliver(raw, null, 'john@else.test')
    const [held] = await s.store.held(LIST.id)
    const path = `/api/v1/lists/${LIST.id}/held/${held?.id as string}`
    const view = (await (await s.admin('GET', path)).json()) as Record<string, unknown>
    assert.equal(view.id, held?.id)
    assert.equal(view.sender, 'john@else.test')
    assert.equal(view.senderName, 'Smith, John')
    assert.equal(view.subject, 'Café plans')
    assert.equal(view.size, Buffer.byteLength(raw))
    assert.equal(view.from, '"Smith, John" <john@else.test>')
    assert.equal(view.to, 'team@example.com')
    assert.equal(view.date, 'Sat, 12 Dec 2026 19:49:00 +0000')
    assert.equal(view.text, 'Join us for tea?=')
    assert.equal(view.truncated, false)
    assert.deepEqual(view.attachments, [{ name: 'plan.pdf', type: 'application/pdf', size: 9 }])
    assert.equal((await s.store.held(LIST.id)).length, 1)
    assert.equal((await s.admin('GET', `/api/v1/lists/${LIST.id}/held/nope`)).status, 404)
    assert.equal((await s.admin('GET', `/api/v1/lists/${LIST.id}/held`)).status, 404)
    assert.equal((await s.admin('GET', `${path}/approve`)).status, 404)
    assert.equal((await s.admin('DELETE', path)).status, 404)
    assert.equal((await s.admin('POST', `${path}/approve`)).status, 204)
  })

  it('shows the text part of a text and HTML post, and an HTML-only post as text', async () => {
    const s = await web()
    const both = [
      'From: eve@else.test',
      'Subject: both',
      'Content-Type: multipart/alternative; boundary="a"',
      '',
      '--a',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'plain <body>',
      '--a',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>html <b>body</b></p>',
      '--a--',
      '',
    ].join('\r\n')
    await s.deliver(both, null, 'eve@else.test')
    const text = async () => {
      const view = (await (
        await s.admin('GET', `/api/v1/lists/${LIST.id}/held/${(await s.store.held(LIST.id))[0]?.id}`)
      ).json()) as { text: string; attachments: unknown[] }
      return { text: view.text, attachments: view.attachments }
    }
    assert.deepEqual(await text(), { text: 'plain <body>', attachments: [] })
    await s.store.takeHeld(LIST.id, (await s.store.held(LIST.id))[0]?.id as string)
    const html = mail(
      {
        From: 'eve@else.test',
        Subject: 'html',
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Transfer-Encoding': 'base64',
      },
      Buffer.from('<p>Hi <script>alert(1)</script>there</p>').toString('base64'),
    )
    await s.deliver(html, null, 'eve@else.test')
    assert.deepEqual(await text(), { text: 'Hi  there', attachments: [] })
  })

  it('a post that is only an attachment opens with no text, and missing headers read as empty', async () => {
    const s = await web()
    const only = mail(
      { From: 'eve@else.test', 'Content-Type': 'multipart/mixed; boundary="b"' },
      '--b\r\nContent-Type: application/pdf; name="plan.pdf"\r\n\r\n%PDF-1.4\r\n--b--\r\n',
    )
    await s.deliver(only, null, 'eve@else.test')
    const view = (await (
      await s.admin('GET', `/api/v1/lists/${LIST.id}/held/${(await s.store.held(LIST.id))[0]?.id}`)
    ).json()) as { to: string; date: string; text: string; truncated: boolean; attachments: unknown[] }
    assert.deepEqual([view.to, view.date, view.text, view.truncated], ['', '', '', false])
    assert.deepEqual(view.attachments, [{ name: 'plan.pdf', type: 'application/pdf', size: 8 }])
  })

  it('cuts a text body over a megabyte', async () => {
    const s = await web()
    const big = 'x'.repeat(1024 * 1024 + 10)
    await s.deliver(mail({ From: 'eve@else.test', 'Content-Type': 'text/plain' }, big), null, 'eve@else.test')
    const view = (await (
      await s.admin('GET', `/api/v1/lists/${LIST.id}/held/${(await s.store.held(LIST.id))[0]?.id}`)
    ).json()) as { text: string; truncated: boolean }
    assert.equal(view.truncated, true)
    assert.equal(view.text, 'x'.repeat(1024 * 1024))
  })

  it('a held post whose stored message cannot be read opens as unavailable', async () => {
    const s = await web()
    await s.deliver(mail({ From: 'eve@else.test' }), null, 'eve@else.test')
    const [held] = await s.store.held(LIST.id)
    await s.db.run("UPDATE list_held SET message = '!!!!' WHERE id = $1", [held?.id as string])
    const view = (await (await s.admin('GET', `/api/v1/lists/${LIST.id}/held/${held?.id as string}`)).json()) as {
      sender: string
      text: string | null
      attachments: unknown[]
    }
    assert.equal(view.sender, 'eve@else.test')
    assert.equal(view.text, null)
    assert.deepEqual(view.attachments, [])
  })

  it('names a list gone from the directory by its id, and lets a directory failure through', async () => {
    const s = await web()
    await s.store.putSettings({ ...((await s.store.settings(LIST.id)) as ListSettings), list: 'p-gone' as never })
    const all = (await (await s.admin('GET', '/api/v1/lists')).json()) as { items: { name: string; address: null }[] }
    assert.deepEqual(
      all.items.map((i) => [i.name, i.address]).sort(),
      [
        ['Team', 'team@example.com'],
        ['p-gone', null],
      ].sort(),
    )
    s.directory.principal = async () => {
      throw new Error('directory down')
    }
    await assert.rejects(s.admin('GET', `/api/v1/lists/${LIST.id}`), /directory down/)
  })
})
