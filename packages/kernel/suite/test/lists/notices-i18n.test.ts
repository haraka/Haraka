import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { loadCatalogs } from 'haraka/i18n'
import type { ListMail } from '../../src/lists/engine.ts'
import { listNotices } from '../../src/lists/notices.i18n.ts'
import { decodeEncodedWords, isSevenBit, mimeTree, parse } from '../mail-builder/support.ts'
import { mail, POST, setup } from './support.ts'

const closers: (() => Promise<void>)[] = []
after(async () => {
  for (const c of closers) await c()
})
const open = async (...a: Parameters<typeof setup>) => {
  const s = await setup(...a)
  closers.push(s.close)
  return s
}

const NB = '\u00a0'
const subjectOf = (m: ListMail) => decodeEncodedWords(parse(m.bytes).header('Subject') ?? '')
const bodyOf = async (m: ListMail) => {
  const tree = await mimeTree(m.bytes)
  return (await tree.decoded(tree.root)).toString().replaceAll('\r\n', '\n')
}
const language = (m: ListMail) => parse(m.bytes).header('Content-Language')

/** Headers are 7-bit within 78 columns and every encoded word within 75 characters. */
function assertWellFormed(m: ListMail) {
  const head = Buffer.from(m.bytes).toString('latin1').split('\r\n\r\n')[0] as string
  assert.ok(isSevenBit(head), 'the headers are 7-bit')
  for (const line of head.split('\r\n')) {
    assert.ok(line.length <= 78, line)
    for (const word of line.match(/=\?[^?]+\?[BQ]\?[^?]*\?=/gi) ?? []) assert.ok(word.length <= 75, word)
  }
}

describe('a list in French writes French notices', () => {
  it('the subscription request', async () => {
    const s = await open({ language: 'fr-CA' })
    await s.deliver(mail({ From: 'new@else.test' }), 'subscribe', 'new@else.test')
    const [m] = s.sent
    assert.ok(m)
    assert.equal(subjectOf(m), 'Confirmer l’abonnement à la liste team@example.com')
    assert.equal(language(m), 'fr-CA')
    assertWellFormed(m)
    const body = await bodyOf(m)
    assert.match(
      body,
      /^Quelqu’un, peut-être vous, a demandé d’abonner l’adresse new@else\.test à la liste team@example\.com\.\n\nPour confirmer, répondez à ce message ou ouvrez le lien suivant\u00a0:\nhttps:\/\/mail\.example\.com\/lists\/confirm\?t=[0-9a-f]{32}\n\nSi vous n’êtes pas à l’origine de cette demande, ignorez ce message\.\n$/,
    )
    assert.match(s.text(m), /Reply-To: <team\+confirm-[0-9a-f]{32}@example\.com>/)
  })

  it('the cancellation request names the other preposition', async () => {
    const s = await open({ language: 'fr-CA' }, {})
    await s.deliver(mail({ From: 'bob@remote.test' }), 'unsubscribe', 'bob@remote.test')
    const [m] = s.sent
    assert.ok(m)
    assert.equal(subjectOf(m), 'Confirmer le désabonnement de la liste team@example.com')
    assert.match(await bodyOf(m), /a demandé de désabonner l’adresse bob@remote\.test de la liste team@example\.com\./)
  })

  it('the help text aligns its addresses under the French labels', async () => {
    const s = await open({ language: 'fr-CA', description: 'L’équipe' })
    await s.deliver(mail({ From: 'q@else.test' }), 'help', 'q@else.test')
    const [m] = s.sent
    assert.ok(m)
    assert.equal(subjectOf(m), 'Aide pour la liste team@example.com')
    assert.equal(
      await bodyOf(m),
      [
        `Team${NB}: L’équipe`,
        '',
        `Écrire à la liste${NB}: team@example.com`,
        `S’abonner${NB}:         team+subscribe@example.com`,
        `Se désabonner${NB}:     team+unsubscribe@example.com`,
        `Propriétaire${NB}:      team+owner@example.com`,
        '',
      ].join('\n'),
    )
  })

  it('the moderation notice quotes the author’s text as written', async () => {
    const s = await open({ language: 'fr-CA', moderators: ['mod@example.com'] })
    await s.deliver(mail({ From: 'eve@else.test', Subject: 'Offer: three forms' }), null, 'eve@else.test')
    assert.equal(s.sent.length, 2)
    for (const m of s.sent) {
      assert.equal(subjectOf(m), 'Message retenu pour approbation (liste team@example.com)')
      assert.equal(language(m), 'fr-CA')
      assertWellFormed(m)
      const body = await bodyOf(m)
      assert.match(
        body,
        new RegExp(
          `^Un message destiné à la liste team@example\\.com est retenu en attente d’approbation\\.\\n\\nDe${NB}:     eve@else\\.test\\nObjet${NB}:  Offer: three forms\\nTaille${NB}: \\d+ octets\\n\\nPour l’approuver, répondez à ce message\\.\\nPour le rejeter, envoyez un message à team\\+reject-[0-9a-f]+-[0-9a-f]+@example\\.com\\nLes deux actions sont aussi possibles dans l’interface d’administration\\.\\n$`,
        ),
      )
    }
  })

  it('a size of 2 048 bytes is written with the locale’s grouping and unit', async () => {
    const s = await open({ language: 'fr-CA' })
    const headers = { From: 'eve@else.test', Subject: 'x' }
    const body = 'x'.repeat(2048 - Buffer.byteLength(mail(headers, '')))
    await s.deliver(mail(headers, body), null, 'eve@else.test')
    assert.match(await bodyOf(s.sent[0] as ListMail), new RegExp(`^Taille${NB}: 2${NB}048 octets$`, 'm'))
  })

  it('the moderated list marks List-Post with an encoded French comment', async () => {
    const s = await open({ language: 'fr-CA', post: 'moderated', owners: ['alice@example.com'] })
    await s.deliver(POST)
    const post = parse((s.sent[0] as ListMail).bytes).header('List-Post') as string
    assert.match(post, /^<mailto:team@example\.com> \(=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=\)$/)
    assert.equal(decodeEncodedWords(post), '<mailto:team@example.com> (modérée)')
    assert.ok(
      isSevenBit(
        Buffer.from((s.sent[0] as ListMail).bytes)
          .toString('latin1')
          .split('\r\n\r\n')[0] as string,
      ),
    )
  })
})

