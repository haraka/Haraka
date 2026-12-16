import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { harness, only } from './support.ts'

const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:contacts']

describe('the company directory book', () => {
  it('is read once per tenant for every account, not once per account', async () => {
    let lists = 0
    const directoryBook = {
      enabled: () => true,
      list: async () => {
        lists++
        return [
          {
            id: 'carol' as never,
            kind: 'individual' as const,
            name: 'carol',
            displayName: 'Carol',
            emails: ['carol@example.com'],
          },
        ]
      },
    }
    const h = await harness({ server: { directoryBook } })
    try {
      for (const [token, accountId] of [
        ['alice-token', 'acc-alice'],
        ['bob-token', 'acc-bob'],
      ]) {
        const books = only(await h.call([['AddressBook/get', { accountId }, 'b']], { token, using: USING })).list
        assert.ok(
          books.some((b: { id: string }) => b.id === 'directory'),
          token,
        )
      }
      assert.equal(lists, 1)
    } finally {
      await h.close()
    }
  })

  it('reads the directory again after a failed read', async () => {
    let fail = true
    const directoryBook = {
      enabled: () => true,
      list: async () => {
        if (fail) throw new Error('directory down')
        return []
      },
    }
    const h = await harness({ server: { directoryBook } })
    try {
      const get = () => h.call([['AddressBook/get', { accountId: 'acc-alice' }, 'b']], { using: USING })
      assert.equal((await get())[0][0], 'error')
      fail = false
      assert.ok(only(await get()).list.some((b: { id: string }) => b.id === 'directory'))
    } finally {
      await h.close()
    }
  })
})
