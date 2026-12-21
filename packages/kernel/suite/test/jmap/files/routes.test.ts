import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type Authenticator, tokenAuthenticator } from '../../../src/jmap/index.ts'
import { ALICE, BOB, type Json } from '../support.ts'
import { world } from './kit.ts'

describe('FileNode routes and switches', () => {
  it('asks for the files login service only on the direct write route', async () => {
    const seen: (string | undefined)[] = []
    const tokens = tokenAuthenticator(new Map([['alice-token', ALICE]]))
    const authenticate: Authenticator = (request, signal, client, service) => {
      seen.push(service)
      return tokens(request, signal, client, service)
    }
    const { alice } = await world({ server: { authenticate } })
    const f = await alice.file('f')
    const blobId = (await alice.node(f)).blobId
    seen.length = 0
    await alice.h.fetch(`/jmap/files/write/${f}`, { method: 'PUT', token: alice.token, body: 'x' })
    await alice.h.fetch('/jmap/session', { token: alice.token })
    await alice.h.fetch(`/jmap/download/${alice.acc}/${blobId}/f`, { token: alice.token })
    assert.deepEqual(seen, ['files', undefined, undefined])
  })

  it('offers no files in an account whose domain switched them off', async () => {
    const { alice, bob } = await world({
      server: {
        files: {
          maxFileSize: 1_000_000,
          maxPendingUpload: 1_000_000,
          allowed: async (owner) => owner.username !== BOB.username,
        },
      },
    })
    const session = async (u: typeof alice) =>
      (await (await u.h.fetch('/jmap/session', { token: u.token })).json()) as Json
    assert.ok((await session(alice)).accounts[alice.acc].accountCapabilities['urn:ietf:params:jmap:filenode'])
    assert.equal((await session(bob)).accounts[bob.acc].accountCapabilities['urn:ietf:params:jmap:filenode'], undefined)
    assert.equal(await bob.fails('FileNode/get', { accountId: bob.acc, ids: [] }), 'accountNotSupportedByMethod')
    assert.equal((await alice.get([])).state.startsWith('f'), true)
  })

  it('answers the write route with 404 for a bad id encoding and an unknown route below it', async () => {
    const { alice } = await world()
    assert.equal(
      (await alice.h.fetch('/jmap/files/write/%E0%A4%A', { method: 'PUT', token: alice.token, body: 'x' })).status,
      400,
    )
    assert.equal((await alice.h.fetch('/jmap/files/elsewhere', { token: alice.token })).status, 404)
  })

  it('refuses download methods other than GET and HEAD', async () => {
    const { alice } = await world()
    const f = await alice.file('f')
    const res = await alice.h.fetch(`/jmap/download/${alice.acc}/${(await alice.node(f)).blobId}/f`, {
      method: 'POST',
      token: alice.token,
    })
    assert.equal(res.status, 405)
  })
})
