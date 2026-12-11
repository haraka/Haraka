import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import diagnostics_channel from 'node:diagnostics_channel'
import { it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { GroupwareError, UidConflictError } from '#groupware'
import { DEFAULT_GROUPWARE_DEFAULTS, StoreError } from '#store'
import { createSqliteDriver, createStoreClient, fromWire, SQLITE_CAPABILITIES, toWire } from '#store-sqlite'
import { bounded } from '@haraka/testing'
import { groupwareTests } from '../../../../../conformance/store/groupware-kit.ts'
import { groupwareHoldTests } from '../../../../../conformance/store/hold-kit.ts'
import {
  sqliteGroupwareHarness,
  sqliteProcessGroupwareHarness,
} from '../../../../../conformance/store/groupware-sqlite.ts'
import { collect } from '../../../../../conformance/store/kit.ts'
import { killHard, withoutCoverage } from '../../../../../conformance/lib/spawn.ts'

const PROCESS = path.join(import.meta.dirname, '..', '..', 'src', 'store-sqlite', 'process.ts')

groupwareTests(sqliteGroupwareHarness)
groupwareTests(sqliteProcessGroupwareHarness)
groupwareHoldTests(sqliteGroupwareHarness)
groupwareHoldTests(sqliteProcessGroupwareHarness)

const code = (c: string) => (err: unknown) => err instanceof GroupwareError && err.code === c

it("sqlite groupware: a missing account file, another process's account, deleting what is not there", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-d3-sqlite-'))
  try {
    const driver = createSqliteDriver({ dir })
    await assert.rejects(driver.groupware.open('ghost' as AccountId, null), code('GW_NO_COLLECTION'))
    await driver.groupware.deleteAccount('ghost' as AccountId)
    const aborted = AbortSignal.abort()
    await assert.rejects(driver.groupware.open('ghost' as AccountId, null, aborted), { name: 'AbortError' })
    await assert.rejects(driver.groupware.deleteAccount('ghost' as AccountId, aborted), { name: 'AbortError' })
    const foreign = createSqliteDriver({ dir, owns: () => false })
    await assert.rejects(foreign.groupware.open('ghost' as AccountId, null), code('GW_UNAVAILABLE'))
    await driver.close()
    await foreign.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('sqlite groupware: errors cross the store-process wire with their code, reason and conflict', () => {
  const invalid = fromWire(toWire(new GroupwareError('GW_INVALID_DATA', 'bad', { reason: 'syntax' }))) as GroupwareError
  assert.equal(invalid.code, 'GW_INVALID_DATA')
  assert.equal(invalid.reason, 'syntax')
  const existing = { collection: 'C1', name: 'a is already used by b.ics', id: 'O1' } as UidConflictError['existing']
  const conflict = fromWire(toWire(new UidConflictError('u is already used by x', existing))) as UidConflictError
  assert.ok(conflict instanceof UidConflictError)
  assert.deepEqual(conflict.existing, existing)
  assert.equal(conflict.message, 'UID u is already used by x is already used by a is already used by b.ics')
  assert.ok(fromWire(toWire(new StoreError('STORE_LIMIT', 'x'))) instanceof StoreError)
})

it('sqlite groupware: over the RPC, accounts and deleteAccount; a dead store process is GW_UNAVAILABLE', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4g-'))
  const socket = path.join(root, 'store.sock')
  const child = fork(PROCESS, ['--dir', path.join(root, 'meta'), '--socket', socket], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: withoutCoverage(process.env),
  })
  try {
    await bounded(once(child, 'message'), 'the store process ready message')
    const client = createStoreClient({ sockets: [socket], capabilities: SQLITE_CAPABILITIES, connectTimeoutMs: 50 })
    await client.createAccount('a' as AccountId, { mailboxes: [] })
    await client.groupware.open('a' as AccountId, DEFAULT_GROUPWARE_DEFAULTS)
    assert.deepEqual(await collect(client.groupware.accounts()), ['a'])
    await client.groupware.deleteAccount('a' as AccountId)
    const store = await client.groupware.open('a' as AccountId, DEFAULT_GROUPWARE_DEFAULTS)
    await killHard(child)
    await assert.rejects(store.token(), code('GW_UNAVAILABLE'))
    await assert.rejects(collect(store.get('C' as never, null, {})), code('GW_UNAVAILABLE'))
    await assert.rejects(client.groupware.open('a' as AccountId, null), code('GW_UNAVAILABLE'))
    await client.close()
  } finally {
    await killHard(child)
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it('store RPC: each request publishes its method, time and result; a store process that died publishes unavailable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4g-rpc-'))
  const socket = path.join(root, 'store.sock')
  const child = fork(PROCESS, ['--dir', path.join(root, 'meta'), '--socket', socket], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: withoutCoverage(process.env),
  })
  const seen: Record<string, unknown>[] = []
  const onRpc = (m: unknown) => void seen.push(m as Record<string, unknown>)
  diagnostics_channel.subscribe('haraka:store:rpc', onRpc)
  try {
    await bounded(once(child, 'message'), 'the store process ready message')
    const client = createStoreClient({ sockets: [socket], capabilities: SQLITE_CAPABILITIES, connectTimeoutMs: 50 })
    await client.createAccount('a' as AccountId, { mailboxes: [] })
    const account = await client.open('a' as AccountId)
    await account.createMailbox('Test', {})
    // an unknown mailbox id: the store process answers with an error
    await assert.rejects(account.status('missing' as never), (err: unknown) => err instanceof StoreError)
    assert.deepEqual(
      seen.map((s) => [s.method, s.result, (s.durationMs as number) >= 0]),
      [
        ['createAccount', 'ok', true],
        ['open', 'ok', true],
        ['createMailbox', 'ok', true],
        ['status', 'error', true],
      ],
    )
    assert.equal(typeof seen[3]?.error, 'string')
    seen.length = 0
    await killHard(child)
    await assert.rejects(account.mailboxes(), (err: unknown) => err instanceof StoreError)
    assert.deepEqual(
      seen.map((s) => [s.method, s.result, s.error]),
      [['mailboxes', 'unavailable', 'STORE_UNAVAILABLE']],
    )
    await client.close()
  } finally {
    diagnostics_channel.unsubscribe('haraka:store:rpc', onRpc)
    await killHard(child)
    fs.rmSync(root, { recursive: true, force: true })
  }
})
