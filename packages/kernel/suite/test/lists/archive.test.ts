import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  type StoreService,
} from '#store'
import { ArchiveMailbox } from '../../src/lists/archive.ts'
import { mboxEntry } from '../../src/lists/archive-http.ts'
import { obscure, threadList } from '../../src/lists/archive-render.ts'
import { listSettings, type ListSettings } from '../../src/lists/settings.ts'
import { listsPublicHandler } from '../../src/lists/web.ts'
import { archiveFixture } from './archive-fixture.ts'
import { LIST, mail } from './support.ts'

const DEC = Date.UTC(2026, 11, 9, 12)
const NOV = Date.UTC(2026, 10, 3, 9)

const closers: (() => Promise<void>)[] = []
after(async () => {
  for (const c of closers) await c()
})

async function setup(settings: Parameters<typeof archiveFixture>[0] = {}) {
  const a = await archiveFixture(settings)
  closers.push(a.close)
  return a
}

const ROOT = mail(
  { From: 'Alice <alice@example.com>', Subject: 'Plans', 'Message-ID': '<root/1@example.com>' },
  'Hi all, mail me at alice.smith@example.com or see https://example.com/plan.\n> quoted line',
)
const REPLY = mail(
  {
    From: 'bob@remote.test',
    Subject: 'Re: Plans',
    'Message-ID': '<r1@remote.test>',
    'In-Reply-To': '<root/1@example.com>',
    References: '<root/1@example.com>',
  },
  'Sounds good.\nFrom the start, yes.',
)
const SECRET = mail(
  { From: 'carol@example.com', Subject: 'Private', 'Message-ID': '<s1@example.com>', 'X-No-Archive': 'yes' },
  'Do not keep this plans note.',
)
const OLD = mail({ From: 'dave@example.com', Subject: 'Older', 'Message-ID': '<o1@example.com>' }, 'November.')

