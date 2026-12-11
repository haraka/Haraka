import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { parse } from 'yaml'
import { classifyReply, parseReplyText, shippedBounceRules } from '../../src/outbound/index.ts'

interface Line {
  readonly reply: string
  readonly category: string
  readonly pack: string
}

const corpus = parse(readFileSync(new URL('fixtures/bounce-corpus.yaml', import.meta.url), 'utf8')) as Line[]

describe('shipped bounce packs against the corpus', () => {
  const rules = shippedBounceRules()
  const decided = corpus.map((l) => classifyReply(rules, parseReplyText(l.reply)))

  it('gives every line its category, by a rule of the expected pack', () => {
    const wrong = corpus.flatMap((l, i) => {
      const got = decided[i] as (typeof decided)[number]
      const pack = got.rule === null ? 'none' : got.rule.slice(0, got.rule.indexOf('/'))
      return got.category === l.category && pack === l.pack ? [] : [`${l.reply} => ${got.category} (${got.rule})`]
    })
    assert.deepEqual(wrong, [])
  })

  it('has a line for every shipped rule', () => {
    const used = new Set(decided.map((d) => d.rule))
    assert.deepEqual(
      rules.filter((r) => !used.has(r.id)).map((r) => r.id),
      [],
    )
  })
})
