import assert from 'node:assert/strict'
import { test } from 'node:test'
import { vapidSubject } from '../../src/jmap/service.ts'

// Apple's push service answers 403 BadJwtToken to a sub at localhost: the default names the server itself
test('the VAPID subject defaults to the postmaster of the server, a configured one wins', () => {
  assert.equal(vapidSubject('', 'mail.example.com'), 'mailto:postmaster@mail.example.com')
  assert.equal(vapidSubject('https://example.com/contact', 'mail.example.com'), 'https://example.com/contact')
})
