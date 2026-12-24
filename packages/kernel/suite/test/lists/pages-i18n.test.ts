import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { loadCatalogs } from 'haraka/i18n'
import { monthName, sayIn, when } from '../../src/lists/archive-render.ts'
import { languageOfRequest } from '../../src/i18n-server.ts'
import type { PageLanguageOptions } from '../../src/lists/page-language.ts'
import { listsPublicHandler } from '../../src/lists/web.ts'
import { listMac } from '../../src/lists/tokens.ts'
import { archiveFixture } from './archive-fixture.ts'
import { LIST, mail, setup } from './support.ts'

const NB = '\u00a0'
const DEC = Date.UTC(2026, 11, 9, 12)
const FR = { 'accept-language': 'fr-CA' }
const closers: (() => Promise<void>)[] = []
after(async () => {
  for (const c of closers) await c()
})

const ROOT = mail(
  { From: 'Alice <alice@example.com>', Subject: 'Plans', 'Message-ID': '<root@example.com>' },
  'Hi all.',
)
const ARCHIVE = '/lists/team@example.com/archive/'

async function archive(settings: Parameters<typeof archiveFixture>[0] = {}, languages: PageLanguageOptions = {}) {
  const a = await archiveFixture(settings, undefined, languages)
  closers.push(a.close)
  await a.post(ROOT, DEC)
  return a
}

const lang = (text: string) => /<html lang="([^"]+)"/.exec(text)?.[1]

