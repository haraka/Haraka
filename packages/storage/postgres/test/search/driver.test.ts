import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, MailboxId, MessageId } from 'haraka/core'
import { createPostgresSearchIndex, type PostgresSearchIndex, SCHEMA_VERSION } from '#search'
import { type Located, type TextQuery, type TextTerm, uidSet } from 'haraka-suite/store'
import pg from 'pg'
import { account, indexedText } from '../../../../../conformance/search/kit.ts'
import { freshSchema, lazyPostgres } from '../../../../../conformance/store/postgres.ts'
import { migrate } from '../../src/search/schema.ts'

const server = lazyPostgres()
let url: string
const opened: PostgresSearchIndex[] = []
const MB = 'INBOX' as MailboxId

before(async () => {
  url = await server.url()
})
after(async () => {
  for (const i of opened) await i.close()
  await server.stop()
})

async function open(schema = freshSchema()) {
  const index = await createPostgresSearchIndex({ connectionString: url, schema })
  opened.push(index)
  return index
}

async function located(index: PostgresSearchIndex, a: AccountId, q: TextQuery, mailbox: MailboxId | null = MB) {
  const out: Located[] = []
  for await (const page of index.candidates(a, mailbox, q)) out.push(...page)
  return out
}

const uids = async (index: PostgresSearchIndex, a: AccountId, term: TextTerm) =>
  (await located(index, a, { op: 'and', terms: [term] })).map((l) => l.uid)

/** One batch placing `bodies[i]` at UID i + 1 in INBOX, from watermark 0. */
async function seed(index: PostgresSearchIndex, bodies: readonly string[], subjects: readonly string[] = []) {
  const a = account()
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
  return a
}

