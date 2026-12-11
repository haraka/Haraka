import assert from 'node:assert/strict'
import net from 'node:net'
import { describe, it } from 'node:test'
import type { ListenerName } from 'haraka/core'
import { main as serverModelMain, serverModelSpec } from '../../../../../conformance/imap/model.ts'
import { runModel } from '../../../../../conformance/model/run.ts'
import {
  expand,
  type Kind,
  main as sessionsMain,
  runSessionModel,
  SessionModel,
  type View,
} from '../../../../../conformance/model/sessions.ts'
import { startImap } from './support/fixtures.ts'

const anyPort = {
  listener: { name: 'imap' as ListenerName, protocol: 'imap' as const, host: '127.0.0.1', port: 0, implicitTls: false },
}

describe('model-based multi-session tests (08 §8)', () => {
  it('store invariants through conformance/imap/server.ts on sqlite, restarts included', async () => {
    await runModel(serverModelSpec('sqlite', 12), { numRuns: 4, seed: 20261129 })
  })

  it('untagged-response timing across four sessions of one in-process server', async () => {
    const server = await startImap({ driver: anyPort })
    try {
      const r = await runSessionModel({
        port: server.port,
        user: 'alice',
        pass: 'pw',
        numRuns: 12,
        maxSteps: 30,
        seed: 20261129,
      })
      assert.equal(r.runs, 12)
      assert.ok(r.steps > 100)
      for (const line of server.lines)
        assert.match(line, /^\[\w+\] \[(?!-\])[^\]]+\]/, `log line without an ID: ${line}`)
    } finally {
      await server.close()
    }
  })

  it('the CLIs report success and failure', async () => {
    const server = await startImap({ driver: anyPort })
    let out = ''
    const sink = { write: (c: string) => (out += c) }
    try {
      const args = ['--port', String(server.port), '--user', 'alice', '--pass', 'pw', '--runs', '1', '--steps', '3']
      assert.equal(await sessionsMain([...args, '--seed', '1'], sink), 0)
      assert.match(out, /"ok":true/)
      assert.equal(
        await sessionsMain(['--port', String(server.port), '--user', 'alice', '--pass', 'wrong', '--runs', '1'], sink),
        1,
      )
      assert.match(out, /Counterexample/)
      out = ''
      assert.equal(await serverModelMain(['--runs', '1', '--steps', '2', '--seed', '3', '--store', 'sqlite'], sink), 0)
      assert.equal(await serverModelMain(['--runs', '1', '--steps', '2'], sink), 0)
      assert.match(out, /"ok":true/)
      assert.equal(await serverModelMain(['--steps', '0', '--store', 'memory'], sink), 1)
    } finally {
      await server.close()
    }
  })
})

/** a proxy in front of the server that rewrites or drops its response lines: one planted bug per run */
async function planted(port: number, rewrite: (line: string) => string | null) {
  const proxy = net.createServer((client) => {
    const upstream = net.connect(port, '127.0.0.1')
    let buf = ''
    client.pipe(upstream)
    upstream.setEncoding('latin1')
    upstream.on('data', (d: string) => {
      buf += d
      const lines = buf.split('\r\n')
      buf = lines.pop() as string
      const out = lines.map(rewrite).filter((l): l is string => l !== null)
      if (out.length) client.write(`${out.join('\r\n')}\r\n`, 'latin1')
    })
    const end = () => {
      client.destroy()
      upstream.destroy()
    }
    client.on('error', end).on('close', end)
    upstream.on('error', end).on('close', end)
  })
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
  return { port: (proxy.address() as net.AddressInfo).port, close: () => new Promise((r) => proxy.close(r)) }
}

describe('session model against planted bugs', () => {
  const bugs: [string, (l: string) => string | null, RegExp][] = [
    ['EXISTS never sent', (l) => (/^\* \d+ EXISTS$/.test(l) ? null : l), /before EXISTS|the view is|IDLE did not push/],
    ['FETCH loses \\Flagged', (l) => (l.includes(' FETCH (') ? l.replace('\\Flagged', '') : l), /the model has/],
    ['SEARCH answers nothing', (l) => (l.startsWith('* SEARCH') ? '* SEARCH' : l), /SEARCH ALL misses/],
    ['SEARCH answers 999', (l) => (l.startsWith('* SEARCH') ? `${l} 999` : l), /outside 1:|misses/],
    ['no COPYUID', (l) => l.replace(/\[COPYUID [^\]]*\] ?/, ''), /gave no COPYUID/],
    ['no APPENDUID', (l) => l.replace(/\[APPENDUID [^\]]*\] ?/, ''), /APPEND failed/],
  ]
  for (const [name, rewrite, caught] of bugs) {
    it(name, async () => {
      const server = await startImap({ driver: anyPort })
      const proxy = await planted(server.port, rewrite)
      try {
        await assert.rejects(
          runSessionModel({
            port: proxy.port,
            user: 'alice',
            pass: 'pw',
            numRuns: 30,
            maxSteps: 30,
            seed: 7,
            shrink: false,
          }),
          (err: Error) => caught.test(String(err.cause)),
        )
      } finally {
        await proxy.close()
        await server.close()
      }
    })
  }
})

