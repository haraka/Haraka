import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BlobId, MailboxId, Modseq } from 'haraka/core'
import type { Change } from 'haraka-suite/store'
import { StoreLedger } from '../../conformance/store/crash-kit.ts'
import { buildFixtureIndex } from '../../conformance/store/fixture-index.ts'
import { checkTransition, type Snapshot } from '../../conformance/store/model.ts'

const A = 'a' as MailboxId
const B = 'b' as MailboxId
type Msg = { emailId: string; flags: string; modseq: Modseq }
const box = (name: string, uidValidity: number, uidNext: number, hms: Modseq, messages: [number, Msg][]) => ({
  name,
  uidValidity,
  uidNext,
  highestModseq: hms,
  messages: new Map(messages),
})
const snap = (highest: Modseq, boxes: Iterable<readonly [MailboxId, unknown]>, log: readonly Change[]): Snapshot => ({
  highest,
  boxes: new Map(boxes) as Snapshot['boxes'],
  log,
})
const m = (emailId: string, flags: string, modseq: Modseq): Msg => ({ emailId, flags, modseq })

describe('the model test oracle (checkTransition)', () => {
  const created: Change = { type: 'mailbox-create', modseq: 1n, mailbox: A, name: 'A' }
  const prev = snap(
    2n,
    [[A, box('A', 10, 2, 2n, [[1, m('e1', '', 2n)]])]],
    [created, { type: 'append', modseq: 2n, mailbox: A, uid: 1, emailId: 'e1' as never, flags: [] }],
  )

  it('accepts a transition the log explains', () => {
    const log: Change[] = [
      ...prev.log,
      { type: 'flags', modseq: 3n, mailbox: A, uids: { ranges: [[1, 1]] }, flags: ['\\Seen'] },
      { type: 'mailbox-create', modseq: 4n, mailbox: B, name: 'B' },
      { type: 'mailbox-rename', modseq: 5n, mailbox: B, from: 'B', to: 'C' },
      { type: 'acl', modseq: 6n, mailbox: B, entry: { identifier: 'x', rights: 'l' } },
    ]
    const next = snap(
      6n,
      [
        [A, box('A', 10, 2, 3n, [[1, m('e1', '\\seen', 3n)]])],
        [B, box('C', 11, 1, 4n, [])],
      ],
      log,
    )
    assert.deepEqual(checkTransition(prev, next, new Set([10]), false), [])
  })

  it('reports every kind of unexplained change', () => {
    const log: Change[] = [
      ...prev.log.slice(0, 1),
      { type: 'append', modseq: 2n, mailbox: A, uid: 1, emailId: 'e1' as never, flags: [] },
      { type: 'mailbox-create', modseq: 1n, mailbox: 'x' as MailboxId, name: 'x' },
      { type: 'append', modseq: 3n, mailbox: A, uid: 1, emailId: 'x' as never, flags: [] },
      { type: 'append', modseq: 9n, mailbox: 'zz' as MailboxId, uid: 1, emailId: 'x' as never, flags: [] },
      { type: 'flags', modseq: 3n, mailbox: A, uids: { ranges: [[7, 7]] } },
      { type: 'expunge', modseq: 3n, mailbox: A, uids: { ranges: [[8, 8]] } },
      { type: 'mailbox-rename', modseq: 3n, mailbox: A, from: 'Q', to: 'R' },
      { type: 'mailbox-delete', modseq: 3n, mailbox: 'gone' as MailboxId },
    ]
    const next = snap(
      1n,
      [
        [
          A,
          box('Z', 99, 1, 1n, [
            [1, m('e9', 'x', 5n)],
            [4, m('e4', '', 1n)],
          ]),
        ],
        ['new' as MailboxId, box('N', 10, 1, 1n, [])],
      ],
      log,
    )
    const f = checkTransition(
      { ...prev, log: [...prev.log, { type: 'mailbox-create', modseq: 1n, mailbox: 'x' as MailboxId, name: 'x' }] },
      next,
      new Set([10]),
      true,
    ).join('\n')
    for (const want of [
      'HIGHESTMODSEQ dropped',
      'a restart added',
      'outside',
      'append into unknown mailbox',
      'UID 1 reused',
      'flags on missing',
      'expunge of missing',
      'rename from Q',
      'appeared without a change',
      'UIDVALIDITY changed',
      'UIDNEXT dropped',
      'HIGHESTMODSEQ dropped',
      'at or above UIDNEXT',
      'MODSEQ above HIGHESTMODSEQ',
      'the log says',
    ])
      assert.ok(f.includes(want), `${want} in\n${f}`)
    assert.ok(
      checkTransition(prev, snap(2n, prev.boxes, prev.log.slice(1)), new Set(), false).includes(
        'the change log was rewritten',
      ),
    )
    const gone = checkTransition(prev, snap(2n, [], prev.log), new Set(), false).join('\n')
    assert.match(gone, /mailbox a vanished without a change/)
    const lost = checkTransition(prev, snap(2n, [[A, box('A', 10, 2, 2n, [])]], prev.log), new Set(), false).join('\n')
    assert.match(lost, /A:1 vanished without a change/)
    const reused = checkTransition(
      prev,
      snap(
        3n,
        [...prev.boxes, [B, box('B', 10, 1, 3n, [])]],
        [...prev.log, { type: 'mailbox-create', modseq: 3n, mailbox: B, name: 'B' }],
      ),
      new Set([10]),
      false,
    )
    assert.deepEqual(reused, ['UIDVALIDITY 10 reused for B'])
    const flagsFromNext = checkTransition(
      prev,
      snap(
        3n,
        [[A, box('A', 10, 2, 3n, [[1, m('e1', 'k', 3n)]])]],
        [...prev.log, { type: 'flags', modseq: 3n, mailbox: A, uids: { ranges: [[1, 1]] } }],
      ),
      new Set(),
      false,
    )
    assert.deepEqual(flagsFromNext, [])
  })
})

