import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { promisify } from 'node:util'
import type { AccountId, MailboxId, MessageId } from 'haraka/core'
import { accountFile, createFts5SearchIndex, matchExpression, narrows, startFts5Process } from '#search-fts5'
import { type Located, type SearchIndex, StoreError } from '#store'
import { bounded } from '@haraka/testing'
import { withoutCoverage } from '../../../../../conformance/lib/spawn.ts'
import { indexedText, searchIndexTests } from '../../../../../conformance/search/kit.ts'
import { type HostPort, runFts5Host } from '../../src/search-fts5/host.ts'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fts5-proc-'))
after(() => fs.rmSync(root, { recursive: true, force: true }))
let n = 0
const dir = () => path.join(root, `${n++}`)
const A = 'alice' as AccountId
const MB = 'mb1' as MailboxId

const batch = (since: bigint, through: bigint, subject: string, uid = 1) => ({
  since,
  through,
  docs: [{ id: `E${uid}` as MessageId, text: indexedText({ subject }) }],
  placements: [{ op: 'add' as const, mailbox: MB, uid, id: `E${uid}` as MessageId }],
})

async function found(index: SearchIndex, value: string): Promise<Located[]> {
  const out: Located[] = []
  for await (const page of index.candidates(A, null, { op: 'and', terms: [{ field: 'subject', value }] }))
    out.push(...page)
  return out
}

describe('fts5 query building', () => {
  it('narrows only terms of three or more characters after folding', () => {
    assert.equal(narrows({ field: 'body', value: 'ab' }), false)
    assert.equal(narrows({ field: 'body', value: '😀😀😀' }), true)
    assert.equal(narrows({ field: 'body', value: 'abc' }), true)
  })

  it('quotes phrases and scopes them to the term columns', () => {
    assert.equal(
      matchExpression({
        op: 'or',
        terms: [
          { field: 'text', value: 'Say "Hi"' },
          { field: 'from', value: 'ANN' },
        ],
      }),
      '{headers body} : "say ""hi""" OR {from_} : "ann"',
    )
  })

  it('finds a value with quotes, operators and FTS5 syntax as plain text', async () => {
    const index = createFts5SearchIndex({ dir: dir() })
    await index.apply(A, batch(0n, 1n, 'He said "NEAR(a b)" AND OR NOT * ^ {x}: -'))
    for (const v of ['"near(a b)"', 'and or not', '* ^ {x}: -']) assert.equal((await found(index, v)).length, 1, v)
    assert.equal((await found(index, 'near(a c)')).length, 0)
    await index.close()
  })
})

describe('fts5 files', () => {
  it('keeps one file per account and removes it on reset', async () => {
    const d = dir()
    const index = createFts5SearchIndex({ dir: d })
    assert.equal(await index.size(A), 0)
    await index.apply(A, batch(0n, 4n, 'persisted subject'))
    assert.ok((await index.size(A)) > 0)
    await index.close()
    const reopened = createFts5SearchIndex({ dir: d })
    assert.equal(await reopened.watermark(A), 4n)
    assert.equal((await found(reopened, 'persisted')).length, 1)
    await reopened.reset(A)
    assert.equal(fs.existsSync(accountFile(d, A)), false)
    assert.equal(await reopened.watermark(A), 0n)
    await reopened.close()
  })

  it('closes the least recently used account file past maxOpen, and reopens it on its next use', async () => {
    const d = dir()
    const B = 'bob' as AccountId
    const index = createFts5SearchIndex({ dir: d, maxOpen: 1 })
    await index.apply(A, batch(0n, 1n, 'first account'))
    assert.ok(fs.existsSync(`${accountFile(d, A)}-wal`))
    await index.apply(B, batch(0n, 1n, 'second account'))
    // SQLite removes the WAL when the last connection closes
    assert.equal(fs.existsSync(`${accountFile(d, A)}-wal`), false)
    assert.ok((await index.size(A)) > 0)
    assert.equal((await found(index, 'first')).length, 1)
    assert.equal(fs.existsSync(`${accountFile(d, B)}-wal`), false)
    await index.close()
  })

  it('stops on an aborted signal', async () => {
    const index = createFts5SearchIndex({ dir: dir() })
    await index.apply(A, batch(0n, 1n, 'abort me'))
    const signal = AbortSignal.abort()
    await assert.rejects(index.apply(A, batch(1n, 2n, 'later', 2), signal))
    const pages = index.candidates(A, null, { op: 'and', terms: [{ field: 'subject', value: 'abort' }] }, signal)
    await assert.rejects(pages[Symbol.asyncIterator]().next())
    const proc = startFts5Process({ dir: dir() })
    await assert.rejects(proc.apply(A, batch(0n, 1n, 'x'), signal))
    await proc.apply(A, batch(0n, 1n, 'abort me'))
    const remote = proc.candidates(A, null, { op: 'and', terms: [{ field: 'subject', value: 'abort' }] }, signal)
    await assert.rejects(remote[Symbol.asyncIterator]().next())
    await proc.close()
    await index.close()
  })

  it('rolls back a failed batch whole', async () => {
    const index = createFts5SearchIndex({ dir: dir() })
    await index.apply(A, batch(0n, 1n, 'first one'))
    const bad = { ...batch(1n, 2n, 'second one', 2), placements: [{ op: 'add', mailbox: MB, uid: 2, id: null }] }
    await assert.rejects(index.apply(A, bad as never))
    assert.equal(await index.watermark(A), 1n)
    assert.equal((await found(index, 'second')).length, 0)
    await index.close()
  })
})

