import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { Principal } from '@haraka/auth'
import type { AccountId } from 'haraka/core'
import { jmapPrincipalId } from '../../../src/jmap/index.ts'
import { CAST, type Json, type MatrixWorld, matrixWorld, person, T1 } from '../matrix/world.ts'

const pid = (p: Principal) => jmapPrincipalId(p.id)

/** The first response, failing loudly on an error. */
const one = (res: Json[]): Json => {
  if (res[0]?.[0] === 'error') throw new Error(JSON.stringify(res[0]))
  return res[0][1]
}

describe('Principal/getAvailability beyond the instance index window', () => {
  let w: MatrixWorld
  before(async () => {
    w = await matrixWorld()
  })
  after(() => w.close())

  it('expands a weekly event for a range five years after its index window', async () => {
    const o = w.directory.add(person('avail', T1))
    const account = o.account as AccountId
    const made = one(
      await w.call(o, [
        ['Calendar/set', { accountId: account, create: { c: { name: 'Busy' } } }, 'c'],
        [
          'CalendarEvent/set',
          {
            accountId: account,
            create: {
              e: {
                calendarIds: { '#c': true },
                title: 'Weekly',
                start: '2026-03-02T09:00:00',
                timeZone: 'Etc/UTC',
                duration: 'PT1H',
                recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly' },
              },
            },
          },
          'e',
        ],
      ]),
    )
    const cal = made.created.c.id
    one(
      await w.call(o, [
        [
          'Calendar/set',
          { accountId: account, update: { [cal]: { [`shareWith/${pid(CAST.bob)}`]: { mayReadFreeBusy: true } } } },
          's',
        ],
      ]),
    )
    // indexed around 2026 (window 2024..2028); five years on, the range is beyond it
    w.advance(5 * 365 * 86_400_000)
    const ask = async (utcStart: string, utcEnd: string) =>
      one(
        await w.call(CAST.bob, [
          ['Principal/getAvailability', { accountId: CAST.bob.account, id: pid(o), utcStart, utcEnd }, 'a'],
        ]),
      )
    assert.deepEqual(
      (await ask('2031-03-03T00:00:00Z', '2031-03-04T00:00:00Z')).list.map((b: Json) => [
        b.utcStart,
        b.utcEnd,
        b.busyStatus,
      ]),
      [['2031-03-03T09:00:00Z', '2031-03-03T10:00:00Z', 'confirmed']],
    )
    assert.deepEqual((await ask('2031-03-04T00:00:00Z', '2031-03-05T00:00:00Z')).list, [])
  })
})
