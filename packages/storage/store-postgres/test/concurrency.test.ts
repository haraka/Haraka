import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { after, before, it } from 'node:test'
import type { AccountId, MailboxId, Modseq, Uid } from '@haraka/core'
import { type AccountDriver, type Change, type MailStoreDriver, uidsOf } from '@haraka/store'
import { createPostgresDriver } from '@haraka/store-postgres'
import pg from 'pg'
import { freshSchema, lazyPostgres } from '../../../../conformance/store/postgres.ts'
import { type Outcome, workload } from './support/workload.ts'

const exec = promisify(execFile)
const WRITER = path.join(import.meta.dirname, 'support', 'writer.ts')
const ALICE = 'alice' as AccountId
const LANES = 8
const OPS = Number(process.env.CONCURRENCY_OPS ?? 40)

const server = lazyPostgres()
let url: string
const schema = freshSchema()
const drivers: MailStoreDriver[] = []

before(async () => {
  url = await server.url()
  for (let i = 0; i < 3; i++) drivers.push(createPostgresDriver({ connectionString: url, schema, pool: { max: 4 } }))
  await Promise.all(drivers.map((d) => d.migrate()))
  await drivers[0]?.createAccount(ALICE, {
    mailboxes: [
      { name: 'INBOX', specialUse: [] },
      { name: 'Archive', specialUse: [] },
      { name: 'Junk', specialUse: [] },
    ],
  })
})

after(async () => {
  for (const d of drivers) await d.close()
  await server.stop()
})

async function changeLog(d: AccountDriver): Promise<Change[]> {
  const all: Change[] = []
  let since = 0n
  for (;;) {
    const page = await d.changesSince(since, 97)
    assert.ok(page.status === 'ok')
    all.push(...page.changes)
    if (!page.more) return all
    since = page.highest
  }
}

it(`parallel writers from ${3 * LANES} pool lanes and 2 OS processes keep UIDs and MODSEQs exact`, async () => {
  const accounts = await Promise.all(drivers.map((d) => d.open(ALICE)))
  const a = accounts[0] as AccountDriver
  const boxes = (await a.mailboxes()).map((m) => m.id)
  const started = Date.now()
  const processes = [1, 2].map(() =>
    exec(process.execPath, [WRITER, url, schema, ALICE, `${OPS}`, boxes.join(',')], { maxBuffer: 64 * 2 ** 20 }),
  )
  const lanes = accounts.flatMap((d, i) =>
    Array.from({ length: LANES }, (_, lane) => workload(d, boxes, OPS, `d${i}.${lane}`)),
  )
  const outcomes: Outcome[] = (await Promise.all(lanes)).flat()
  for (const p of processes) outcomes.push(...(JSON.parse((await p).stdout) as Outcome[]))
  const ms = Date.now() - started

  const modseqs = outcomes.flatMap((o) => (o.modseq === null ? [] : [o.modseq]))
  assert.equal(new Set(modseqs).size, modseqs.length, 'a MODSEQ was handed out twice')
  const byBox = new Map<MailboxId, [bigint, Uid][]>()
  for (const o of outcomes)
    for (const [box, uid] of o.allocated) byBox.set(box, [...(byBox.get(box) ?? []), [BigInt(o.modseq as string), uid]])
  for (const [box, list] of byBox) {
    const uids = list.toSorted((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1])).map(([, u]) => u)
    for (let i = 1; i < uids.length; i++)
      assert.ok((uids[i] as Uid) > (uids[i - 1] as Uid), `UIDs in ${box} not increasing in MODSEQ order`)
  }

  // replaying the change log gives exactly the committed state
  const log = await changeLog(a)
  const state = new Map<MailboxId, Map<Uid, Modseq>>(boxes.map((b) => [b, new Map()]))
  const lastAppend = new Map<MailboxId, Uid>()
  for (const c of log) {
    const box = state.get(c.mailbox as MailboxId)
    if (c.type === 'append') {
      assert.ok((lastAppend.get(c.mailbox) ?? 0) < c.uid, `append UIDs in ${c.mailbox} out of log order`)
      lastAppend.set(c.mailbox, c.uid)
      box?.set(c.uid, c.modseq)
    } else if (c.type === 'flags')
      for (const uid of uidsOf(c.uids)) {
        assert.ok(box?.has(uid), `flags on missing ${uid}`)
        box?.set(uid, c.modseq)
      }
    else if (c.type === 'expunge')
      for (const uid of uidsOf(c.uids)) assert.ok(box?.delete(uid), `expunge of missing ${uid}`)
  }
  const logged = new Set(log.map((c) => `${c.modseq}`))
  assert.ok(
    modseqs.every((m) => logged.has(m)),
    'a returned MODSEQ is missing from the change log',
  )
  for (const box of boxes) {
    const actual = new Map<Uid, Modseq>()
    for await (const page of a.meta(box, { ranges: [[1, 0xffff_ffff]] }, ['modseq'])) {
      for (const m of page) actual.set(m.uid, m.modseq as Modseq)
    }
    assert.deepEqual(actual, state.get(box), `mailbox ${box} differs from its replayed change log`)
  }
  assert.equal(await a.highestModseq(), log.at(-1)?.modseq)
  assert.deepEqual(await a.verify(), { ok: true, problems: [] })
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  const { rows } = await client.query("SELECT deadlocks FROM pg_stat_database WHERE datname = 'postgres'")
  await client.end()
  const stats = rows[0] as { deadlocks: string }
  process.stdout.write(
    `# concurrency: ${outcomes.length} calls (${modseqs.length} commits, ${[...byBox.values()].flat().length} UIDs) in ${ms} ms, ${log.length} change entries, ${stats.deadlocks} deadlocks retried\n`,
  )
})