describe('web archive pages', () => {
  it('lists months, threads a month, shows a thread and a message by Message-ID, and searches', async () => {
    const a = await setup({ description: 'Team talk' })
    await a.post(OLD, NOV)
    await a.post(ROOT, DEC)
    await a.post(REPLY, DEC + 60_000)
    await a.post(SECRET, DEC + 120_000)

    const redirect = await a.get('/lists/team@example.com/archive')
    assert.equal(redirect.res.status, 301)
    assert.equal(redirect.res.headers.get('location'), '/lists/team@example.com/archive/')

    const index = await a.get('/lists/team@example.com/archive/')
    assert.equal(index.res.status, 200)
    assert.match(index.text, /<p>Team talk<\/p>/)
    assert.match(
      index.text,
      /<a href="\/lists\/team@example\.com\/archive\/2026-12">December 2026<\/a><\/td><td class="n">2<\/td>.*November 2026<\/a><\/td><td class="n">1</,
    )
    assert.match(index.text, /href="\/lists\/team@example\.com\/archive\/2026-12\.mbox"/)
    assert.equal(index.res.headers.get('cache-control'), 'public, no-cache')
    assert.match(index.res.headers.get('content-security-policy') as string, /default-src 'none'/)

    const month = await a.get('/lists/team@example.com/archive/2026-12')
    assert.match(
      month.text,
      /<ul class="threads"><li><a href="\/lists\/team@example\.com\/archive\/msg\/root%2F1@example\.com">Plans<\/a> <span class="meta">Alice, Dec 9, 2026, 12:00 PM UTC<\/span><ul><li><a href="[^"]+\/msg\/r1@remote\.test">Re: Plans<\/a> <span class="meta">bo…@remote\.test, /,
    )
    assert.doesNotMatch(month.text, /Private/)

    const msg = await a.get('/lists/team@example.com/archive/msg/root%2F1@example.com')
    assert.equal(msg.res.status, 200)
    assert.match(msg.text, /<h1>Plans<\/h1>/)
    assert.match(msg.text, /Alice &lt;al…@example\.com&gt;/)
    assert.match(msg.text, /mail me at al…@example\.com or see <a href="https:\/\/example\.com\/plan"/)
    assert.match(msg.text, /<span class="q">&gt; quoted line<\/span>/)
    assert.doesNotMatch(msg.text, /alice@example|alice\.smith/)

    const thread = await a.get('/lists/team@example.com/archive/thread/r1@remote.test')
    assert.match(
      thread.text,
      /<h1>Plans<\/h1><article><h2>Plans<\/h2>[\s\S]*<article class="reply" style="--depth:1"><h2>Re: Plans/,
    )

    const found = await a.get('/lists/team@example.com/archive/search?q=plans')
    assert.match(found.text, /Re: Plans/)
    assert.doesNotMatch(found.text, /Private/)
    assert.match(found.text, /value="plans"/)
    assert.match((await a.get('/lists/team@example.com/archive/search?q=zebra')).text, /Nothing found/)
    assert.match((await a.get('/lists/team@example.com/archive/search')).text, /Type a word/)

    for (const path of [
      'msg/s1@example.com',
      'thread/s1@example.com',
      'msg/none@example.com',
      'msg/%E0%A4%A',
      `msg/${'x'.repeat(999)}`,
      '2026-01',
      '2026-13',
      'other',
      'msg',
    ])
      assert.equal((await a.get(`/lists/team@example.com/archive/${path}`)).res.status, 404, path)
  })

  it('shows a post without From, Subject or Message-ID, without a permalink', async () => {
    const a = await setup()
    await a.post('X-Mailer: x\n\nbare', DEC)
    const { text } = await a.get('/lists/team@example.com/archive/2026-12')
    assert.match(text, /<li>\(no subject\) <span class="meta">unknown, Dec 9, 2026, 12:00 PM UTC<\/span><\/li>/)
  })

  it('caches each page by ETag until the mailbox changes', async () => {
    const a = await setup()
    await a.post(ROOT, DEC)
    const first = await a.get('/lists/team@example.com/archive/')
    const etag = first.res.headers.get('etag') as string
    assert.match(etag, /^"\d+-\d+-[\w-]{16}"$/)
    const again = await a.get('/lists/team@example.com/archive/', { 'if-none-match': `W/${etag}` })
    assert.equal(again.res.status, 304)
    assert.equal(again.text, '')
    await a.post(REPLY, DEC + 1000)
    const posted = await a.get('/lists/team@example.com/archive/', { 'if-none-match': etag })
    assert.equal(posted.res.status, 200)
    await a.store.putSettings(listSettings({ description: 'new' }, (await a.store.settings(LIST.id)) as ListSettings))
    const changed = await a.get('/lists/team@example.com/archive/')
    assert.notEqual(changed.res.headers.get('etag'), posted.res.headers.get('etag'))
  })
})

describe('web archive links', () => {
  it('escapes the Message-ID in the whole-thread link', async () => {
    const a = await setup()
    await a.post(mail({ From: 'eve@example.com', Subject: 'amp', 'Message-ID': '<a&b@example.com>' }, 'x'), DEC)
    const { text } = await a.get('/lists/team@example.com/archive/msg/a&b@example.com')
    assert.match(text, /href="\/lists\/team@example\.com\/archive\/thread\/a%26b@example\.com">Whole thread/)
  })
})

describe('web archive thread list', () => {
  it('stops indenting after eight levels of replies, so a long thread fits a phone', () => {
    const post = (n: number) => ({
      uid: n as never,
      messageId: `m${n}@example.com`,
      subject: `Post ${n}`,
      from: { name: null, address: 'a@example.com' },
      date: DEC,
    })
    const chain = (n: number, last: number): { message: ReturnType<typeof post>; children: unknown[] } => ({
      message: post(n),
      children: n === last ? [] : [chain(n + 1, last)],
    })
    const f = { locale: 'en-US' as never, title: 'Team', base: '/lists/team@example.com/archive/' }
    const html = threadList(f, [chain(0, 12)] as never)
    assert.equal(html.match(/<ul>/g)?.length, 8)
    assert.equal(html.match(/<ul class="flat">/g)?.length, 4)
    assert.equal(html.match(/<ul class="threads">/g)?.length, 1)
  })
})

