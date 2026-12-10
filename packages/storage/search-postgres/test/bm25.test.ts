import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { MailboxId, MessageId } from '@haraka/core'
import { createPostgresSearchIndex, type PostgresSearchIndex } from '@haraka/search-postgres'
import type { TextTerm } from '@haraka/store'
import { account, indexedText, searchIndexTests } from '../../../../conformance/search/kit.ts'
import { freshSchema } from '../../../../conformance/store/postgres.ts'
import { lazyPgts } from './support/pgts.ts'

const server = lazyPgts()
let url: string
const MB = 'INBOX' as MailboxId

before(async () => {
  url = await server.url()
})
after(() => server.stop())

const open = async () => createPostgresSearchIndex({ connectionString: url, schema: freshSchema(), ranking: 'bm25' })

searchIndexTests({ name: 'postgres-bm25', create: open })

describe('search-postgres bm25', () => {
  it('ranks by BM25, filters by field, mailbox and limit', async () => {
    const index = await open()
    try {
      assert.equal(index.name, 'postgres-bm25')
      const a = account()
      const bodies = ['apple', 'apple apple apple banana', 'banana only', 'apple banana cherry', 'nothing here']
      const subjects = ['', '', 'apple in subject', '', '']
      const docs = bodies.map((body, i) => ({
        id: `E${i}` as MessageId,
        text: indexedText({ body, subject: subjects[i] ?? '', from: `user${i}@example.com` }),
      }))
      await index.apply(a, {
        since: 0n,
        through: 1n,
        docs,
        placements: docs.map((d, i) => ({ op: 'add' as const, mailbox: MB, uid: i + 1, id: d.id })),
      })
      const ranked = (terms: TextTerm[], op: 'and' | 'or' = 'and', limit = 10, mailbox: MailboxId | null = null) =>
        (index.ranked as NonNullable<PostgresSearchIndex['ranked']>)(a, mailbox, { op, terms }, limit)
      const hits = await ranked([{ field: 'text', value: 'APPLE' }])
      assert.deepEqual(hits.map((h) => h.id).sort(), ['E0', 'E1', 'E2', 'E3'])
      assert.equal(hits[0]?.id, 'E1', 'three apples rank first')
      assert.ok(hits.every((h) => h.score > 0))
      assert.ok(hits.every((h, i) => i === 0 || (hits[i - 1] as { score: number }).score >= h.score))
      assert.deepEqual(
        (await ranked([{ field: 'subject', value: 'apple' }])).map((h) => h.id),
        ['E2'],
      )
      assert.deepEqual(
        (
          await ranked([
            { field: 'body', value: 'apple' },
            { field: 'body', value: 'cherry' },
          ])
        ).map((h) => h.id),
        ['E3'],
      )
      assert.equal((await ranked([{ field: 'body', value: 'apple' }], 'and', 2)).length, 2)
      assert.deepEqual(await ranked([{ field: 'body', value: 'apple' }], 'and', 10, 'Other' as MailboxId), [])
      assert.deepEqual(await ranked([{ field: 'from', value: 'USER4@' }]), [{ id: 'E4', score: 0 }])
      const { total, relations: sizes } = await index.sizes()
      assert.ok((sizes.docs_bm25 ?? 0) > 0 && total > 0)
      assert.equal(sizes.docs_tsv, undefined, 'no tsvector column or index under bm25')
    } finally {
      await index.close()
    }
  })
})