describe('the archive pages follow the language of the request', () => {
  it('says English with the language headers when the request names none', async () => {
    const a = await archive()
    const { res, text } = await a.get(`${ARCHIVE}2026-12`)
    assert.equal(lang(text), 'en')
    assert.equal(res.headers.get('content-language'), 'en')
    assert.equal(res.headers.get('vary'), 'Accept-Language')
    assert.match(text, /<a class="list" href="[^"]+">Team archive<\/a>/)
    assert.match(text, /Alice, Dec 9, 2026, 12:00 PM UTC/)
    assert.match(text, /Download 2026-12\.mbox/)
  })

  it('writes French pages, dates, months and the numbers of a month in French', async () => {
    const a = await archive()
    const index = await a.get(ARCHIVE, FR)
    assert.equal(lang(index.text), 'fr-CA')
    assert.equal(index.res.headers.get('content-language'), 'fr-CA')
    assert.equal(index.res.headers.get('vary'), 'Accept-Language')
    assert.match(index.text, /<th>Mois<\/th><th class="n">Messages<\/th><th>Téléchargement<\/th>/)
    assert.match(index.text, />décembre 2026<\/a>/)
    assert.match(index.text, new RegExp(`Archives${NB}: Team`))
    const month = await a.get(`${ARCHIVE}2026-12`, FR)
    assert.match(month.text, /<h1>décembre 2026<\/h1>/)
    assert.match(month.text, /Alice, 9 déc\. 2026, 12 h 00 UTC/)
    assert.match(month.text, /Télécharger 2026-12\.mbox/)
    assert.match(month.text, /aria-label="Rechercher dans les archives"/)
    assert.match(month.text, /Les adresses sont abrégées/)
    assert.doesNotMatch(month.text, /Addresses are shortened|Download|Search/)
  })

  it('writes the count of a busy month with the digit groups of the language', async () => {
    const a = await archive()
    for (let i = 0; i < 1000; i++)
      await a.post(mail({ From: 'f@example.com', 'Message-ID': `<b${i}@example.com>` }, 'x'), DEC + i + 1)
    assert.match((await a.get(ARCHIVE)).text, /<td class="n">1,001<\/td>/)
    assert.match((await a.get(ARCHIVE, FR)).text, new RegExp(`<td class="n">1${NB}001</td>`))
  })

  it('says a message page, a search and an empty search in French', async () => {
    const a = await archive()
    const msg = await a.get(`${ARCHIVE}msg/root@example.com`, FR)
    assert.match(msg.text, /lien permanent/)
    assert.match(msg.text, /Toute la conversation/)
    const search = await a.get(`${ARCHIVE}search?q=nothing`, FR)
    assert.match(search.text, new RegExp(`<h1>Recherche${NB}: nothing</h1>`))
    assert.match(search.text, /Aucun résultat\./)
    assert.match((await a.get(`${ARCHIVE}search`, FR)).text, /Saisissez un mot ou une expression/)
    assert.match((await a.get(ARCHIVE, FR)).text, /<h1>Team<\/h1>/)
  })

  it('names the placeholders of a post without subject, author or file name in French', async () => {
    const a = await archive()
    await a.post(
      [
        'Content-Type: multipart/mixed; boundary=b',
        '',
        '--b',
        'Content-Type: text/plain',
        '',
        'body',
        '--b',
        'Content-Type: image/png',
        '',
        'x'.repeat(1536),
        '--b--',
      ].join('\n'),
      DEC + 60_000,
    )
    const month = await a.get(`${ARCHIVE}2026-12`, FR)
    assert.match(month.text, /\(sans objet\) <span class="meta">source inconnue, /)
    const en = await a.get(`${ARCHIVE}2026-12`)
    assert.match(en.text, /\(no subject\) <span class="meta">unknown, /)
  })

  it('writes sizes in the language: KB in English, Ko with a decimal comma in French', async () => {
    const a = await archive()
    const raw = [
      'From: f@example.com',
      'Subject: Files',
      'Message-ID: <files@example.com>',
      'Content-Type: multipart/mixed; boundary=b',
      '',
      '--b',
      'Content-Type: text/plain',
      '',
      'body',
      '--b',
      'Content-Type: image/png',
      'Content-Disposition: attachment',
      '',
      'x'.repeat(1700),
      '--b--',
    ].join('\n')
    await a.post(raw, DEC + 1000)
    const path = `${ARCHIVE}msg/files@example.com`
    assert.match((await a.get(path)).text, /<li>unnamed \(image\/png, 1\.7 KB\)<\/li>/)
    assert.match((await a.get(path, FR)).text, new RegExp(`<li>sans nom \\(image/png, 1,7${NB}Ko\\)</li>`))
  })

  it('passes the frame title of an HTML post in the page, in the language of the page', async () => {
    const a = await archive()
    await a.post(
      [
        'From: e@example.com',
        'Subject: Rich',
        'Message-ID: <rich@example.com>',
        'Content-Type: text/html',
        '',
        '<p>x</p>',
      ].join('\n'),
      DEC + 2000,
    )
    const path = `${ARCHIVE}msg/rich@example.com`
    assert.match((await a.get(path)).text, /<div class="post" data-frame-title="Message" /)
    assert.match(
      (await a.get(`${path}?lang=en-XA`)).text,
      /<div class="post" data-frame-title="\[[^"]*Ṁéššáĝé[^"]*\]" /,
    )
  })

  it('shows the members-only sentence in French word order, with its two links', async () => {
    const a = await archive({ archiveAccess: 'members' })
    const stranger = await a.get(`${ARCHIVE}2026-12`, FR)
    assert.equal(stranger.res.status, 403)
    assert.match(
      stranger.text,
      /<p>Ces archives sont réservées aux membres de la liste team@example\.com\. <a href="\/webmail\/">Connectez-vous<\/a>, puis <a href="[^"]+">ouvrez-les de nouveau<\/a>\.<\/p>/,
    )
    assert.match(stranger.text, /<h1>Réservé aux membres<\/h1>/)
    assert.equal(stranger.res.headers.get('content-language'), 'fr-CA')
    a.setViewer(['bob@else.test'])
    assert.match(
      (await a.get(`${ARCHIVE}2026-12`, FR)).text,
      /Ces archives sont réservées aux membres de la liste team@example\.com\.<\/p>/,
    )
  })

  it('writes the page of a public language ?lang= asks for, also the pseudo-language that checks layouts', async () => {
    const a = await archive()
    const pseudo = await a.get(`${ARCHIVE}2026-12?lang=en-XA`)
    assert.equal(pseudo.res.headers.get('content-language'), 'en')
    assert.equal(lang(pseudo.text), 'en')
    assert.match(pseudo.text, /aria-label="\[[^"]*Šéáŕçĥ[^"]*\]"/)
    const explicit = await a.get(`${ARCHIVE}2026-12?lang=fr`, { 'accept-language': 'en' })
    assert.equal(lang(explicit.text), 'fr-CA')
  })
})

