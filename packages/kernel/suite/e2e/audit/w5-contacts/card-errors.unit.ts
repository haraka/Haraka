import assert from 'node:assert/strict'
import test from 'node:test'
import { cardErrors, emptyCardForm } from '../../../src/webmail/card.ts'

// WM-CON-023: a server with no default address book cannot be made on the suite, so the form check is read directly
test('WM-CON-023: a form without an address book is refused with "Choose an address book"', () => {
  const form = { ...emptyCardForm(''), given: 'Ada' }
  assert.deepEqual(cardErrors(form), ['Choose an address book'])
  assert.deepEqual(cardErrors({ ...form, bookId: 'b1' }), [])
})

test('WM-CON-023: an empty form with no book names both problems', () => {
  assert.deepEqual(cardErrors(emptyCardForm('')), [
    'Enter a name, an organisation or an email address',
    'Choose an address book',
  ])
})