describe('the crash oracle (StoreLedger)', () => {
  it('reports lost, moved, duplicated, unknown and unflagged messages and reused UIDs and MODSEQs', () => {
    const l = new StoreLedger()
    const [a, b, c, d] = [l.newId(), l.newId(), l.newId(), l.newId()]
    l.seen('INBOX', 1, '5')
    l.seen('INBOX', 1, '5')
    l.ack(a, { box: 'INBOX', uid: 1 }, 'append')
    l.ack(b, { box: 'INBOX', uid: 2 }, 'append')
    l.ack(c, { box: 'INBOX', uid: 3 }, 'append')
    l.ack(d, { box: 'Archive', uid: 1 }, 'move')
    l.flagged.add(c)
    const found = new Map([
      [b, [{ box: 'Archive' as const, uid: 9, flagged: false }]],
      [c, [{ box: 'INBOX' as const, uid: 3, flagged: false }]],
      [
        d,
        [
          { box: 'Archive' as const, uid: 1, flagged: false },
          { box: 'INBOX' as const, uid: 4, flagged: false },
        ],
      ],
      ['999', [{ box: 'INBOX' as const, uid: 5, flagged: false }]],
    ])
    const failures = l
      .reconcile(found, { INBOX: { uidNext: 1, highestModseq: 1n }, Archive: { uidNext: 10, highestModseq: 2n } })
      .join('\n')
    for (const want of [
      'UID 1 in INBOX handed out twice',
      'MODSEQ 5 handed out twice',
      `acknowledged message ${a} found 0 times`,
      `message ${b} at Archive:9, acknowledged at INBOX:2`,
      `message ${c} lost an acknowledged`,
      `message ${d} duplicated`,
      'unknown message 999',
      'INBOX UIDNEXT 1 not above UID 1',
      'HIGHESTMODSEQ 2 below MODSEQ 5',
    ])
      assert.ok(failures.includes(want), `${want} in\n${failures}`)
    l.inflight.set(b, 'INBOX')
    assert.equal(l.acked.get(b)?.box, 'Archive')
  })
})

describe('the fixture indexer', () => {
  it('copes with a message without a blank line, headers or a parsable date', () => {
    const blob = '0'.repeat(64) as BlobId
    const bare = buildFixtureIndex(Buffer.from('X-Only: 1'), blob, 42)
    assert.equal(bare.sort.date, 42)
    assert.equal(bare.envelope.subject, null)
    assert.equal(bare.envelope.from, null)
    assert.equal(bare.preview, null)
    assert.equal(bare.thread.messageId, null)
    assert.equal(bare.text.from, '')
    const odd = buildFixtureIndex(
      Buffer.from(
        'From: "Quoted" <q@x>, bare@y\r\nTo: <only@z>\r\nDate: nonsense\r\nSubject: Re: Fwd: hi\r\n\r\nline\n',
      ),
      blob,
      7,
    )
    assert.deepEqual(
      odd.envelope.from?.map((a) => a.name),
      ['Quoted', null],
    )
    assert.equal(odd.envelope.to?.[0]?.name, null)
    assert.equal(odd.sort.date, 7)
    assert.equal(odd.sort.subject, 'hi')
    assert.equal(odd.thread.isReply, true)
    assert.equal(odd.root.lines, 1)
  })
})
