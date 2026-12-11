import assert from 'node:assert/strict'
import { after, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { GroupwareError } from 'haraka-suite/groupware'
import { DEFAULT_GROUPWARE_DEFAULTS } from 'haraka-suite/store'
import { createPostgresDriver } from '#store'
import { closedPort } from '@haraka/testing'
import { groupwareTests } from '../../../../../conformance/store/groupware-kit.ts'
import { groupwareHoldTests } from '../../../../../conformance/store/hold-kit.ts'
import { postgresGroupwareHarness } from '../../../../../conformance/store/groupware-postgres.ts'
import { collect } from '../../../../../conformance/store/kit.ts'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../../conformance/store/postgres.ts'

const server = lazyPostgres()
after(() => server.stop())

groupwareTests(postgresGroupwareHarness(server.url))
groupwareHoldTests(postgresGroupwareHarness(server.url))

const code = (c: string) => (err: unknown) => err instanceof GroupwareError && err.code === c

it('postgres groupware: unknown accounts, account pages, and an unreachable server', async () => {
  const url = await server.url()
  const schema = freshSchema()
  const driver = createPostgresDriver({ connectionString: url, schema, pageSize: 1 })
  try {
    await driver.migrate()
    const gw = driver.groupware
    await assert.rejects(gw.open('ghost' as AccountId, null), code('GW_NO_COLLECTION'))
    await gw.deleteAccount('ghost' as AccountId)
    await gw.open('a' as AccountId, DEFAULT_GROUPWARE_DEFAULTS)
    await gw.open('b' as AccountId, DEFAULT_GROUPWARE_DEFAULTS)
    assert.deepEqual(await collect(gw.accounts()), ['a', 'b'])
  } finally {
    await driver.close()
    await dropSchema(url, schema)
  }
  const unreachable = createPostgresDriver({
    connectionString: `postgres://nobody@127.0.0.1:${await closedPort()}/none`,
    pool: { connectionTimeoutMillis: 2000 },
  })
  const away = unreachable.groupware
  await assert.rejects(away.open('a' as AccountId, DEFAULT_GROUPWARE_DEFAULTS), code('GW_UNAVAILABLE'))
  await assert.rejects(away.deleteAccount('a' as AccountId), code('GW_UNAVAILABLE'))
  await assert.rejects(collect(away.accounts()), code('GW_UNAVAILABLE'))
  await unreachable.close()
})
