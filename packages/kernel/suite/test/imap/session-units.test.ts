import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Actor, MailView, MailboxInfo, SharingService } from '#store'
import { SessionAccounts } from '../../src/imap/session/accounts.ts'
import { listEntries } from '../../src/imap/session/list.ts'
import { compileSearch, UnsupportedKey, usesModseq } from '../../src/imap/session/search.ts'
import { View } from '../../src/imap/session/view.ts'
import { DEFAULT_NAMESPACES } from '../../src/imap/namespace.ts'

const view = new View({ id: 'm', name: 'INBOX' } as unknown as MailboxInfo, false, Uint32Array.from([1, 2, 3]), 4, 1n)
view.recent.add(3)
const ctx = { view, saved: [2] }

describe('SEARCH keys to the store query', () => {
  it('maps every key kind', () => {
    assert.deepEqual(compileSearch({ key: 'HEADER', name: 'X-A', value: 'b' }, ctx), {
      key: 'header',
      name: 'X-A',
      value: 'b',
    })
    assert.deepEqual(compileSearch({ key: 'THREADID', id: 't' }, ctx), { key: 'threadId', id: 't' })
    assert.deepEqual(compileSearch({ key: 'EMAILID', id: 'e' }, ctx), { key: 'emailId', id: 'e' })
    assert.deepEqual(compileSearch({ key: 'SAVEDATESUPPORTED' }, ctx), { key: 'all' })
    assert.deepEqual(compileSearch({ key: 'OLD' }, ctx), { op: 'not', of: { key: 'uid', set: { ranges: [[3, 3]] } } })
    assert.deepEqual(compileSearch({ key: 'UID', set: { type: 'saved' } }, ctx), {
      key: 'uid',
      set: { ranges: [[2, 2]] },
    })
    assert.deepEqual(compileSearch({ key: 'MODSEQ', modseq: 5n, entry: { name: '/flags/\\seen', type: 'all' } }, ctx), {
      key: 'modseq',
      min: 5n,
      entry: { name: '/flags/\\seen', type: 'all' },
    })
    assert.throws(() => compileSearch({ key: 'FILTER', name: 'x' }, ctx), UnsupportedKey)
    assert.equal(
      usesModseq({ key: 'NOT', of: { key: 'OR', of: [{ key: 'ALL' }, { key: 'MODSEQ', modseq: 1n }] } }),
      true,
    )
    assert.equal(usesModseq({ key: 'ALL' }), false)
  })
})

describe('SEARCH sequence sets', () => {
  const big = new View(
    { id: 'm', name: 'INBOX' } as unknown as MailboxInfo,
    false,
    Uint32Array.from({ length: 1_000_000 }, (_, i) => 2 * i + 1),
    2_000_001,
    1n,
  )

  it('compiles a span of the view to one UID range', () => {
    const gappy = new View({ id: 'm' } as unknown as MailboxInfo, false, Uint32Array.from([2, 5, 9, 12]), 13, 1n)
    const g = { view: gappy, saved: null }
    const set = (...ranges: [number | '*', number | '*'][]) => ({ type: 'set' as const, ranges })
    assert.deepEqual(compileSearch({ key: 'SEQ', set: set([2, 3], ['*', 4], [9, 9]) }, g), {
      key: 'uid',
      set: { ranges: [[5, 12]] },
    })
    assert.deepEqual(compileSearch({ key: 'UID', set: set([1, 6], [10, '*']) }, g), {
      key: 'uid',
      set: {
        ranges: [
          [2, 5],
          [12, 12],
        ],
      },
    })
    assert.deepEqual(compileSearch({ key: 'UID', set: set([6, 8]) }, g), { key: 'uid', set: { ranges: [] } })
  })

  it('does not list the UIDs of every key', () => {
    const keys = Array.from({ length: 1000 }, () => ({
      key: 'SEQ' as const,
      set: { type: 'set' as const, ranges: [[1, '*'] as [number, '*']] },
    }))
    // listed, the 1000 keys would be 1000 sets of a million ranges each: the test runner's timeout catches that
    const query = compileSearch({ key: 'AND', of: keys }, { view: big, saved: null }) as unknown as { of: unknown[] }
    assert.equal(query.of.length, 1000)
    assert.deepEqual(query.of[0], { key: 'uid', set: { ranges: [[1, 1_999_999]] } })
  })
})

describe('LIST entries', () => {
  it('puts INBOX first and adds the parent levels of mailboxes and subscriptions', () => {
    const mb = (name: string) => ({ name }) as unknown as MailboxInfo
    const e = listEntries([mb('b'), mb('INBOX'), mb('a/x')], ['z/y'])
    assert.deepEqual(
      e.map((x) => [x.name, x.mailbox !== null, x.hasChildren, x.childSubscribed]),
      [
        ['INBOX', true, false, false],
        ['a', false, true, false],
        ['a/x', true, false, false],
        ['b', true, false, false],
        ['z', false, false, true],
        ['z/y', false, false, false],
      ],
    )
    assert.equal(listEntries([mb('b')], []).length, 1)
  })

  it('stays linear in the number of mailboxes', () => {
    // quadratic, 100k mailboxes take minutes: the test runner's timeout catches that
    const boxes = Array.from({ length: 100_000 }, (_, i) => ({ name: `F${i % 50}/S${i}` }) as unknown as MailboxInfo)
    const e = listEntries(
      boxes,
      boxes.map((b) => b.name),
    )
    assert.equal(e.length, 100_050)
    assert.equal(e.filter((x) => x.hasChildren && x.childSubscribed).length, 50)
  })
})

describe('the accounts a session sees', () => {
  it('reads the share index once until a grant changes', async () => {
    let reads = 0
    let changed: () => void = () => {}
    const sharing = {
      watchAccess: (_: Actor, listener: () => void) => {
        changed = listener
        return () => {}
      },
      accounts: async () => {
        reads++
        if (reads === 3) changed()
        return []
      },
    } as unknown as SharingService
    const accounts = new SessionAccounts(
      sharing,
      {} as Actor,
      {} as MailView,
      DEFAULT_NAMESPACES,
      AbortSignal.timeout(5000),
    )
    await accounts.all()
    await accounts.all()
    assert.equal(reads, 1)
    changed()
    await accounts.all()
    assert.equal(reads, 2)
    changed()
    await accounts.all()
    await accounts.all()
    assert.equal(reads, 4, 'a list read while a grant changed is read again')
  })
})
