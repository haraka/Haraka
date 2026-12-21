import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { USING } from '../support.ts'
import { type Json, harness } from '../support.ts'
import { type Who, world } from './kit.ts'

const FILENODE = 'urn:ietf:params:jmap:filenode'
const MARKER = 'https://harakamail.com/jmap/filenode-draft'

const session = async (u: Who): Promise<Json> => (await u.h.fetch('/jmap/session', { token: u.token })).json()

describe('FileNode session and capability (FILENODE.md §14.1)', () => {
  it('S01 lists the capability and the draft marker with its revision', async () => {
    const { alice } = await world()
    const s = await session(alice)
    assert.deepEqual(s.capabilities[FILENODE], {})
    assert.deepEqual(s.capabilities[MARKER], { draft: 'draft-ietf-jmap-filenode', revision: 22, experimental: true })
  })

  it('S02 gives the account the ten properties of D22 §2.1', async () => {
    const { alice } = await world()
    const cap = (await session(alice)).accounts[alice.acc].accountCapabilities[FILENODE]
    assert.deepEqual(Object.keys(cap).toSorted(), [
      'caseInsensitiveNames',
      'fileNodeQuerySortOptions',
      'forbiddenNameChars',
      'maxFileNodeDepth',
      'maxSizeFileNodeName',
      'mayCreateTopLevelFileNode',
      'supportedNodeTypes',
      'webTrashUrl',
      'webUrlTemplate',
      'webWriteUrlTemplate',
    ])
    assert.ok(cap.supportedNodeTypes.includes('Directory') && cap.supportedNodeTypes.includes('File'))
    assert.ok(cap.fileNodeQuerySortOptions.includes('id') && cap.fileNodeQuerySortOptions.includes('name'))
    assert.ok(cap.maxSizeFileNodeName >= 100)
    assert.equal(cap.mayCreateTopLevelFileNode, true)
    assert.match(cap.webWriteUrlTemplate, /\/jmap\/files\/write\/\{id\}$/)
  })

  it('S03 makes the own account the primary file account', async () => {
    const { alice } = await world()
    assert.equal((await session(alice)).primaryAccounts[FILENODE], alice.acc)
  })

  it('S04 refuses a FileNode method without the capability in using', async () => {
    const { alice } = await world()
    const type = await alice.fails('FileNode/get', { accountId: alice.acc, ids: [] }, USING.slice(0, 1))
    assert.equal(type, 'unknownMethod')
  })

  it('S05 offers nothing without a files service', async () => {
    const h = await harness()
    const res = await h.fetch('/jmap/session')
    const s = (await res.json()) as Json
    assert.equal(s.capabilities[FILENODE], undefined)
    assert.equal(s.capabilities[MARKER], undefined)
    assert.equal(s.primaryAccounts[FILENODE], undefined)
    const bad = await h.fetch('/jmap/api', {
      method: 'POST',
      body: JSON.stringify({ using: [FILENODE], methodCalls: [] }),
    })
    assert.equal(bad.status, 400)
    assert.match(((await bad.json()) as Json).type, /unknownCapability$/)
    await h.close()
  })

  it('S06 lists a shared account in Principal/get but not the session until subscribed (S07)', async () => {
    const { alice, bob } = await world({ groups: { staff: ['bob', 'carol'] } })
    const dir = await alice.dir('D')
    await alice.shareGroup(dir)
    assert.equal((await session(bob)).accounts[alice.acc], undefined)
    const principal = await bob.m('Principal/get', { accountId: bob.acc, ids: null })
    const listed = principal.list.flatMap((p: Json) => Object.keys(p.accounts ?? {}))
    assert.ok(listed.includes(alice.acc))
    assert.equal((await bob.node(dir, ['name'], alice.acc)).name, 'D')
    const before = (await session(bob)).state
    await bob.set({ update: { [dir]: { isSubscribed: true } } }, alice.acc)
    const after = await session(bob)
    const account = after.accounts[alice.acc]
    assert.equal(account.accountCapabilities[FILENODE].mayCreateTopLevelFileNode, false)
    assert.notEqual(after.state, before)
  })

  it('S08 answers accountNotFound for an account the user knows nothing in', async () => {
    const { alice, bob } = await world()
    assert.equal(await bob.fails('FileNode/get', { accountId: alice.acc, ids: [] }), 'accountNotFound')
  })

  it('S09 answers accountNotSupportedByMethod for a mail method in an account with only a file share', async () => {
    const { alice, bob } = await world()
    const dir = await bob.dir('D')
    await bob.share(dir, alice)
    const using = [...USING, FILENODE]
    const type = await alice.fails('Mailbox/get', { accountId: bob.acc, ids: null }, using)
    assert.equal(type, 'accountNotSupportedByMethod')
  })

  it('S10 advertises the larger of the mail limit and max_file_size as maxSizeUpload', async () => {
    const big = await world({ limits: { maxSizeBlob: 1000 }, files: { maxFileSize: 5000 } })
    assert.equal((await session(big.alice)).capabilities['urn:ietf:params:jmap:core'].maxSizeUpload, 5000)
    const small = await world({ limits: { maxSizeBlob: 9000 }, files: { maxFileSize: 5000 } })
    assert.equal((await session(small.alice)).capabilities['urn:ietf:params:jmap:core'].maxSizeUpload, 9000)
    assert.equal((await session(small.alice)).capabilities['urn:ietf:params:jmap:core'].maxSizeBlob, undefined)
  })

  it('lists FileNode among the blob lookup types of a file account', async () => {
    const { alice } = await world()
    const caps = (await session(alice)).accounts[alice.acc].accountCapabilities
    assert.deepEqual(caps['urn:ietf:params:jmap:blob'].supportedTypeNames, ['Email', 'Thread', 'Mailbox', 'FileNode'])
  })
})
