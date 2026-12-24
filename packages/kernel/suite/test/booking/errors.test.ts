import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { BookingError, problems } from '../../src/booking/errors.ts'

describe('booking errors', () => {
  it('keep English text for API clients, with the code, reason and parameters the visitor app reads', () => {
    const long = problems.tooLong('note', 2000)
    assert.deepEqual(
      [long.code, long.message, long.field, long.reason, long.params],
      ['invalid', 'note is longer than 2000', 'note', 'too-long', { max: 2000 }],
    )
    assert.deepEqual(
      [
        problems.required('name'),
        problems.notText('note'),
        problems.control('note'),
        problems.notEmail(),
        problems.badStart(),
      ].map((e) => [e.message, e.reason]),
      [
        ['name is required', 'required'],
        ['note must be text', 'text'],
        ['note has control characters', 'control'],
        ['email is not an email address', 'email'],
        ['start must be a UTC date-time', 'start'],
      ],
    )
    assert.deepEqual(problems.noPage().params, {})
  })

  it('count the open bookings with the plural of English', () => {
    assert.equal(problems.tooManyOpen(1).message, 'at most 1 open booking per address')
    assert.equal(problems.tooManyOpen(3).message, 'at most 3 open bookings per address')
    assert.deepEqual(problems.tooManyOpen(3).params, { max: 3 })
    assert.equal(problems.tooManyOpen(3).code, 'too-many')
  })

  it('name the missing thing and the failing provider', () => {
    assert.deepEqual(
      [
        problems.noBooking(),
        problems.noMeeting(),
        problems.slotTaken(),
        problems.slotNotFree(),
        problems.notSaved(),
      ].map((e) => [e.code, e.message]),
      [
        ['not-found', 'no such booking'],
        ['not-found', 'no such meeting'],
        ['taken', 'that time is no longer free'],
        ['taken', 'that time is not free'],
        ['failed', 'the booking could not be saved'],
      ],
    )
    assert.equal(problems.providerFailed('jitsi', 'down').message, 'the video provider jitsi could not join: down')
    assert.equal(problems.providerNoUrl('jitsi').message, 'the video provider jitsi returned no http URL to join')
    assert.equal(problems.tooManyRequests().code, 'rate-limited')
    assert.equal(problems.needsKv().code, 'failed')
    assert.equal(problems.noProvider().message, 'no video provider is registered')
    assert.ok(problems.noPage() instanceof BookingError)
  })
})
