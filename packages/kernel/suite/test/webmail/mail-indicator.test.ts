import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailIndicator } from '../../ui/webmail/mail-indicator.ts'

test('the Mail indicator shows the Inbox count while another app is open', () => {
  assert.deepEqual(mailIndicator(3, false), { text: '3', label: '3 unread' })
  assert.deepEqual(mailIndicator(1, false), { text: '1', label: '1 unread' })
})

test('the Mail indicator is hidden in Mail, where the sidebar shows the count, and with nothing unread', () => {
  assert.equal(mailIndicator(3, true), null)
  assert.equal(mailIndicator(0, false), null)
})

test('the Mail indicator caps its text at 99+ and keeps the exact count for screen readers', () => {
  assert.equal(mailIndicator(99, false)?.text, '99')
  assert.deepEqual(mailIndicator(100, false), { text: '99+', label: '100 unread' })
})