describe('whose language a list archive is in', () => {
  it('the list language beats the browser, ?lang= beats the list, the browser beats the domain', async () => {
    const domain: PageLanguageOptions = { domainLanguage: async () => 'fr-CA' }
    const listed = await archive({ language: 'fr-CA' })
    assert.equal(lang((await listed.get(`${ARCHIVE}2026-12`, { 'accept-language': 'en' })).text), 'fr-CA')
    assert.equal(lang((await listed.get(`${ARCHIVE}2026-12?lang=en`, FR)).text), 'en')
    const plain = await archive({}, domain)
    assert.equal(lang((await plain.get(`${ARCHIVE}2026-12`)).text), 'fr-CA')
    assert.equal(lang((await plain.get(`${ARCHIVE}2026-12`, { 'accept-language': 'en' })).text), 'en')
    const both = await archive({ language: 'en' }, domain)
    assert.equal(lang((await both.get(`${ARCHIVE}2026-12`)).text), 'en')
  })

  it('reads the domain of the list address and the server default through the language service', async () => {
    const asked: string[] = []
    const languages: PageLanguageOptions = {
      domainLanguage: async (domain) => {
        asked.push(domain)
        return null
      },
      languageOf: () => ({ forRequest: (request, options) => languageOfRequest(request, 'fr-CA', options) }),
    }
    const a = await archive({}, languages)
    assert.equal(lang((await a.get(`${ARCHIVE}2026-12`)).text), 'fr-CA')
    assert.deepEqual([...new Set(asked)], ['example.com'])
  })

  it('answers a missing archive the same in every language: the list language shows only on pages it owns', async () => {
    const off = await archive({ archive: false, language: 'fr-CA' })
    const absent = await archive({ archive: true, language: 'en' })
    const hidden = await off.get(`${ARCHIVE}2026-12`, { 'accept-language': 'en' })
    const unknown = await absent.get('/lists/nobody@example.com/archive/2026-12', { 'accept-language': 'en' })
    assert.equal(hidden.res.status, 404)
    assert.equal(hidden.text, unknown.text)
    assert.equal(lang(hidden.text), 'en')
    assert.match(
      (await off.get('/lists/nobody@example.com/archive/', FR)).text,
      /Page introuvable|Il n’y a pas d’archives ici\./,
    )
  })
})

describe('caches and validators keep the languages apart', () => {
  it('the ETag follows the resolved language, never the raw header', async () => {
    const a = await archive()
    const en = (await a.get(`${ARCHIVE}2026-12`)).res.headers.get('etag') as string
    const fr = (await a.get(`${ARCHIVE}2026-12`, FR)).res.headers.get('etag') as string
    assert.notEqual(en, fr)
    for (const header of ['fr', 'fr-FR, en;q=0.5', 'de, fr;q=0.8', 'FR-ca']) {
      assert.equal(
        (await a.get(`${ARCHIVE}2026-12`, { 'accept-language': header })).res.headers.get('etag'),
        fr,
        header,
      )
    }
    for (const header of ['en-GB', 'de', '*']) {
      assert.equal(
        (await a.get(`${ARCHIVE}2026-12`, { 'accept-language': header })).res.headers.get('etag'),
        en,
        header,
      )
    }
  })

  it('a validator from another language never gives a 304; the same language does, with the language headers', async () => {
    const a = await archive()
    const en = (await a.get(`${ARCHIVE}2026-12`)).res.headers.get('etag') as string
    const other = await a.get(`${ARCHIVE}2026-12`, { ...FR, 'if-none-match': en })
    assert.equal(other.res.status, 200)
    assert.match(other.text, /décembre 2026/)
    const same = await a.get(`${ARCHIVE}2026-12`, { 'if-none-match': en })
    assert.equal(same.res.status, 304)
    assert.equal(same.res.headers.get('vary'), 'Accept-Language')
    assert.equal(same.res.headers.get('content-language'), 'en')
  })

  it('a members-only archive varies on the language and the credentials', async () => {
    const a = await archive({ archiveAccess: 'members' })
    a.setViewer(['alice@example.com'])
    const ok = await a.get(`${ARCHIVE}2026-12`, FR)
    assert.equal(ok.res.status, 200)
    assert.equal(ok.res.headers.get('vary'), 'Accept-Language, cookie, authorization')
    assert.equal(ok.res.headers.get('cache-control'), 'private, no-cache')
  })

  it('the archive script does not depend on the language', async () => {
    const a = await archive()
    const script = await a.get(`${ARCHIVE}archive.js`, FR)
    assert.equal(script.res.status, 200)
    assert.equal(script.res.headers.get('vary'), null)
  })
})