describe('a list in English', () => {
  it('writes the English notice and marks it Content-Language: en', async () => {
    const s = await open({ post: 'moderated', owners: ['alice@example.com'] })
    await s.deliver(POST)
    const text = s.text(s.sent[0] as ListMail)
    assert.match(text, /^List-Post: <mailto:team@example\.com> \(moderated\)\r$/m)
    await s.deliver(mail({ From: 'q@else.test' }), 'help', 'q@else.test')
    const help = s.sent.at(-1) as ListMail
    assert.equal(language(help), 'en')
    assert.match(await bodyOf(help), /^Post: {8}team@example\.com\nSubscribe: {3}team\+subscribe@example\.com\n/m)
  })

  it('counts one byte in the singular', () => {
    const t = listNotices.in('en')
    assert.equal(t.t('held.size', { count: 1 }), '1 byte')
    assert.equal(t.t('held.size', { count: 2 }), '2 bytes')
  })
})

describe('the language of a notice: the list, then its domain, then the server', () => {
  const asked = async (settings: Parameters<typeof setup>[0], extra: Parameters<typeof setup>[1]) => {
    const s = await open(settings, extra)
    await s.deliver(mail({ From: 'q@else.test' }), 'help', 'q@else.test')
    return language(s.sent[0] as ListMail)
  }
  const domains: string[] = []
  const options = (domain: string | null, server: string | null) => ({
    domainLanguage: async (d: string) => {
      domains.push(d)
      return domain
    },
    ...(server && { serverLanguage: () => server }),
  })

  it('takes the list’s own language over the domain’s and the server’s', async () => {
    assert.equal(await asked({ language: 'fr-CA' }, options('en', 'en')), 'fr-CA')
    assert.equal(await asked({ language: 'en' }, options('fr-CA', 'fr-CA')), 'en')
  })

  it('takes the domain’s language when the list has none, asking for the list’s domain', async () => {
    assert.equal(await asked({}, options('fr-CA', 'en')), 'fr-CA')
    assert.equal(domains.at(-1), 'example.com')
    assert.equal(await asked({}, options('en', 'fr-CA')), 'en')
  })

  it('takes the server’s language when neither has one', async () => {
    assert.equal(await asked({}, options(null, 'fr-CA')), 'fr-CA')
  })

  it('writes English without any default', async () => {
    assert.equal(await asked({}, {}), 'en')
    assert.equal(await asked({}, options(null, null)), 'en')
  })
})

describe('the notice kind in the queue note', () => {
  it('names the kind, never the Subject', async () => {
    const s = await open({ language: 'fr-CA', moderators: ['mod@example.com'] })
    await s.deliver(mail({ From: 'a@else.test' }), 'subscribe', 'a@else.test')
    await s.deliver(mail({ From: 'bob@remote.test' }), 'unsubscribe', 'bob@remote.test')
    await s.deliver(mail({ From: 'a@else.test' }), 'help', 'a@else.test')
    await s.deliver(mail({ From: 'eve@else.test' }), null, 'eve@else.test')
    assert.deepEqual(
      s.sent.map((m) => m.notes),
      ['confirm-subscribe', 'confirm-unsubscribe', 'help', 'held', 'held'].map((notice) => ({
        list: { id: 'p-team', notice },
      })),
    )
  })
})

describe('the catalog', () => {
  it('holds every held-post plural form in French: 0 and 1 are singular', async () => {
    await loadCatalogs('fr-CA', [listNotices.name])
    const t = listNotices.in('fr-CA')
    assert.deepEqual(
      [0, 1, 2, 1500].map((count) => t.t('held.size', { count })),
      ['0 octet', '1 octet', '2 octets', `1${NB}500 octets`],
    )
  })
})
