import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { memoryQueue } from '../../../../../conformance/outbound/memory-queue.ts'
import { holdUntilOf, SUBMISSION_RETENTION_MS } from '../../src/jmap/mail/submission.ts'
import { ALICE, type Harness, harness, type Json, only } from './support.ts'

const A = ALICE.accountId
const DEST = { class: 'remote', domain: 'remote.example', transport: 'smtp', relay: null }

/** RFC 8621 §7 delayed send on the queue's holdUntil (RFC 4865 FUTURERELEASE): Undo Send for the webmail. */
describe('delayed send', () => {
  let h: Harness
  let clock = Date.UTC(2026, 10, 29, 12, 0, 0)
  const queue = memoryQueue({ now: () => clock })
  let drafts: string
  let identity: string
  before(async () => {
    h = await harness({ now: () => clock, server: { queue: () => queue } })
    const boxes = only(await h.call([['Mailbox/get', { accountId: A }, 'm']])).list as Json[]
    drafts = boxes.find((b) => b.role === 'drafts').id
    identity = only(await h.call([['Identity/get', { accountId: A }, 'i']])).list[0].id
  })
  after(() => h.close())

  const submit = async (parameters: Json) => {
    const [, sub] = await h.call([
      [
        'Email/set',
        {
          accountId: A,
          create: {
            d: {
              mailboxIds: { [drafts]: true },
              from: [{ email: 'alice@example.com' }],
              to: [{ email: 'dave@remote.example' }],
              subject: 'later',
              textBody: [{ partId: 't' }],
              bodyValues: { t: { value: 'x' } },
            },
          },
        },
        'e',
      ],
      [
        'EmailSubmission/set',
        {
          accountId: A,
          create: {
            s: {
              identityId: identity,
              emailId: '#d',
              envelope: {
                mailFrom: { email: 'alice@example.com', parameters },
                rcptTo: [{ email: 'dave@remote.example', parameters: null }],
              },
            },
          },
        },
        's',
      ],
    ])
    return sub[1]
  }

  it('advertises maxDelayedSend and FUTURERELEASE', async () => {
    const s = (await (await h.fetch('/jmap/session')).json()) as Json
    const sub = s.accounts[A].accountCapabilities['urn:ietf:params:jmap:submission']
    assert.equal(sub.maxDelayedSend, 30 * 86_400)
    assert.deepEqual(sub.submissionExtensions, { FUTURERELEASE: [String(30 * 86_400)] })
  })

  it('holds a submission, cancels it while pending, and the queue never hands it out', async () => {
    const r = await submit({ HOLDFOR: '30' })
    const s = r.created.s
    assert.equal(s.undoStatus, 'pending')
    assert.equal(s.sendAt, '2026-11-29T12:00:30Z')
    assert.equal(s._queueIds, undefined)
    assert.equal((await queue.lease(DEST, 10, 60_000)).length, 0)
    const listed = await queue.list({}, { limit: 10 })
    assert.equal(listed.items[0]?.holdUntil, clock + 30_000)
    assert.deepEqual(listed.items[0]?.mailParams, {})
    const c = only(
      await h.call([['EmailSubmission/set', { accountId: A, update: { [s.id]: { undoStatus: 'canceled' } } }, 'u']]),
    )
    assert.ok(s.id in c.updated)
    assert.equal((await queue.list({}, { limit: 10 })).items.length, 0)
    const got = only(await h.call([['EmailSubmission/get', { accountId: A, ids: [s.id] }, 'g']])).list[0]
    assert.equal(got.undoStatus, 'canceled')
    assert.equal(got.deliveryStatus['dave@remote.example'].delivered, 'no')
    assert.equal(got._queueIds, undefined)
    const again = only(
      await h.call([['EmailSubmission/set', { accountId: A, update: { [s.id]: { undoStatus: 'canceled' } } }, 'u']]),
    )
    assert.ok(s.id in again.updated)
  })

  it('becomes final when the hold ends, and then cannot be undone', async () => {
    const r = await submit({ HOLDUNTIL: '2026-11-29T12:00:10Z', BODY: '8BITMIME' })
    const s = r.created.s
    assert.equal(s.undoStatus, 'pending')
    clock += 11_000
    const leased = await queue.lease(DEST, 10, 60_000)
    assert.equal(leased.length, 1)
    assert.deepEqual(leased[0]?.item.mailParams, { BODY: '8BITMIME' })
    const got = only(await h.call([['EmailSubmission/get', { accountId: A, ids: [s.id] }, 'g']])).list[0]
    assert.equal(got.undoStatus, 'final')
    const q = only(await h.call([['EmailSubmission/query', { accountId: A, filter: { undoStatus: 'final' } }, 'q']]))
    assert.ok(q.ids.includes(s.id))
    const u = only(
      await h.call([['EmailSubmission/set', { accountId: A, update: { [s.id]: { undoStatus: 'canceled' } } }, 'u']]),
    )
    assert.equal(u.notUpdated[s.id].type, 'cannotUnsend')
    const bad = only(
      await h.call([['EmailSubmission/set', { accountId: A, update: { [s.id]: { undoStatus: 'pending' } } }, 'u']]),
    )
    assert.equal(bad.notUpdated[s.id].type, 'invalidProperties')
  })

  it('refuses bad or too long holds', async () => {
    for (const p of [
      { HOLDFOR: 'soon' },
      { HOLDFOR: String(31 * 86_400) },
      { HOLDFOR: '1', HOLDUNTIL: '2030-01-01T00:00:00Z' },
      { HOLDUNTIL: 'never' },
    ]) {
      const r = await submit(p)
      assert.equal(r.notCreated.s.type, 'invalidProperties', JSON.stringify(p))
    }
    assert.equal(holdUntilOf({ holdfor: '0' }, 1000), undefined)
    assert.equal(holdUntilOf(null, 1000), undefined)
  })

  it('forgets final submissions after their retention, so the type does not grow without bound', async () => {
    const old = (await submit(null)).created.s.id
    clock += SUBMISSION_RETENTION_MS + 1000
    const fresh = (await submit(null)).created.s.id
    const got = only(await h.call([['EmailSubmission/get', { accountId: A, ids: [old, fresh] }, 'g']]))
    assert.deepEqual([got.list.map((x: Json) => x.id), got.notFound], [[fresh], [old]])
  })
})
