import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { unusedPort } from '../../conformance/auth/ports.ts'
import { main, runMailbox, storedMessages, treeCpuSeconds, writeMailboxInstance } from '../../bench/mailbox/run.ts'
import { nextRcpt } from '../../bench/smtpgen/session.ts'
import { Sink, tmpDir } from '../support/tmp.ts'

describe('mailbox bench', () => {
  it('cycles recipients over the accounts', () => {
    assert.equal(nextRcpt(0), 'user@example.com')
    const seen = new Set(Array.from({ length: 6 }, () => nextRcpt(3)))
    assert.deepEqual([...seen].sort(), ['user0@example.com', 'user1@example.com', 'user2@example.com'])
  })

  it('writes an instance with one login per account', () => {
    const dir = tmpDir('mbx-inst')
    writeMailboxInstance(dir, { accounts: 3, port: 1, nodes: 2, storeProcesses: 0, queueFsync: false })
    const accounts = JSON.parse(fs.readFileSync(path.join(dir, 'config', 'accounts.json'), 'utf8'))
    assert.equal(accounts.accounts.length, 3)
    assert.match(fs.readFileSync(path.join(dir, 'config', 'store.ini'), 'utf8'), /count=0/)
    assert.match(fs.readFileSync(path.join(dir, 'config', 'smtp.ini'), 'utf8'), /nodes=2/)
    assert.match(fs.readFileSync(path.join(dir, 'config', 'queue.ini'), 'utf8'), /fsync=false/)
    assert.match(fs.readFileSync(path.join(dir, 'config', 'store.ini'), 'utf8'), /search=none/)
    writeMailboxInstance(dir, {
      accounts: 1,
      port: 1,
      nodes: 'cpus',
      storeProcesses: 4,
      search: 'fts5',
      storeFsync: false,
    })
    assert.match(
      fs.readFileSync(path.join(dir, 'config', 'store.ini'), 'utf8'),
      /search=fts5\nfsync=false\n[\s\S]*count=4/,
    )
    assert.match(fs.readFileSync(path.join(dir, 'config', 'smtp.ini'), 'utf8'), /nodes=cpus/)
  })

  it('counts messages in every account database', () => {
    const dir = tmpDir('mbx-count')
    assert.equal(storedMessages(dir), 0)
    for (const [sub, n] of [
      ['a', 2],
      ['b', 3],
    ] as const) {
      fs.mkdirSync(path.join(dir, 'data', 'accounts', sub), { recursive: true })
      const db = new DatabaseSync(path.join(dir, 'data', 'accounts', sub, 'x.sqlite'))
      db.exec('CREATE TABLE message (id INTEGER)')
      for (let i = 0; i < n; i++) db.exec('INSERT INTO message VALUES (1)')
      db.close()
    }
    assert.equal(storedMessages(dir), 5)
  })

  it('sums CPU over a process tree', () => {
    const ps = '  10     1   0:01.50\n  11    10   0:02.00\n  12    11   1:00.00\n  13     1   9:00.00\n'
    assert.equal(treeCpuSeconds(10, ps, false), 63.5)
    // on Linux a process that exited since ps listed it counts nothing
    assert.equal(treeCpuSeconds(2 ** 31 - 2, `${2 ** 31 - 2} 1 0:01.00\n`, true), 0)
    assert.ok(treeCpuSeconds(process.pid) > 0)
  })

  it('delivers SMTP load into the store and reports throughput', async () => {
    const port = await unusedPort()
    const r = await runMailbox({
      accounts: 2,
      conns: 2,
      size: 1024,
      duration: 0.5,
      procs: 1,
      storeProcesses: 0,
      port,
      drainMs: 30_000,
    })
    assert.ok(r.accepted > 0)
    assert.equal(r.delivered, r.accepted)
    assert.equal(r.errors, 0)
    assert.ok(r.delivered_msgs_per_s > 0)
    const out = new Sink()
    const m = await main(
      [
        '--accounts',
        '1',
        '--conns',
        '1',
        '--duration',
        '0.3',
        '--procs',
        '1',
        '--store-processes',
        '0',
        '--search',
        'fts5',
        '--port',
        String(await unusedPort()),
      ],
      out as never,
    )
    assert.equal(m.delivered, m.accepted)
    assert.equal(m.search, 'fts5')
    assert.match(out.text, /delivered_msgs_per_s/)
    const directOut = new Sink()
    const d = await main(
      [
        '--accounts',
        '1',
        '--conns',
        '1',
        '--duration',
        '0.3',
        '--procs',
        '1',
        '--store-processes',
        '0',
        '--direct-local',
        '--port',
        String(await unusedPort()),
      ],
      directOut as never,
    )
    assert.ok(d.accepted > 0)
    assert.equal(d.delivered, d.accepted)
    assert.equal(d.errors, 0)
    assert.match(directOut.text, /delivered_msgs_per_s/)
  })

  it('includes the server output when it never answers', async () => {
    const cli = path.join(tmpDir('mbx-bad'), 'cli.mjs')
    fs.writeFileSync(cli, 'console.log("cannot start"); process.exit(1)\n')
    await assert.rejects(
      runMailbox(
        {
          accounts: 1,
          conns: 1,
          size: 100,
          duration: 0.1,
          procs: 1,
          storeProcesses: 0,
          port: await unusedPort(),
          drainMs: 100,
        },
        cli,
        1000,
      ),
      /cannot start/,
    )
  })
})