describe('the page messages in French', () => {
  it('count and order: a thread of more posts than shown, with grouped numbers', async () => {
    await loadCatalogs('fr-CA', ['list-pages'])
    assert.equal(
      sayIn('fr-CA')('thread.truncated', { shown: 50, total: 1234 }),
      `Les 50 premiers messages sur 1${NB}234 sont affichés. Voici la liste complète${NB}:`,
    )
    assert.equal(
      sayIn('en')('thread.truncated', { shown: 50, total: 1234 }),
      'The first 50 of 1,234 posts are shown; all of them:',
    )
  })

  it('escapes what comes from outside, once', async () => {
    await loadCatalogs('fr-CA', ['list-pages'])
    assert.equal(sayIn('en')('unsubscribe.ask', { address: '<b>&"x' }), 'Unsubscribe &lt;b&gt;&amp;&quot;x?')
    assert.equal(sayIn('en')('home.closed'), 'Subscription is closed: the list&#39;s owners add members.')
  })

  it('formats dates and months with the locale of the page, in UTC', async () => {
    assert.equal(when(Date.UTC(2026, 11, 31, 23, 30), 'en'), 'Dec 31, 2026, 11:30 PM UTC')
    assert.equal(when(Date.UTC(2026, 11, 31, 23, 30), 'fr-CA'), '31 déc. 2026, 23 h 30 UTC')
    assert.equal(monthName('2026-03', 'en'), 'March 2026')
    assert.equal(monthName('2026-03', 'fr-CA'), 'mars 2026')
    assert.equal(monthName('2027-01', 'fr-CA'), 'janvier 2027')
  })
})

const URLENC = 'application/x-www-form-urlencoded'

async function pages(settings: Record<string, unknown> = {}, limits?: Parameters<typeof setup>[2]) {
  const s = await setup(settings, {}, limits)
  closers.push(s.close)
  const handler = listsPublicHandler({
    engine: s.engine,
    store: s.store,
    directory: s.directory,
    url: 'https://mail.example.com/',
    ...(s.limiter && { limiter: s.limiter }),
    archive: async () => new Response('archive'),
    listArchive: { setup: async () => {}, posts: async () => 1 },
  })
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    handler(
      new Request(`https://mail.example.com${path}`, {
        method,
        headers: { ...(body !== undefined && { 'content-type': URLENC }), ...headers },
        ...(body !== undefined && { body }),
      }),
      new AbortController().signal,
      { ip: '198.51.100.7' },
    )
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const res = await call('GET', path, headers)
    return { res, text: await res.text() }
  }
  const post = async (path: string, form: Record<string, string>, headers: Record<string, string> = {}) => {
    const res = await call('POST', path, headers, new URLSearchParams(form).toString())
    return { res, text: await res.text() }
  }
  return { ...s, get, post }
}

const actionOf = (text: string) =>
  (/<form method="post" action="([^"]+)"/.exec(text)?.[1] ?? '').replaceAll('&amp;', '&')