/** the oracle itself: planted violations in a session's untagged responses */
describe('session model oracle', () => {
  const setup = (kind: Kind, uids: (number | null)[], live: number[]) => {
    const m = new SessionModel(0, 'u', 'p', 'box')
    for (const u of [...uids, ...live]) if (u !== null) m.ever.add(u)
    for (const u of live) m.live.set(u, new Set())
    const v: View = { kind, conn: null as never, slots: [...uids], seen: new Map(), uidvalidity: 1, highestModseq: 1 }
    m.views.push(v)
    return { m, v }
  }
  const failures = (
    kind: Kind,
    uids: (number | null)[],
    live: number[],
    lines: string[],
    ctx: 'none' | 'seq' | 'uid' | 'other' | 'idle' = 'other',
    fetching = false,
  ) => {
    const { m, v } = setup(kind, uids, live)
    m.observe(v, lines, ctx, new Map(), fetching)
    return { failures: m.failures.join('\n'), slots: v.slots }
  }

  it('accepts a consistent stream', () => {
    const r = failures(
      'qresync',
      [1, 2, null],
      [1, 3, 4],
      [
        '* 4 EXISTS',
        '* VANISHED 2',
        '* 2 FETCH (UID 3 FLAGS () MODSEQ (5))',
        '* 3 FETCH (UID 4 MODSEQ (6))',
        '* 3 FETCH (UID 4 FLAGS (\\Seen) MODSEQ (6))',
        '* VANISHED (EARLIER) 2,9',
      ],
    )
    assert.equal(r.failures, '')
    assert.deepEqual(r.slots, [1, 3, 4])
    assert.equal(failures('plain', [1, 2], [1], ['* 2 EXPUNGE', '* 1 RECENT', '* OK still here'], 'uid').failures, '')
  })

  it('EXISTS and FETCH sequence numbers', () => {
    assert.match(failures('plain', [1, 2], [1, 2], ['* 1 EXISTS']).failures, /EXISTS 1 below the 2/)
    assert.match(failures('plain', [1], [1, 2], ['* 2 FETCH (UID 2 FLAGS ())']).failures, /FETCH 2 before EXISTS/)
    assert.match(
      failures('plain', [1, 2], [1, 2], ['* 2 FETCH (UID 3 FLAGS ())']).failures,
      /says UID 3, the session has UID 2/,
    )
    assert.match(failures('plain', [5, null], [5, 7], ['* 2 FETCH (UID 4)']).failures, /does not fit/)
    assert.equal(failures('plain', [5, null], [5, 7], ['* 2 FETCH (FLAGS ())']).failures, '')
  })

  it('EXPUNGE rules (RFC 9051 7.5.1, RFC 7162 3.2.10.2)', () => {
    assert.match(failures('qresync', [1], [], ['* 1 EXPUNGE']).failures, /EXPUNGE after ENABLE QRESYNC/)
    assert.match(failures('plain', [1], [], ['* 1 EXPUNGE'], 'none').failures, /no command in progress/)
    assert.match(failures('plain', [1], [], ['* 1 EXPUNGE'], 'seq').failures, /answering FETCH\/STORE\/SEARCH/)
    assert.match(failures('plain', [1], [], ['* 2 EXPUNGE']).failures, /outside 1:1/)
    assert.match(failures('plain', [1], [1], ['* 1 EXPUNGE']).failures, /live UID 1/)
  })

  it('VANISHED rules', () => {
    assert.match(failures('qresync', [1], [1], ['* VANISHED (EARLIER) 1']).failures, /names live UID 1/)
    assert.match(failures('plain', [1], [], ['* VANISHED 1']).failures, /VANISHED without QRESYNC/)
    assert.match(failures('qresync', [1], [], ['* VANISHED 1'], 'seq').failures, /answering FETCH/)
    assert.match(failures('qresync', [1], [], ['* VANISHED 1'], 'none').failures, /no command in progress/)
    assert.match(failures('qresync', [1], [1], ['* VANISHED 1']).failures, /VANISHED of live UID 1/)
    assert.match(failures('qresync', [1, 3], [1, 3], ['* VANISHED 2']).failures, /cannot see/)
  })

  it('MODSEQ and UID in FETCH (RFC 7162 3.1, 3.2.4)', () => {
    assert.match(failures('condstore', [1], [1], ['* 1 FETCH (FLAGS ())']).failures, /without MODSEQ/)
    assert.equal(failures('condstore', [1], [1], ['* 1 FETCH (FLAGS ())'], 'seq', true).failures, '')
    assert.match(failures('qresync', [1], [1], ['* 1 FETCH (FLAGS () MODSEQ (3))']).failures, /without UID/)
    assert.match(
      failures('condstore', [1], [1], ['* 1 FETCH (MODSEQ (4) FLAGS ())', '* 1 FETCH (MODSEQ (3) FLAGS ())']).failures,
      /MODSEQ dropped 4 -> 3/,
    )
    assert.match(
      failures('condstore', [1], [1], ['* 1 FETCH (MODSEQ (4) FLAGS ())', '* 1 FETCH (MODSEQ (4) FLAGS (\\Seen))'])
        .failures,
      /at the same MODSEQ 4/,
    )
  })

  it('expands sequence sets either way round', () => {
    assert.deepEqual(expand('3:1,7'), [1, 2, 3, 7])
    assert.deepEqual(expand(''), [])
  })
})
