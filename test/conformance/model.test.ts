import { describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import assert from 'node:assert/strict'
import path from 'node:path'
import fc from 'fast-check'
import { ModelFailure, runCase, runModel, type ModelSpec } from '../../conformance/model/run.ts'
import {
  checkTransition,
  imapModelSpec,
  key,
  newEffects,
  type Box,
  type ImapSystem,
  type Snapshot,
  type Step,
} from '../../conformance/model/imap.ts'
import { commandSystem } from '../../conformance/lib/system.ts'
import { RawImap } from '../../conformance/clients/imap-raw.ts'
import { startMini, type MiniBug } from '../support/mini-imap.ts'
import { tmpDir } from '../support/tmp.ts'

/** a counter that must only grow; `bug` makes `add` subtract past 5 */
function counterSpec(bug: boolean, finish: string[] = []): ModelSpec<{ n: number }, number, number, null> {
  return {
    start: async () => ({ n: 0 }),
    stop: async () => {},
    snapshot: async (s) => s.n,
    steps: fc.array(fc.nat(3), { maxLength: 10 }),
    apply: async (s, step) => ({ sys: { n: bug && s.n > 5 ? s.n - step - 1 : s.n + step }, effects: null }),
    check: (prev, next) => (next < prev ? [`dropped ${prev} -> ${next}`] : []),
    finish: async () => finish,
  }
}

describe('model scaffolding', () => {
  it('passes a correct system and shrinks a failing one to a counterexample', async () => {
    await runModel(counterSpec(false), { numRuns: 20, seed: 1 })
    await assert.rejects(runModel(counterSpec(true), { numRuns: 50, seed: 1 }), /dropped/)
    await assert.rejects(runCase(counterSpec(false, ['verify failed']), [1]), ModelFailure)
    process.env.PROPERTY_SEED = '7'
    process.env.PROPERTY_RUNS = '3'
    await runModel(counterSpec(false))
    delete process.env.PROPERTY_SEED
    delete process.env.PROPERTY_RUNS
  })
})

const box = (path: string, uidnext: number, hms: number, msgs: [number, string, number, string][]): Box => ({
  path,
  uidnext,
  hms,
  msgs: new Map(msgs.map(([uid, xid, modseq, flags]) => [uid, { xid, modseq, flags }])),
})

describe('IMAP invariants', () => {
  const prev: Snapshot = new Map([
    [
      1,
      box('INBOX', 3, 5, [
        [1, 'a', 2, ''],
        [2, 'b', 3, ''],
      ]),
    ],
    [2, box('Archive', 1, 1, [])],
  ])

  it('accepts an explained change', () => {
    const fx = newEffects()
    fx.touched.add(key(1, 1))
    fx.removed.add(key(1, 2))
    fx.arrivals.set(2, ['b'])
    const next: Snapshot = new Map([
      [1, box('INBOX', 3, 7, [[1, 'a', 6, '\\Seen']])],
      [2, box('Archive', 2, 7, [[1, 'b', 7, '']])],
    ])
    assert.deepEqual(checkTransition(prev, next, fx, new Set([1, 2])), [])
  })

  it('names each broken promise', () => {
    const fx = newEffects()
    const next: Snapshot = new Map([
      [
        1,
        box('Inbox2', 2, 4, [
          [1, 'z', 1, 'x'],
          [0, 'n', 9, ''],
        ]),
      ],
      [3, box('New', 1, 1, [[1, 'q', 1, '']])],
    ])
    const ever = new Set([1, 2, 3])
    assert.deepEqual(checkTransition(prev, next, fx, ever), [
      'mailbox 1 renamed from INBOX to Inbox2',
      'UIDNEXT of Inbox2 dropped 3 -> 2',
      'HIGHESTMODSEQ of Inbox2 dropped 5 -> 4',
      'Inbox2 UID 1 changed message a -> z',
      'Inbox2 UID 1 MODSEQ dropped',
      'Inbox2 UID 1 flags changed untouched',
      'Inbox2 UID 1 flags changed without a new MODSEQ',
      'MODSEQ 9 of Inbox2 UID 0 above HIGHESTMODSEQ 4',
      'Inbox2 new UID 0 below old UIDNEXT 3',
      'message n appeared in Inbox2 unexplained (duplicate?)',
      'INBOX UID 2 (message b) lost',
      'UIDVALIDITY 3 reused (New)',
      'new mailbox New has unexpected messages q',
      'mailbox Archive vanished',
    ])
    const restarted = { ...newEffects(), restarted: true }
    assert.deepEqual(checkTransition(prev, new Map([...prev].slice(0, 1)), restarted, new Set()).slice(0, 1), [
      'restart changed the mailboxes',
    ])
  })
})

async function miniSystem(bug?: MiniBug): Promise<ImapSystem> {
  const dataFile = path.join(tmpDir('model'), 'state.json')
  const launch = async (): Promise<ImapSystem> => {
    const s = await startMini({ dataFile, bug })
    return {
      imapPort: s.imapPort,
      lmtpPort: s.lmtpPort,
      restart: async () => {
        await s.close()
        return launch()
      },
      close: () => s.close(),
    }
  }
  return launch()
}

const creds = { user: 'u', pass: 'p', rcpt: 'u@x' }

describe('IMAP model test', () => {
  it('passes random concurrent sessions against a correct server', { timeout: 120_000 }, async () => {
    await runModel(
      imapModelSpec(() => miniSystem(), creds, 12),
      { numRuns: 8, seed: 42 },
    )
  })

  it('catches a server that reuses a UID after its mailbox empties', async () => {
    const steps: Step[] = [
      { ops: [{ t: 'append', box: 1, flags: [] }] },
      { ops: [{ t: 'expunge', box: 1, uid: 0 }] },
      { ops: [{ t: 'append', box: 1, flags: [0] }] },
    ]
    await runCase(
      imapModelSpec(() => miniSystem(), creds),
      steps,
    )
    await assert.rejects(
      runCase(
        imapModelSpec(() => miniSystem('reuse-uid'), creds),
        steps,
      ),
      /new UID 1 below old UIDNEXT 2/,
    )
  })

  it('covers every step kind on a scripted run', async () => {
    const steps: Step[] = [
      { ops: [{ t: 'lmtp' }, { t: 'append', box: 0, flags: [1] }, { t: 'append', box: 2, flags: [] }] },
      {
        ops: [
          { t: 'store', box: 0, uid: 0, mode: '+', flags: [3] },
          { t: 'fetch', box: 0, uid: 1 },
        ],
      },
      {
        ops: [
          { t: 'copy', box: 0, uid: 0, to: 1 },
          { t: 'pipeline', box: 2, uid: 0, flags: [2], undo: true },
        ],
      },
      {
        ops: [
          { t: 'move', box: 0, uid: 1, to: 2 },
          { t: 'copy', box: 1, uid: 40, to: 0 },
          { t: 'store', box: 4, uid: 0, mode: '', flags: [] },
        ],
      },
      { solo: { t: 'create', box: 3 } },
      { solo: { t: 'rename', box: 3, to: 4 } },
      { solo: { t: 'delete', box: 4 } },
      { solo: { t: 'delete', box: 5 } },
      { solo: { t: 'rename', box: 0, to: 3 } },
      { solo: { t: 'restart' } },
      { ops: [{ t: 'store', box: 3, uid: 0, mode: '-', flags: [1] }] },
    ]
    await runCase(
      imapModelSpec(() => miniSystem(), creds),
      steps,
    )
  })

  it('drives a server process through commandSystem, restart included', async () => {
    const mini = path.join(import.meta.dirname, '..', 'support', 'mini-imap.ts')
    const start = commandSystem((dir) => ({ command: process.execPath, args: [mini, path.join(dir, 'state.json')] }))
    await runCase(imapModelSpec(start, creds), [
      { ops: [{ t: 'append', box: 0, flags: [] }] },
      { solo: { t: 'restart' } },
    ])
  })
})

describe('raw IMAP client', () => {
  it('drains unsolicited lines and waits for one with a timeout', async () => {
    const s = await startMini()
    const c = new RawImap(s.imapPort)
    assert.match(await c.greeting, /^\* OK/)
    assert.equal(await c.waitLine(30), null)
    c.socket.write('X1 NOOP\r\n')
    assert.equal(await c.waitLine(1000), 'X1 OK done')
    c.socket.write('X2 NOOP\r\nX3 NOOP\r\n')
    assert.equal(await c.waitLine(10_000), 'X2 OK done')
    const rest = await waitFor(() => {
      const lines = c.drain()
      return lines.length > 0 && lines
    }, 'the X3 reply')
    assert.deepEqual(rest, ['X3 OK done'])
    const refused = await c.run('APPEND Nowhere', 'x')
    assert.match(refused.at(-1) as string, /NO \[TRYCREATE\]/)
    c.close()
    await s.close()
  })
})
