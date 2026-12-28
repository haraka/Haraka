import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type WorkerContainer, watchUpdates } from '../../src/webmail/update-watch.ts'

/** A service worker container with a `controller`; `takeOver` fires `controllerchange`. */
function container(controller: unknown) {
  const listeners = new Set<() => void>()
  return {
    controller,
    addEventListener: (_type, l) => void listeners.add(l),
    removeEventListener: (_type, l) => void listeners.delete(l),
    takeOver: () => {
      for (const l of listeners) l()
    },
  } satisfies WorkerContainer & { takeOver(): void }
}

test('a worker taking over a page that had one is an update, each time', () => {
  const c = container({})
  let updates = 0
  watchUpdates(c, () => updates++)
  c.takeOver()
  c.takeOver()
  assert.equal(updates, 2)
})

test('the first worker of a page is no update', () => {
  const c = container(null)
  let updates = 0
  watchUpdates(c, () => updates++)
  c.takeOver()
  assert.equal(updates, 0, 'the install of the first worker')
  c.takeOver()
  assert.equal(updates, 1, 'the next one replaces it')
})

test('the cleanup stops the watch', () => {
  const c = container({})
  let updates = 0
  watchUpdates(c, () => updates++)()
  c.takeOver()
  assert.equal(updates, 0)
})
