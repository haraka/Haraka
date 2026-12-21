import assert from 'node:assert/strict'
import { after, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { FilesError } from 'haraka-suite/files'
import { closedPort } from '@haraka/testing'
import { createPostgresDriver } from '#store'
import { collect } from '../../../../../conformance/store/kit.ts'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../../conformance/store/postgres.ts'

const server = lazyPostgres()
after(() => server.stop())

const code = (c: string) => (err: unknown) => err instanceof FilesError && err.code === c

it('postgres files: unknown accounts, account pages, a re-seed, and an unreachable server', async () => {
  const url = await server.url()
  const schema = freshSchema()
  const driver = createPostgresDriver({ connectionString: url, schema, pageSize: 1 })
  try {
    await driver.migrate()
    const files = driver.files
    await assert.rejects(files.open('ghost' as AccountId, false), code('FILES_NO_NODE'))
    await files.deleteAccount('ghost' as AccountId)
    await files.open('a' as AccountId, true)
    const b = await files.open('b' as AccountId, true)
    assert.equal(await files.open('b' as AccountId, true).then((d) => d.token()), await b.token())
    assert.deepEqual(await collect(files.accounts()), ['a', 'b'])
    const plain = await files.open('a' as AccountId, false)
    assert.equal((await plain.root()).id, 'root')
  } finally {
    await driver.close()
    await dropSchema(url, schema)
  }
  const unreachable = createPostgresDriver({
    connectionString: `postgres://nobody@127.0.0.1:${await closedPort()}/none`,
    pool: { connectionTimeoutMillis: 2000 },
  })
  const away = unreachable.files
  await assert.rejects(away.open('a' as AccountId, true), code('FILES_UNAVAILABLE'))
  await assert.rejects(away.deleteAccount('a' as AccountId), code('FILES_UNAVAILABLE'))
  await assert.rejects(collect(away.accounts()), code('FILES_UNAVAILABLE'))
  await unreachable.close()
})