describe('web archive months', () => {
  it('counts the posts per month once per mailbox change, not on every request', async () => {
    const a = await setup()
    await a.post(OLD, NOV)
    await a.post(ROOT, DEC)
    assert.match((await a.get('/lists/team@example.com/archive/')).text, /December 2026<\/a><\/td><td class="n">1</)
    const read = a.counts.fetchMeta
    await a.get('/lists/team@example.com/archive/')
    assert.equal(a.counts.fetchMeta, read)
    await a.post(REPLY, DEC + 1000)
    assert.match((await a.get('/lists/team@example.com/archive/')).text, /December 2026<\/a><\/td><td class="n">2</)
    assert.ok(a.counts.fetchMeta > read)
  })
})

describe('web archive access', () => {
  it('is off unless the list keeps an archive and turned the web archive on', async () => {
    // archiveAccess undefined: the default, so a list keeping an archive stays off the web until asked
    for (const s of [{ archiveAccess: undefined }, { archiveAccess: 'off' }, { archive: false }]) {
      const a = await setup(s)
      assert.equal((await a.get('/lists/team@example.com/archive/')).res.status, 404)
    }
    const accountless = await archiveFixture({}, LIST)
    closers.push(accountless.close)
    assert.equal((await accountless.get('/lists/team@example.com/archive/')).res.status, 404)
    const a = await setup()
    const empty = await a.get('/lists/team@example.com/archive/')
    assert.equal(empty.res.status, 200)
    assert.match(empty.text, /No posts yet/)
    assert.equal((await a.get('/lists/nobody@example.com/archive/')).res.status, 404)
    assert.match((await a.get('/lists/nobody@example.com/archive/')).text, /<title>Not found<\/title>/)
    assert.match(empty.text, /<title>Team archive<\/title>/)
    assert.equal((await a.get('/lists/%E0%A4%A/archive/')).res.status, 404)
    assert.equal(a.viewers.length, 0)
  })

  it('members only: asks a stranger to sign in, refuses a non-member, lets members and owners read', async () => {
    const a = await setup({ archiveAccess: 'members' })
    await a.post(ROOT, DEC)
    const signedOut = await a.get('/lists/team@example.com/archive/2026-12')
    assert.equal(signedOut.res.status, 403)
    assert.match(signedOut.text, /<title>Members only<\/title>/)
    assert.match(signedOut.text, /<a href="\/webmail\/">Sign in<\/a>/)
    assert.doesNotMatch(signedOut.text, /Plans/)
    a.setViewer(['zed@example.com'])
    const stranger = await a.get('/lists/team@example.com/archive/2026-12')
    assert.equal(stranger.res.status, 403)
    assert.doesNotMatch(stranger.text, /Plans|Sign in/)
    for (const who of ['alice@example.com', 'owner@example.com']) {
      a.setViewer([who])
      const ok = await a.get('/lists/team@example.com/archive/2026-12')
      assert.equal(ok.res.status, 200, who)
      assert.match(ok.text, /Plans/)
      assert.equal(ok.res.headers.get('cache-control'), 'private, no-cache')
      assert.equal(ok.res.headers.get('vary'), 'Accept-Language, cookie, authorization')
    }
  })

  it('takes GET only, and is 404 where no archive handler is wired', async () => {
    const a = await setup()
    const res = await a.get('/lists/team@example.com/archive/', {}, 'POST')
    assert.equal(res.res.status, 405)
    assert.equal(res.res.headers.get('allow'), 'GET')
    const bare = listsPublicHandler({
      engine: {} as never,
      store: a.store,
      directory: {} as never,
      url: 'https://mail.example.com',
    })
    const r = await bare(
      new Request('https://mail.example.com/lists/team@example.com/archive/'),
      AbortSignal.timeout(1000),
    )
    assert.equal(r.status, 404)
    await r.text()
  })
})

