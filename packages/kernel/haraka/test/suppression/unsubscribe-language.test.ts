import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { type Booted, boot } from './support.ts'

describe('the one-click unsubscribe page language', () => {
  let dir: string
  let b: Booted
  let local: string
  const get = (headers: Record<string, string> = {}, query = '') => fetch(`${local}${query}`, { headers })

  before(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-unsubscribe-language-'))
    b = await boot(dir, { unsubscribe: { url: 'https://mail.sender.example/' } })
    local = b.list.unsubscribeUrl(null, 'Fan@x.example').replace('https://mail.sender.example', b.http)
  })
  after(async () => {
    await b.server.close()
    await fsp.rm(dir, { recursive: true, force: true })
  })

  it('is English without a preference, and says so', async () => {
    const res = await get()
    const html = await res.text()
    assert.match(html, /<html lang="en">/)
    assert.match(html, /<h1>Unsubscribe<\/h1><p>Stop sending mail to <strong>fan@x\.example<\/strong>\?<\/p>/)
    assert.match(html, /<button type="submit"[^>]*>Unsubscribe<\/button>/)
    assert.match(html, /<button type="submit" style="[^"]*min-height:44px/, 'a tap target')
    assert.equal(res.headers.get('content-language'), 'en')
    assert.equal(res.headers.get('vary'), 'Accept-Language')
  })

  it('follows Accept-Language, and a language without a catalog gives way to the next', async () => {
    for (const header of ['fr-CA', 'fr', 'de, fr;q=0.8, en;q=0.5']) {
      const res = await get({ 'accept-language': header })
      const html = await res.text()
      assert.match(html, /<html lang="fr-CA">/, header)
      assert.match(html, /<h1>Se désabonner<\/h1>/, header)
      assert.match(html, /<p>Ne plus envoyer de courriels à <strong>fan@x\.example<\/strong>\?<\/p>/, header)
      assert.match(html, /<button type="submit"[^>]*>Se désabonner<\/button>/, header)
      assert.equal(res.headers.get('content-language'), 'fr-CA')
    }
    assert.match(await (await get({ 'accept-language': 'de' })).text(), /<h1>Unsubscribe<\/h1>/)
  })

  it('takes ?lang= before Accept-Language', async () => {
    assert.match(await (await get({ 'accept-language': 'fr-CA' }, '?lang=en')).text(), /<h1>Unsubscribe<\/h1>/)
    assert.match(await (await get({ 'accept-language': 'en' }, '?lang=fr')).text(), /<h1>Se désabonner<\/h1>/)
  })

  it('answers the POST in the same language, with the address escaped in its own element', async () => {
    const odd = b.list.unsubscribeUrl(null, "o'brien@x.example").replace('https://mail.sender.example', b.http)
    const res = await fetch(odd, { method: 'POST', headers: { 'accept-language': 'fr-CA' } })
    const html = await res.text()
    assert.equal(res.status, 200)
    assert.match(html, /<h1>Désabonnement effectué<\/h1>/)
    assert.match(html, /<p>Plus aucun courriel ne sera envoyé à <strong>o&#39;brien@x\.example<\/strong>\.<\/p>/)
    const [entry] = await b.list.check(null, ["o'brien@x.example"])
    assert.equal(entry?.reason, 'unsubscribe')
  })

  it('says a bad link in French with the 404', async () => {
    const res = await fetch(`${b.http}/unsubscribe/nope`, { method: 'POST', headers: { 'accept-language': 'fr-CA' } })
    assert.equal(res.status, 404)
    const html = await res.text()
    assert.match(html, /<h1>Lien non valide<\/h1><p>Ce lien de désabonnement n’est pas valide\.<\/p>/)
  })

  it('wraps every text of the pseudo-language in brackets and leaves the address alone', async () => {
    const html = await (await get({}, '?lang=en-XA')).text()
    assert.match(html, /<html lang="en-XA">/)
    assert.match(html, /<h1>\[[^\]]+\]<\/h1>/)
    assert.match(html, /<strong>fan@x\.example<\/strong>/)
    assert.match(html, /<button type="submit"[^>]*>\[[^\]]+\]<\/button>/)
  })
})

describe('the one-click unsubscribe page on a server whose default language is French', () => {
  let dir: string
  let b: Booted
  before(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-unsubscribe-default-'))
    b = await boot(
      dir,
      { unsubscribe: { url: 'https://mail.sender.example/' } },
      { i18n: { main: { language: 'fr-CA' } } },
    )
  })
  after(async () => {
    await b.server.close()
    await fsp.rm(dir, { recursive: true, force: true })
  })

  it('answers a visitor whose browser names no language we have in the server default', async () => {
    const url = b.list.unsubscribeUrl(null, 'a@x.example').replace('https://mail.sender.example', b.http)
    assert.match(await (await fetch(url)).text(), /<h1>Se désabonner<\/h1>/)
    assert.match(await (await fetch(url, { headers: { 'accept-language': 'de' } })).text(), /<h1>Se désabonner<\/h1>/)
    assert.match(await (await fetch(url, { headers: { 'accept-language': 'en' } })).text(), /<h1>Unsubscribe<\/h1>/)
    assert.match(await (await fetch(`${url}?lang=en`)).text(), /<h1>Unsubscribe<\/h1>/)
  })
})
