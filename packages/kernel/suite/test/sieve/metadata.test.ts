import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type AccountStore, StoreError, type StoreErrorCode } from '#store'
import { readSieveMetadata } from '#sieve/metadata'

const refusing = (code: StoreErrorCode) =>
  ({
    mailboxes: async () => [{ id: 'm1', name: 'INBOX' }],
    getMetadata: async () => {
      throw new StoreError(code, code)
    },
  }) as unknown as AccountStore

test('metadata the store cannot give reads as none; another failure propagates', async () => {
  for (const code of ['STORE_CANNOT', 'STORE_NO_MAILBOX', 'STORE_NO_PERMISSION'] as const) {
    assert.equal(await readSieveMetadata(refusing(code), null, 'inbox', '/private/comment'), null, code)
  }
  await assert.rejects(readSieveMetadata(refusing('STORE_UNAVAILABLE'), null, null, '/private/comment'), {
    code: 'STORE_UNAVAILABLE',
  })
})
