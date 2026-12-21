import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { LOCK_BODY, XML } from './support.ts'
import { type HandlerWorld, handlerWorld } from './world.ts'

/** Lock lifetimes need a clock the test moves; the server's wiring has none to give. */
let w: HandlerWorld
before(async () => {
  w = await handlerWorld()
})
after(() => w.close())

const R = '/dav/files/acct-alice'
const token = (res: Response) => (res.headers.get('lock-token') as string).slice(1, -1)
const put = (path: string, body: string) => w.send('PUT', path, { body })

describe('K: lock lifetime on a moving clock', () => {
  it('K10 an expired lock no longer holds', async () => {
    await put(`${R}/k10`, 'x')
    const t = token(await w.send('LOCK', `${R}/k10`, { headers: XML, body: LOCK_BODY() }))
    assert.equal((await put(`${R}/k10`, 'y')).status, 423)
    w.clock += 2 * 3600_000
    assert.equal((await put(`${R}/k10`, 'y')).status, 204)
    assert.equal((await w.send('UNLOCK', `${R}/k10`, { headers: { 'lock-token': `<${t}>` } })).status, 409)
    const found = await w.send('PROPFIND', `${R}/k10`, {
      headers: { ...XML, depth: '0' },
      body: '<d:propfind xmlns:d="DAV:"><d:prop><d:lockdiscovery/></d:prop></d:propfind>',
    })
    assert.ok(!(await found.text()).includes('activelock'))
  })
  it('K07 a refresh moves the expiry from now', async () => {
    await put(`${R}/k07`, 'x')
    const t = token(await w.send('LOCK', `${R}/k07`, { headers: { ...XML, timeout: 'Second-600' }, body: LOCK_BODY() }))
    w.clock += 500_000
    const refreshed = await w.send('LOCK', `${R}/k07`, { headers: { if: `(<${t}>)`, timeout: 'Second-600' } })
    assert.equal(refreshed.status, 200)
    assert.match(await refreshed.text(), /Second-600/)
    w.clock += 500_000
    assert.equal((await put(`${R}/k07`, 'y')).status, 423, 'the refreshed lock still holds')
    w.clock += 200_000
    assert.equal((await put(`${R}/k07`, 'y')).status, 204)
  })
})