describe('search-postgres', () => {
  it('migrates once; a schema from a newer driver is refused and the pool ended', async () => {
    const schema = freshSchema()
    await open(schema)
    const pool = new pg.Pool({ connectionString: url })
    try {
      assert.deepEqual(
        { ...(await migrate(pool, schema, 'tsvector')), ext: undefined },
        { from: SCHEMA_VERSION, to: SCHEMA_VERSION, ext: undefined },
      )
      await Promise.all([open(schema), open(schema)])
      await pool.query(`UPDATE ${schema}.schema_version SET version = 99`)
      await assert.rejects(createPostgresSearchIndex({ connectionString: url, schema }), /version 99, newer/)
      const { rows } = await pool.query(`SELECT version FROM ${schema}.schema_version`)
      assert.equal(rows[0].version, 99)
    } finally {
      await pool.end()
    }
  })

  it('refuses a schema name that needs quoting', async () => {
    await assert.rejects(createPostgresSearchIndex({ connectionString: url, schema: 'Bad-Name' }), /invalid schema/)
  })

  it('uses a pool it is given and leaves it open', async () => {
    const pool = new pg.Pool({ connectionString: url })
    try {
      const index = await createPostgresSearchIndex({ pool, schema: freshSchema() })
      assert.equal(index.name, 'postgres')
      await index.close()
      assert.equal((await pool.query('SELECT 1 AS one')).rows[0].one, 1)
    } finally {
      await pool.end()
    }
  })

  it('escapes LIKE wildcards: % _ and \\ match only themselves', async () => {
    const index = await open()
    const a = await seed(index, ['100% sure', 'snake_case', 'C:\\path', 'plain 100x snakeXcase C:Xpath'])
    assert.deepEqual(await uids(index, a, { field: 'body', value: '100%' }), [1])
    assert.deepEqual(await uids(index, a, { field: 'body', value: '%' }), [1])
    assert.deepEqual(await uids(index, a, { field: 'body', value: 'e_c' }), [2])
    assert.deepEqual(await uids(index, a, { field: 'body', value: '_' }), [2])
    assert.deepEqual(await uids(index, a, { field: 'body', value: ':\\p' }), [3])
    assert.deepEqual(await uids(index, a, { field: 'body', value: '\\' }), [3])
    assert.deepEqual(await uids(index, a, { field: 'body', value: 'PLAIN' }), [4])
  })

  it('stores NUL and lone surrogates as the field separator and does not narrow terms holding them', async () => {
    const index = await open()
    const a = await seed(index, ['x\0y', 'lone\ud800z', 'xy'])
    assert.deepEqual(await uids(index, a, { field: 'body', value: 'xy' }), [3])
    assert.deepEqual(await uids(index, a, { field: 'body', value: 'z' }), [2])
    assert.deepEqual(await uids(index, a, { field: 'body', value: '\uffff' }), [1, 2])
    assert.equal(index.narrows({ field: 'body', value: 'x\0y' }), false)
    assert.equal(index.narrows({ field: 'body', value: '\ud800' }), false)
    assert.equal(index.narrows({ field: 'body', value: '' }), false)
    assert.equal(index.narrows({ field: 'body', value: 'xy' }), true)
  })

  it('matches every message for no terms under AND and none under OR', async () => {
    const index = await open()
    const a = await seed(index, ['one', 'two'])
    assert.equal((await located(index, a, { op: 'and', terms: [] })).length, 2)
    assert.equal((await located(index, a, { op: 'or', terms: [] }, null)).length, 0)
  })

  it('releases its connection when the reader stops early', async () => {
    const pool = new pg.Pool({ connectionString: url, max: 1 })
    try {
      const index = await createPostgresSearchIndex({ pool, schema: freshSchema() })
      const a = await seed(
        index,
        Array.from({ length: 1200 }, (_, i) => `word ${i}`),
      )
      for (let i = 0; i < 3; i++)
        for await (const page of index.candidates(a, MB, { op: 'and', terms: [{ field: 'body', value: 'word' }] })) {
          assert.equal(page.length, 500)
          break
        }
      assert.equal((await located(index, a, { op: 'and', terms: [{ field: 'body', value: 'word 7' }] })).length, 111)
    } finally {
      await pool.end()
    }
  })

  it('applies a step once when two pools race on one account', async () => {
    const schema = freshSchema()
    const [x, y] = [await open(schema), await open(schema)] as [PostgresSearchIndex, PostgresSearchIndex]
    const a = account()
    let since = 0n
    for (let i = 0; i < 20; i++) {
      const batch = (n: bigint, id: string) => ({
        since,
        through: since + n,
        docs: [{ id: id as MessageId, text: indexedText({ body: id }) }],
        placements: [{ op: 'add' as const, mailbox: MB, uid: i + 1, id: id as MessageId }],
      })
      const [gx, gy] = await Promise.all([x.apply(a, batch(1n, `X${i}`)), y.apply(a, batch(2n, `Y${i}`))])
      assert.equal(gx, gy, 'both see the winner')
      assert.ok(gx === since + 1n || gx === since + 2n)
      const winner = gx === since + 1n ? 'x' : 'y'
      assert.deepEqual(await uids(x, a, { field: 'body', value: `${winner}${i}` }), [i + 1])
      assert.deepEqual(await uids(y, a, { field: 'body', value: `${winner === 'x' ? 'y' : 'x'}${i}` }), [])
      since = gx
    }
    assert.equal(await y.watermark(a), since)
  })

  it('collapses repeated adds of one place in a batch and removes by UID range', async () => {
    const index = await open()
    const a = account()
    const text = indexedText({ body: 'range test' })
    await index.apply(a, {
      since: 0n,
      through: 1n,
      docs: [
        { id: 'E1' as MessageId, text },
        { id: 'E1' as MessageId, text: indexedText({ body: 'ignored duplicate' }) },
        { id: 'E2' as MessageId, text },
      ],
      placements: [
        { op: 'add', mailbox: MB, uid: 1, id: 'E2' as MessageId },
        { op: 'add', mailbox: MB, uid: 1, id: 'E1' as MessageId },
        ...[2, 3, 4, 5].map((uid) => ({ op: 'add' as const, mailbox: MB, uid, id: 'E1' as MessageId })),
      ],
    })
    assert.deepEqual(await uids(index, a, { field: 'body', value: 'range' }), [1, 2, 3, 4, 5])
    assert.deepEqual(await uids(index, a, { field: 'body', value: 'duplicate' }), [])
    await index.apply(a, {
      since: 1n,
      through: 2n,
      docs: [],
      placements: [{ op: 'remove', mailbox: MB, uids: uidSet([1, 2, 4]) }],
    })
    assert.deepEqual(await uids(index, a, { field: 'body', value: 'range' }), [3, 5])
  })

  it('rolls a failed batch back whole', async () => {
    const index = await open()
    const a = await seed(index, ['kept'])
    await assert.rejects(
      index.apply(a, {
        since: 1n,
        through: 2n,
        docs: [],
        placements: [
          { op: 'drop', mailbox: MB },
          { op: 'add', mailbox: MB, uid: 2 ** 70, id: 'E9' as MessageId },
        ],
      }),
      /bigint/,
    )
    assert.equal(await index.watermark(a), 1n)
    assert.deepEqual(await uids(index, a, { field: 'body', value: 'kept' }), [1])
  })

  it('stops at an aborted signal', async () => {
    const index = await open()
    const a = account()
    const signal = AbortSignal.abort()
    await assert.rejects(index.watermark(a, signal), { name: 'AbortError' })
    await assert.rejects(index.reset(a, signal), { name: 'AbortError' })
    await assert.rejects(index.apply(a, { since: 0n, through: 1n, docs: [], placements: [] }, signal), {
      name: 'AbortError',
    })
    await assert.rejects(index.ranked?.(a, null, { op: 'and', terms: [] }, 5, signal) as Promise<unknown>, {
      name: 'AbortError',
    })
    const pages = index.candidates(a, null, { op: 'and', terms: [] }, signal)[Symbol.asyncIterator]()
    await assert.rejects(pages.next(), { name: 'AbortError' })
  })

  it('ranks by ts_rank, filters by field, mailbox and limit', async () => {
    const index = await open()
    assert.equal(index.capabilities().ranking, true)
    const a = await seed(
      index,
      ['apple', 'apple apple apple banana', 'banana only', 'apple banana cherry', 'nothing here'],
      ['', '', 'apple in subject', '', ''],
    )
    const ranked = (terms: TextTerm[], op: 'and' | 'or' = 'and', limit = 10, mailbox: MailboxId | null = null) =>
      (index.ranked as NonNullable<PostgresSearchIndex['ranked']>)(a, mailbox, { op, terms }, limit)
    const hits = await ranked([{ field: 'text', value: 'Apple' }])
    assert.deepEqual(hits.map((h) => h.id).sort(), ['E0', 'E1', 'E2', 'E3'])
    assert.equal(hits[0]?.id, 'E1', 'three apples rank first')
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
    assert.equal(
      (
        await ranked(
          [
            { field: 'body', value: 'cherry' },
            { field: 'body', value: 'banana' },
          ],
          'or',
        )
      ).length,
      3,
    )
    assert.equal((await ranked([{ field: 'body', value: 'apple' }], 'and', 2)).length, 2)
    assert.deepEqual(await ranked([{ field: 'body', value: 'apple' }], 'and', 10, 'Other' as MailboxId), [])
    // the ranking text is subject and body, so a body term also finds a subject word
    assert.equal((await ranked([{ field: 'body', value: 'apple' }], 'and', 10, MB)).length, 4)
    const byFrom = await ranked([{ field: 'from', value: 'USER4@' }])
    assert.deepEqual(byFrom, [{ id: 'E4', score: 0 }])
  })

  it('reports the size of each table and index', async () => {
    const index = await open()
    await seed(index, ['some text'])
    await index.analyze()
    const { total, relations: sizes } = await index.sizes()
    for (const name of ['docs', 'places', 'watermark', 'docs_body_trgm', 'docs_tsv', 'places_id'])
      assert.ok((sizes[name] ?? 0) > 0, name)
    assert.ok(total > (sizes.docs as number))
  })
})