describe('fts5 search process', () => {
  searchIndexTests({ name: 'fts5 in a search process', create: async () => startFts5Process({ dir: dir() }), runs: 5 })

  it('fails calls in flight when the process dies, then starts a new one', async () => {
    const index = startFts5Process({ dir: dir(), env: withoutCoverage(process.env) })
    assert.equal(index.pid(), null)
    assert.equal(await index.apply(A, batch(0n, 1n, 'before the crash')), 1n)
    const pid = index.pid() as number
    // stopped, the process cannot answer: the call is in flight when it dies
    process.kill(pid, 'SIGSTOP')
    const inFlight = index.watermark(A)
    process.kill(pid, 'SIGKILL')
    await assert.rejects(inFlight, (e: StoreError) => e.code === 'SEARCH_UNAVAILABLE')
    assert.equal(await index.watermark(A), 1n)
    assert.notEqual(index.pid(), pid)
    assert.equal((await found(index, 'crash')).length, 1)
    await index.close()
    await index.close()
  })

  it('passes errors back with their message', async () => {
    const index = startFts5Process({ dir: dir() })
    await assert.rejects(
      index.apply(A, {
        since: 0n,
        through: 1n,
        docs: [],
        placements: [{ op: 'add', mailbox: MB, uid: 1, id: null }],
      } as never),
      (e: StoreError) => e instanceof StoreError && /NOT NULL|constraint/i.test(e.message),
    )
    await index.close()
  })
})

describe('fts5 search process failures', () => {
  it('rejects a call whose signal aborts while the process works on it, and serves the next one', async () => {
    const proc = startFts5Process({ dir: dir() })
    assert.equal(await proc.watermark(A), 0n)
    const ac = new AbortController()
    const applying = proc.apply(A, batch(0n, 1n, 'aborted'), ac.signal)
    ac.abort()
    await assert.rejects(applying, { name: 'AbortError' })
    assert.equal(await proc.watermark(A), 1n)
    await proc.close()
  })

  it('fails a call past its deadline and restarts the search process', async () => {
    const marker = path.join(root, `stall-${n++}`)
    fs.writeFileSync(marker, '')
    // the first process to start stalls before it reads any call; the restarted one finds no marker
    const stall = `import fs from 'node:fs'; if (fs.existsSync(${JSON.stringify(marker)})) { fs.rmSync(${JSON.stringify(marker)}); for (;;); }`
    const proc = startFts5Process({
      dir: dir(),
      callTimeoutMs: 10_000,
      execArgv: ['--import', `data:text/javascript,${encodeURIComponent(stall)}`],
      env: withoutCoverage(process.env),
    })
    await assert.rejects(
      proc.watermark(A),
      (err: unknown) => err instanceof StoreError && err.code === 'SEARCH_UNAVAILABLE' && /timed out/.test(err.message),
    )
    assert.equal(await proc.watermark(A), 0n)
    await proc.close()
  })

  it('a fork that fails for lack of file descriptors rejects the call instead of crashing', {
    skip: process.platform === 'win32',
  }, async () => {
    const script = `
      import fs from 'node:fs'
      const { startFts5Process } = await import(process.argv[1])
      const held = []
      try { for (;;) held.push(fs.openSync('/dev/null', 'r')) } catch {}
      const proc = startFts5Process({ dir: process.argv[2] })
      let out
      try { out = 'resolved ' + (await proc.watermark('a')) } catch (err) { out = 'rejected ' + err.code }
      for (const fd of held) fs.closeSync(fd)
      await proc.close()
      console.log(out)
    `
    const src = path.join(import.meta.dirname, '../../src/search-fts5/index.ts')
    const { stdout } = await promisify(execFile)(
      'sh',
      ['-c', 'ulimit -n 256 && exec "$0" "$@"', process.execPath, '--input-type=module', '-e', script, src, dir()],
      { env: process.env },
    )
    assert.equal(stdout.trim(), 'rejected SEARCH_UNAVAILABLE')
  })
})

