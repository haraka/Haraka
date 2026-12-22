import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type BadgeDevice, type BadgeInput, badgeAction, inboxUnread, updateBadge } from '../../src/webmail/badge.ts'

const ready: BadgeInput = { supported: true, enabled: true, signedIn: true, unread: 3, shown: null }

test('badgeAction: the Inbox unread count is set', () => {
  assert.deepEqual(badgeAction(ready), { kind: 'set', count: 3 })
  assert.deepEqual(badgeAction({ ...ready, unread: 128, shown: 3 }), { kind: 'set', count: 128 })
})

test('badgeAction: no unread mail clears the badge', () => {
  assert.deepEqual(badgeAction({ ...ready, unread: 0 }), { kind: 'clear' })
  assert.deepEqual(badgeAction({ ...ready, unread: 0, shown: 4 }), { kind: 'clear' })
})

test('badgeAction: the setting off clears the badge and never sets one', () => {
  for (const unread of [0, 3, null]) {
    assert.deepEqual(badgeAction({ ...ready, enabled: false, unread }), { kind: 'clear' })
    assert.deepEqual(badgeAction({ ...ready, enabled: false, unread, shown: 5 }), { kind: 'clear' })
  }
})

test('badgeAction: signed out clears the badge whatever the count', () => {
  for (const unread of [0, 3, null])
    assert.deepEqual(badgeAction({ ...ready, signedIn: false, unread }), { kind: 'clear' })
})

test('badgeAction: a count equal to what the badge shows leaves it, zero included', () => {
  assert.deepEqual(badgeAction({ ...ready, shown: 3 }), { kind: 'leave' })
  assert.deepEqual(badgeAction({ ...ready, unread: 0, shown: 0 }), { kind: 'leave' })
  assert.deepEqual(badgeAction({ ...ready, enabled: false, shown: 0 }), { kind: 'leave' })
  assert.deepEqual(badgeAction({ ...ready, signedIn: false, shown: 0 }), { kind: 'leave' })
})

test('badgeAction: an unknown count leaves the badge', () => {
  assert.deepEqual(badgeAction({ ...ready, unread: null }), { kind: 'leave' })
  assert.deepEqual(badgeAction({ ...ready, unread: null, shown: 2 }), { kind: 'leave' })
})

test('badgeAction: a device without the Badging API is left alone, whatever else holds', () => {
  for (const patch of [{}, { enabled: false }, { signedIn: false }, { unread: 0 }, { unread: null }]) {
    assert.deepEqual(badgeAction({ ...ready, ...patch, supported: false }), { kind: 'leave' })
  }
})

test('inboxUnread: the unread emails of the Inbox, not of another folder; null without an Inbox', () => {
  const boxes = [
    { role: 'junk', unreadEmails: 9 },
    { role: null, unreadEmails: 4 },
    { role: 'inbox', unreadEmails: 7 },
  ]
  assert.equal(inboxUnread(boxes), 7)
  assert.equal(inboxUnread(boxes.slice(0, 2)), null)
  assert.equal(inboxUnread([]), null)
})

function device(opts: { rejects?: boolean } = {}): BadgeDevice & { value: number } {
  const d = {
    value: 0,
    supported: true,
    enabled: async () => true,
    set: async (count: number) => {
      if (opts.rejects) throw new DOMException('no permission', 'NotAllowedError')
      d.value = count
    },
    clear: async () => {
      if (opts.rejects) throw new DOMException('no permission', 'NotAllowedError')
      d.value = 0
    },
  }
  return d
}

test('updateBadge applies the action to the device', async () => {
  const d = device()
  assert.equal(await updateBadge({ kind: 'set', count: 5 }, d), true)
  assert.equal(d.value, 5)
  assert.equal(await updateBadge({ kind: 'leave' }, d), true)
  assert.equal(d.value, 5)
  assert.equal(await updateBadge({ kind: 'clear' }, d), true)
  assert.equal(d.value, 0)
})

test('updateBadge swallows a rejection (no permission) and says it failed', async () => {
  const d = device({ rejects: true })
  assert.equal(await updateBadge({ kind: 'set', count: 5 }, d), false)
  assert.equal(await updateBadge({ kind: 'clear' }, d), false)
})