describe('web archive HTML posts', () => {
  it('shows an HTML post as text, with the HTML left to the archive script: works without scripts', async () => {
    const a = await setup()
    await a.post(
      [
        'From: Eve <eve@example.com>',
        'Subject: Shiny',
        'Message-ID: <h1@example.com>',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p onclick="steal()">Hi <a href="mailto:eve.long@example.com">eve.long&#64;example.com</a></p>',
        '<script>steal()</script><img src="https://tracker.test/pixel.gif">',
      ].join('\n'),
      DEC,
    )
    const { res, text } = await a.get('/lists/team@example.com/archive/msg/h1@example.com')
    assert.match(res.headers.get('content-security-policy') as string, /script-src 'self';/)
    assert.match(text, /<script src="\/lists\/team@example\.com\/archive\/archive\.js" defer><\/script>/)
    const post =
      /<div class="post" data-frame-title="Message" data-html="([^"]*)"><div class="text">([^<]*)<\/div><\/div>/.exec(
        text,
      )
    assert.ok(post)
    assert.equal(post[2], 'Hi ev…@example.com')
    assert.match(
      post[1] as string,
      /^&lt;p onclick=&quot;steal\(\)&quot;&gt;Hi &lt;a href=&quot;mailto:ev…@example\.com&quot;/,
    )
    assert.doesNotMatch(text, /<iframe|eve\.long|eve@example/)

    const script = await a.get('/lists/team@example.com/archive/archive.js')
    assert.equal(script.res.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.match(script.text, /DOMPurify/)
    const again = await a.get('/lists/team@example.com/archive/archive.js', {
      'if-none-match': script.res.headers.get('etag') as string,
    })
    assert.equal(again.res.status, 304)
  })

  it('shows the text alternative of a multipart post and offers its HTML part', async () => {
    const a = await setup()
    await a.post(
      [
        'From: f@example.com',
        'Subject: Both',
        'Message-ID: <alt@example.com>',
        'Content-Type: multipart/alternative; boundary=a',
        '',
        '--a',
        'Content-Type: text/plain',
        '',
        'plain words',
        '--a',
        'Content-Type: text/html',
        '',
        '<p>rich words</p>',
        '--a--',
      ].join('\n'),
      DEC,
    )
    await a.post(ROOT, DEC + 60_000)
    const { text } = await a.get('/lists/team@example.com/archive/msg/alt@example.com')
    assert.match(
      text,
      /<div class="post" data-frame-title="Message" data-html="&lt;p&gt;rich words&lt;\/p&gt;"><div class="text">plain words<\/div><\/div>/,
    )
    const plain = await a.get('/lists/team@example.com/archive/msg/root/1@example.com')
    assert.doesNotMatch(plain.text, /<script|data-html/)
  })

  it('cuts an oversized part and lists attachments', async () => {
    const a = await setup()
    await a.post(
      [
        'From: f@example.com',
        'Subject: Big',
        'Message-ID: <big@example.com>',
        'Content-Type: multipart/mixed; boundary=b',
        '',
        '--b',
        'Content-Type: multipart/alternative; boundary=a',
        '',
        '--a',
        'Content-Type: text/plain',
        '',
        'x'.repeat(1024 * 1024 + 10),
        '--a',
        'Content-Type: text/html',
        '',
        '<p>html</p>',
        '--a--',
        '--b',
        'Content-Type: image/png',
        '',
        'PNG',
        '--b',
        'Content-Type: application/octet-stream',
        'Content-Disposition: attachment',
        '',
        'blob',
        '--b',
        'Content-Type: application/pdf; name="report.pdf"',
        'Content-Disposition: attachment; filename="report.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        'JVBERi0=',
        '--b--',
      ].join('\n'),
      DEC,
    )
    const { text } = await a.get('/lists/team@example.com/archive/msg/big@example.com')
    assert.match(text, /cut short here/)
    assert.match(
      text,
      /<ul class="files"><li>unnamed \(image\/png, \d B\)<\/li><li>unnamed \(application\/octet-stream, \d B\)<\/li><li>report\.pdf \(application\/pdf, \d B\)<\/li><\/ul>/,
    )
    assert.doesNotMatch(text, /<iframe/)
  })

  it('obscures addresses with a linear scan', () => {
    assert.equal(obscure('to a@b.co, bob.x@mail.example.org.'), 'to …@b.co, bo…@mail.example.org.')
    assert.equal(obscure('user@localhost and @x.com and a@…@c.d'), 'user@localhost and @x.com and a@…@c.d')
    assert.equal(obscure('alice@example.com', '...'), 'al...@example.com')
    const started = performance.now()
    obscure(`${'a'.repeat(50_000)}@`.repeat(4))
    assert.ok(performance.now() - started < 1000)
  })
})