describe('fts5 host', () => {
  it('serves calls over its port', async () => {
    const port = new EventEmitter() as EventEmitter & HostPort
    const replies: { id: number; value?: unknown; error?: string }[] = []
    let got: () => void = () => {}
    port.send = (m) => {
      replies.push(m as never)
      got()
      return true
    }
    runFts5Host(dir(), port)
    const call = (id: number, method: string, ...args: unknown[]) =>
      new Promise<void>((resolve) => {
        got = resolve
        port.emit('message', { id, method, args })
      })
    await call(1, 'apply', A, batch(0n, 2n, 'over the port'))
    await call(2, 'candidates', A, MB, { op: 'and', terms: [{ field: 'subject', value: 'port' }] })
    await call(3, 'watermark', A)
    await call(4, 'nope')
    await call(5, 'close')
    assert.deepEqual(
      replies.slice(0, 3).map((r) => r.value),
      [2n, [[{ mailbox: MB, uid: 1 }]], 2n],
    )
    assert.equal(typeof replies[3]?.error, 'string')
    await call(6, 'constructor')
    await call(7, '__proto__')
    assert.match(String(replies[5]?.error), /unknown/i)
    assert.match(String(replies[6]?.error), /unknown/i)
  })

  it('ignores replies after the IPC channel disconnects', async () => {
    let connected = false
    let replying = Promise.withResolvers<void>()
    // the host checks `connected` when it replies: reading it is the observable reply attempt
    const port = Object.defineProperty(new EventEmitter(), 'connected', {
      get: () => {
        replying.resolve()
        return connected
      },
    }) as EventEmitter & HostPort
    let sent = 0
    port.send = () => {
      sent++
      return true
    }
    runFts5Host(dir(), port)
    port.emit('message', { id: 1, method: 'watermark', args: [A] })
    await bounded(replying.promise, 'the reply to watermark')
    assert.equal(sent, 0)
    connected = true
    replying = Promise.withResolvers<void>()
    let threw = false
    port.send = () => {
      threw = true
      throw new Error('EPIPE')
    }
    port.emit('message', { id: 2, method: 'close', args: [] })
    await bounded(replying.promise, 'the reply to close')
    assert.equal(threw, true)
  })
})

describe('fts5 process shutdown', () => {
  it('rejects calls after close() without spawning a zombie child process', async () => {
    const proc = startFts5Process({ dir: dir() })
    await proc.close()
    await assert.rejects(() => proc.watermark(A), /closed/)
    assert.equal(proc.pid(), null)
  })
})

describe('fts5 hostile query hardening', () => {
  it('does not narrow NUL-containing or overly long terms, and handles empty term lists safely', async () => {
    const idx = createFts5SearchIndex({ dir: dir() })
    try {
      assert.equal(idx.narrows({ field: 'subject', value: 'ab\0cd' }), false)
      assert.equal(idx.narrows({ field: 'subject', value: 'a'.repeat(500) }), false)
      assert.equal(idx.narrows({ field: 'subject', value: 'abc' }), true)
      const empty: unknown[] = []
      for await (const page of idx.candidates(A, MB, { op: 'and', terms: [] })) empty.push(...page)
      assert.deepEqual(empty, [])
      const nulRes: unknown[] = []
      for await (const page of idx.candidates(A, MB, { op: 'and', terms: [{ field: 'subject', value: 'ab\0cd' }] }))
        nulRes.push(...page)
      assert.deepEqual(nulRes, [])
      const orRes: unknown[] = []
      for await (const page of idx.candidates(A, MB, { op: 'or', terms: [{ field: 'subject', value: 'ab\0cd' }] }))
        orRes.push(...page)
      assert.deepEqual(orRes, [])
    } finally {
      await idx.close()
    }
  })

  it('caps trigram phrase length in matchExpression so repeated-character documents cannot stall SQLite', async () => {
    const idx = createFts5SearchIndex({ dir: dir() })
    try {
      const doc = 'a'.repeat(20_000)
      await idx.apply(A, {
        since: 0n,
        through: 1n,
        placements: Array.from({ length: 30 }, (_, i) => ({
          op: 'add' as const,
          mailbox: MB,
          uid: i + 1,
          id: `m${i + 1}` as MessageId,
        })),
        docs: Array.from({ length: 30 }, (_, i) => ({
          id: `m${i + 1}` as MessageId,
          text: indexedText({ subject: doc, body: doc }),
        })),
      })
      const query = { op: 'and' as const, terms: [{ field: 'subject' as const, value: 'a'.repeat(5000) }] }
      assert.equal(matchExpression(query), `{subject} : "${'a'.repeat(64)}"`)
      const hits: unknown[] = []
      for await (const page of idx.candidates(A, MB, query)) hits.push(...page)
      assert.equal(hits.length, 30)
    } finally {
      await idx.close()
    }
  })
})
