import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { Card } from '@haraka/groupware'
import { fromJSContact, parseVCard, serializeVCard, toJSContact } from '@haraka/groupware'
import { contains, dec, exampleJSON, sameTree, vcard } from './support/codec.ts'

/** The conversion figures of RFC 9555 (fixtures/rfc-corpus.json), in the direction each one shows. */
const corpus = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures/rfc-corpus.json'), 'utf8')) as {
  rfc9555: { figure: number; direction: 'to-jscontact' | 'to-vcard'; vcard: string; jscontact: string }[]
}

/** RFC figures indent continuation lines for layout; a fold is one blank. */
const lines = (text: string) => text.replace(/\n\s+/g, '\n ').split('\n')

/** Figures this codec converts differently, with the reason. */
const DEVIATIONS: Readonly<Record<number, string>> = {
  3: 'LANGUAGE/ALTID alternatives are kept in vCardProps, not converted to localizations',
  4: 'LANGUAGE/ALTID alternatives are kept in vCardProps, not converted to localizations',
  5: 'PHONETIC/SCRIPT alternatives stay in vCardProps; the figure also writes LANGUAGE=zh-Hant for LANGUAGE:zh-Hant',
  9: 'erratum: the figure gives the death date as year 1996, month 4, year 15',
  24: 'erratum: the figure shows a uid the vCard does not have',
  50: 'a TEL holding a tel: URI is written with VALUE=uri (RFC 6350 §6.4.1 SHOULD)',
  51: 'an N without RFC 9554 components is written with 5 components; the figure has 8',
  53: 'erratum: JSCOMPS swaps RFC 9554 indexes 10 (street number) and 11 (street name)',
}

const ID_COLLECTIONS = [
  'nicknames',
  'organizations',
  'titles',
  'emails',
  'onlineServices',
  'phones',
  'preferredLanguages',
  'calendars',
  'schedulingAddresses',
  'addresses',
  'cryptoKeys',
  'directories',
  'links',
  'media',
  'anniversaries',
  'notes',
  'personalInfo',
  'pronouns',
]

/** Illustrative ids (RFC 9555 §2.1.2): compare collections by value when the keys differ. */
function containsCard(expected: Record<string, unknown>, card: Card): string | null {
  const actual = card as unknown as Record<string, unknown>
  for (const [k, v] of Object.entries(expected)) {
    if (k === '...') continue
    const target = k === 'speakToAs' ? (v as Record<string, unknown>) : null
    if (ID_COLLECTIONS.includes(k) || target) {
      const exp = (target ? target.pronouns : v) as Record<string, unknown> | undefined
      const act = (target ? (actual.speakToAs as Record<string, unknown> | undefined)?.pronouns : actual[k]) as
        | Record<string, unknown>
        | undefined
      if (target) {
        const { pronouns: _p, ...rest } = target
        const d = contains(rest, actual.speakToAs, `/${k}`)
        if (d) return d
      }
      if (!exp) continue
      const left = Object.values(act ?? {})
      for (const [id, e] of Object.entries(exp)) {
        if (id === '...') continue
        const i = left.findIndex((a) => contains(stripIds(e), a) === null)
        if (i < 0) return `/${k}/${id}: no match in ${JSON.stringify(act)}`
        left.splice(i, 1)
      }
      continue
    }
    const d = contains(v, actual[k], `/${k}`)
    if (d) return d
  }
  return null
}

/** organizationId points at an illustrative id; the test checks that one is set. */
function stripIds(v: unknown): unknown {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return v
  const { organizationId: _o, ...rest } = v as Record<string, unknown>
  return rest
}

describe('RFC 9555 conversion figures', () => {
  for (const fig of corpus.rfc9555) {
    const deviation = DEVIATIONS[fig.figure]
    it(`Figure ${fig.figure} (${fig.direction})${deviation ? ` (deviation: ${deviation})` : ''}`, () => {
      const expected = exampleJSON(fig.jscontact)
      const vlines = lines(fig.vcard)
      if (fig.direction === 'to-jscontact') {
        let card: Card | null = null
        let diff: string | null
        try {
          card = toJSContact(parseVCard(vcard('4.0', ...vlines)))
          diff = containsCard(expected, card)
        } catch (e) {
          diff = String(e)
        }
        if (deviation) assert.notEqual(diff, null, 'the deviation no longer applies')
        else assert.equal(diff, null, `${diff}\n${JSON.stringify(card, null, 1)}`)
        if (deviation || !card) return
        const again = toJSContact(parseVCard(serializeVCard(fromJSContact(card, '4.0'))))
        assert.equal(containsCard(expected, again), null, 'round trip')
        return
      }
      const card = { '@type': 'Card', version: '2.0', ...expected } as unknown as Card
      const doc = fromJSContact(card, '4.0')
      const want = parseVCard(vcard('4.0', ...vlines)).card[1].slice(1)
      const missing = want.filter((p) => !doc.card[1].some((q) => sameTree([q], [p])))
      if (deviation) assert.notEqual(missing.length, 0, 'the deviation no longer applies')
      else assert.deepEqual(missing, [], dec(serializeVCard(doc)))
      if (!deviation) assert.equal(containsCard(expected, toJSContact(doc)), null, 'round trip')
    })
  }
})