describe('the list pages in French', () => {
  it('confirms a subscription and a cancellation with the right verb in each language', async () => {
    const s = await pages()
    await s.engine.request(LIST.id, 'new@else.test', 'subscribe')
    const token = /confirm\?t=([0-9a-f]{32})/.exec(s.text(s.sent[0] as never))?.[1] as string
    const form = await s.get(`/lists/confirm?t=${token}`, FR)
    assert.match(form.text, /<h1>Confirmer<\/h1>/)
    assert.match(form.text, /<button type="submit">Confirmer<\/button>/)
    const action = actionOf(form.text)
    assert.equal(action, `/lists/confirm?t=${token}&lang=fr-CA`)
    const done = await s.post(action, {})
    assert.equal(lang(done.text), 'fr-CA')
    assert.match(done.text, new RegExp(`<p>new@else\\.test${NB}: abonnement confirmé\\.</p>`))
    assert.equal(done.res.headers.get('content-language'), 'fr-CA')
    assert.equal(done.res.headers.get('vary'), 'Accept-Language')

    await s.engine.request(LIST.id, 'new@else.test', 'unsubscribe')
    const second = /confirm\?t=([0-9a-f]{32})/.exec(s.text(s.sent[1] as never))?.[1] as string
    const out = await s.post(`/lists/confirm?t=${second}&lang=fr-CA`, {})
    assert.match(out.text, new RegExp(`new@else\\.test${NB}: désabonnement confirmé\\.`))

    await s.engine.request(LIST.id, 'again@else.test', 'subscribe')
    const third = /confirm\?t=([0-9a-f]{32})/.exec(s.text(s.sent[2] as never))?.[1] as string
    assert.match((await s.post(`/lists/confirm?t=${third}`, {})).text, /again@else\.test: subscribe confirmed\./)
    assert.match((await s.post('/lists/confirm?t=nottoken&lang=fr', {})).text, /Ce lien n’est pas valide ou a expiré\./)
  })

  it('unsubscribes in the language of the list: the page, its form and the answer', async () => {
    const s = await pages({ language: 'fr-CA' })
    const t = listMac('test-secret', 'unsubscribe', LIST.id, 'bob@remote.test')
    const path = `/lists/unsubscribe?l=${LIST.id}&a=bob%40remote.test&t=${t}`
    const ask = await s.get(path, { 'accept-language': 'en' })
    assert.equal(lang(ask.text), 'fr-CA')
    assert.match(ask.text, /<h1>Se désabonner<\/h1>/)
    assert.match(ask.text, /<p>Désabonner bob@remote\.test\?<\/p>/)
    const action = actionOf(ask.text)
    assert.match(action, /[?&]lang=fr-CA$/)
    const done = await s.post(action, {}, { 'accept-language': 'en' })
    assert.match(done.text, /<h1>Désabonnement effectué<\/h1>/)
    assert.match(done.text, /bob@remote\.test ne recevra plus de courriels de cette liste\./)
    const bad = await s.post(action.replace(t, '0'.repeat(20)), {}, { 'accept-language': 'en' })
    assert.equal(bad.res.status, 400)
    assert.match(bad.text, /Ce lien n’est pas valide\./)
  })

  it('writes English when the list and the visitor ask for it, and the one-click POST needs no language', async () => {
    const s = await pages()
    const t = listMac('test-secret', 'unsubscribe', LIST.id, 'bob@remote.test')
    const path = `/lists/unsubscribe?l=${LIST.id}&a=bob%40remote.test&t=${t}`
    const ask = await s.get(path)
    assert.match(ask.text, /<p>Unsubscribe bob@remote\.test\?<\/p>/)
    assert.equal(ask.res.headers.get('content-language'), 'en')
    const done = await s.post(path, { 'List-Unsubscribe': 'One-Click' })
    assert.match(done.text, /bob@remote\.test gets no more mail from this list\./)
  })

  it('opens a confirmation in the language of its list, without spending the token', async () => {
    const s = await pages({ language: 'fr-CA' })
    const token = (await s.store.confirmation(LIST.id, 'new@else.test', 'subscribe', 0)) as string
    const form = await s.get(`/lists/confirm?t=${token}`, { 'accept-language': 'en' })
    assert.equal(lang(form.text), 'fr-CA')
    assert.match(form.text, /<h1>Confirmer<\/h1>/)
    assert.match(actionOf(form.text), /lang=fr-CA$/)
    const done = await s.post(actionOf(form.text), {}, { 'accept-language': 'en' })
    assert.match(done.text, /abonnement confirmé/)
  })

  it('takes the visitor language for a token that names no list', async () => {
    const s = await pages({ language: 'en' })
    const form = await s.get('/lists/confirm?t=0123', FR)
    assert.equal(lang(form.text), 'fr-CA')
    assert.match(actionOf(form.text), /lang=fr-CA$/)
    assert.match(
      (await s.get(`/lists/confirm?t=${'0'.repeat(32)}`, { 'accept-language': 'en' })).text,
      /<h1>Confirm<\/h1>/,
    )
  })

  it('shows the homepage in the list language, its form posting back in that language', async () => {
    const s = await pages({ archiveAccess: 'public', archive: true, language: 'fr-CA', subscription: 'open' })
    const home = await s.get('/lists/team@example.com/', { 'accept-language': 'en' })
    assert.equal(lang(home.text), 'fr-CA')
    assert.equal(home.res.headers.get('content-language'), 'fr-CA')
    assert.equal(home.res.headers.get('vary'), 'Accept-Language')
    assert.match(home.text, new RegExp(`<p>Écrire à la liste${NB}: <strong>team@example\\.com</strong></p>`))
    assert.match(home.text, /Lire les archives/)
    assert.match(home.text, /<h2>S’abonner<\/h2>/)
    assert.match(home.text, /Votre adresse courriel/)
    assert.equal(actionOf(home.text), '/lists/subscribe?lang=fr-CA')
    const sent = await s.post(
      '/lists/subscribe?lang=fr-CA',
      { l: 'team@example.com', email: 'new@else.test' },
      { 'accept-language': 'en' },
    )
    assert.match(sent.text, /Si l’adresse new@else\.test peut s’abonner, une demande de confirmation/)
    assert.match(sent.text, /<h1>S’abonner à team@example\.com<\/h1>/)
    const bad = await s.post(
      '/lists/subscribe?lang=fr-CA',
      { l: 'team@example.com', email: 'nope' },
      { 'accept-language': 'en' },
    )
    assert.equal(bad.res.status, 400)
    assert.match(bad.text, /Ceci n’est pas une adresse courriel valide\./)
    assert.match(bad.text, /<button type="submit">S’abonner<\/button>/)
    const form = await s.get('/lists/subscribe?l=team%40example.com', { 'accept-language': 'en' })
    assert.equal(lang(form.text), 'fr-CA')
    assert.equal(actionOf(form.text), '/lists/subscribe?lang=fr-CA')
    const closed = await pages({ archiveAccess: 'public', archive: true, subscription: 'closed' })
    assert.match((await closed.get('/lists/team@example.com/', FR)).text, /Les abonnements sont fermés/)
  })

  it('says a flood and a foreign form in French, in the language of the form', async () => {
    const s = await pages({}, { perIp: 1, perAddress: 0, global: 0 })
    const first = await s.post('/lists/subscribe?lang=fr-CA', { l: 'team@example.com', email: 'a@else.test' })
    assert.equal(first.res.status, 200)
    const flood = await s.post('/lists/subscribe?lang=fr-CA', { l: 'team@example.com', email: 'b@else.test' })
    assert.equal(flood.res.status, 429)
    assert.match(flood.text, /Trop de requêtes\. Réessayez plus tard\./)
    const foreign = await s.post(
      '/lists/subscribe?lang=fr-CA',
      { l: 'team@example.com', email: 'b@else.test' },
      { origin: 'https://evil.test' },
    )
    assert.equal(foreign.res.status, 403)
    assert.match(foreign.text, /<h1>Accès refusé<\/h1>/)
    assert.match(foreign.text, /Ce formulaire a été envoyé depuis un autre site\./)
  })

  it('keeps a list that is not public out of the language of its pages: the subscribe form and the 404 do not tell', async () => {
    const hidden = await pages({ archiveAccess: 'off', language: 'fr-CA' })
    const open = (await hidden.get('/lists/subscribe?l=team%40example.com', { 'accept-language': 'en' })).text
    const none = (await hidden.get('/lists/subscribe?l=nolist%40example.com', { 'accept-language': 'en' })).text
    assert.equal(lang(open), 'en')
    assert.equal(open.replaceAll('team@example.com', 'X'), none.replaceAll('nolist@example.com', 'X'))
    const home = await hidden.get('/lists/team@example.com/', { 'accept-language': 'en' })
    const nolist = await hidden.get('/lists/nolist@example.com/', { 'accept-language': 'en' })
    assert.equal(home.res.status, 404)
    assert.equal(home.text, nolist.text)
    assert.equal(lang(home.text), 'en')
    const pub = await pages({ archiveAccess: 'public', language: 'fr-CA' })
    assert.equal(
      lang((await pub.get('/lists/subscribe?l=team%40example.com', { 'accept-language': 'en' })).text),
      'fr-CA',
    )
  })

  it('counts before it looks: the answer over the limit is in the visitor language for a public list of another language and for an unknown list', async () => {
    const s = await pages({ archiveAccess: 'public', language: 'fr-CA' }, { perIp: 1, perAddress: 0, global: 0 })
    const en = { 'accept-language': 'en' }
    await s.post('/lists/subscribe', { l: 'team@example.com', email: 'a@else.test' }, en)
    const known = await s.post('/lists/subscribe', { l: 'team@example.com', email: 'b@else.test' }, en)
    const unknown = await s.post('/lists/subscribe', { l: 'nolist@example.com', email: 'c@else.test' }, en)
    assert.equal(known.res.status, 429)
    assert.match(known.text, /Too many requests/)
    assert.equal(known.text.replaceAll('team@example.com', 'X'), unknown.text.replaceAll('nolist@example.com', 'X'))
  })

  it('writes the pseudo-language that checks layouts on every page', async () => {
    const s = await pages({ archiveAccess: 'public', archive: true, subscription: 'open' })
    for (const path of [
      '/lists/team@example.com/?lang=en-XA',
      '/lists/confirm?t=0&lang=en-XA',
      '/lists/subscribe?l=x&lang=en-XA',
    ]) {
      const { text } = await s.get(path)
      const body = text.slice(text.indexOf('<body'))
      const words = [...body.matchAll(/>([^<>]*\p{L}[^<>]*)</gu)].map((m) => m[1] as string)
      assert.ok(words.length > 0, path)
      // the list's own name is data, not text
      for (const w of words)
        assert.ok(w.includes('[') || w.includes(']') || w === 'Team' || /^\S+@\S+$/.test(w.trim()), `${path}: ${w}`)
    }
  })
})

describe('peeking at a confirmation', () => {
  it('names the list and its language and spends nothing; an unknown or expired token names nothing', async () => {
    const s = await setup({ language: 'fr-CA' })
    closers.push(s.close)
    const token = (await s.store.confirmation(LIST.id, 'new@else.test', 'subscribe', 0)) as string
    assert.deepEqual(await s.engine.peek(token), { list: LIST.id, language: 'fr-CA' })
    assert.deepEqual(await s.engine.peek(token.toUpperCase()), { list: LIST.id, language: 'fr-CA' })
    assert.deepEqual(await s.engine.confirm(token), { list: LIST.id, address: 'new@else.test', action: 'subscribe' })
    assert.equal(await s.engine.peek(token), null)
    assert.equal(await s.engine.peek('0'.repeat(32)), null)
    const second = (await s.store.confirmation(LIST.id, 'later@else.test', 'subscribe', 0)) as string
    s.tick(8 * 86_400_000)
    assert.equal(await s.engine.peek(second), null)
  })
})
