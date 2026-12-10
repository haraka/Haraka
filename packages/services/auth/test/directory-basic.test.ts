import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { directoryBasic } from '@haraka/auth'
import { type Fixture, fixture, testLog } from './support.ts'

// JMAP and DAV without the web verifier checked Basic against the directory directly, skipping the
// Authenticator's rules. `directoryBasic` is their one path.
let f: Fixture
before(async () => {
  f = await fixture()
})
after(() => f.close())

const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`
const peer = { ip: '192.0.2.1', secure: true }

test('the Authenticator rules hold on the directory-only Basic path', async () => {
  const check = directoryBasic(f.dir, testLog().log)
  assert.equal((await check(basic('alice', 'pencil'), peer))?.name, 'alice')
  assert.equal(await check(basic('alice', 'pencil'), { ip: '192.0.2.1', secure: false }), null, 'plain HTTP')
  assert.equal((await check(basic('alice', 'pencil'), { ip: '127.0.0.1', secure: false }))?.name, 'alice', 'loopback')
  assert.equal(await check(basic('alice', 'pencil'), undefined), null, 'no peer')
  assert.equal(await check(basic('bob', 'builder1'), peer), null, 'disabled')
  assert.equal(await check(basic('alice', 'wrong'), peer), null)
  assert.equal(await check(basic('alice\r\nx', 'pencil'), peer), null, 'control characters')
  assert.equal(await check('Bearer x', peer), null)
  assert.equal(await check(null, peer), null)
  assert.equal(await check('Basic bm9jb2xvbg==', peer), null)
  const shared = await f.dir.admin.upsertPrincipal({
    kind: 'shared',
    name: 'support',
    tenant: null,
    account: null,
    emails: [],
    disabled: false,
  })
  await f.dir.admin.setPassword(shared.id, 'shared-password')
  assert.equal(await check(basic('support', 'shared-password'), peer), null, 'shared accounts never log in')
  await f.dir.admin.setTotp(f.alice.id, 'JBSWY3DPEHPK3PXP')
  assert.equal(await check(basic('alice', 'pencil'), peer), null, 'TOTP enrolled: app passwords only')
})