describe('web archive mbox', () => {
  it('serves a month as mboxrd; a public archive obscures addresses but keeps Message-IDs', async () => {
    const a = await setup()
    await a.post(ROOT, DEC)
    await a.post(REPLY, DEC + 60_000)
    await a.post(SECRET, DEC + 120_000)
    const { res, text } = await a.get('/lists/team@example.com/archive/2026-12.mbox')
    assert.equal(res.headers.get('content-type'), 'application/mbox')
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="team-2026-12.mbox"')
    assert.match(text, /^From MAILER-DAEMON Wed Dec {2}9 12:00:00 2026\nFrom: Alice <al\.\.\.@example\.com>\n/)
    assert.match(text, /\nMessage-ID: <root\/1@example\.com>\n/)
    assert.match(text, /\nIn-Reply-To: <root\/1@example\.com>\n/)
    assert.match(text, /\n>From the start, yes\.\n/)
    assert.doesNotMatch(text, /\r|Private|alice@|alice\.smith@/)
    assert.equal(text.match(/^From MAILER-DAEMON /gm)?.length, 2)
    assert.equal((await a.get('/lists/team@example.com/archive/2026-01.mbox')).text, '')
  })

  it('closes the mailbox when the download stops early', async () => {
    const a = await setup({ archiveAccess: 'members' })
    a.setViewer(['alice@example.com'])
    await a.post(ROOT, DEC)
    await a.post(REPLY, DEC + 60_000)
    const res = await a.handler(new Request('https://mail.example.com/lists/team@example.com/archive/2026-12.mbox'))
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    assert.match(Buffer.from((await reader.read()).value as Uint8Array).toString(), /From: Alice <alice@example\.com>/)
    await reader.cancel()
    assert.equal((await a.get('/lists/team@example.com/archive/2026-12')).res.status, 200)
  })

  it('keeps a members-only archive as stored', () => {
    const raw = Buffer.from('From: alice@example.com\r\nSubject: x\r\n\r\nFrom here\r\n>From there')
    assert.equal(
      mboxEntry(DEC, raw, false),
      'From MAILER-DAEMON Wed Dec  9 12:00:00 2026\nFrom: alice@example.com\nSubject: x\n\n>From here\n>>From there\n\n',
    )
    assert.equal(
      mboxEntry(DEC, Buffer.from('Subject: no body'), true),
      'From MAILER-DAEMON Wed Dec  9 12:00:00 2026\nSubject: no body\n\n',
    )
  })

  it('opens no archive account without an INBOX', async () => {
    const service = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
      defaultMailboxes: [],
    })
    await service.ensureAccount('x' as AccountId)
    assert.equal(await ArchiveMailbox.open(service, 'x' as AccountId), null)
    const failing: StoreService = {
      ...service,
      async open(account) {
        const store = await service.open(account)
        return { ...store, close: () => store.close(), mailboxes: () => Promise.reject(new Error('store down')) }
      },
    }
    await assert.rejects(ArchiveMailbox.open(failing, 'x' as AccountId), /store down/)
    await service.close()
  })
})
