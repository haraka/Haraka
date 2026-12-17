import assert from 'node:assert/strict'
import { after, before, describe, it, test } from 'node:test'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import type { GetResponse, Identity } from '../../src/webmail/jmap/types.ts'
import { maskedIdOf, maskedKeyword } from '../../src/masked-keyword.ts'
import { type MaskedEmail, MaskedModel, maskedLabel } from '../../src/webmail/state/masked.ts'
import { type GroupwareServer, startGroupware } from './support/groupware-server.ts'

const m = (o: Partial<MaskedEmail>): MaskedEmail =>
  ({ email: 'quiet.otter42@x.example', description: '', forDomain: '', ...o }) as MaskedEmail

test('a masked address is called by its label, else its site, else itself', () => {
  assert.equal(maskedLabel(m({ description: 'Shop', forDomain: 'https://shop.example' })), 'Shop')
  assert.equal(maskedLabel(m({ forDomain: 'https://www.shop.example' })), 'www.shop.example')
  assert.equal(maskedLabel(m({ forDomain: 'shop' })), 'shop')
  assert.equal(maskedLabel(m({})), 'quiet.otter42@x.example')
})

test('the keyword names the masked address', () => {
  assert.equal(maskedIdOf({ $seen: true, [maskedKeyword('mabc')]: true }), 'mabc')
  assert.equal(maskedIdOf({ $seen: true }), null)
  assert.equal(maskedIdOf(undefined), null)
})

test('a server without the capability has none', async () => {
  const model = new MaskedModel({ hasCapability: () => false } as unknown as JmapClient, async () => {})
  assert.equal(model.supported, false)
  await model.load()
  assert.deepEqual(model.list, [])
})

describe('MaskedModel against the server', () => {
  let gw: GroupwareServer
  let client: JmapClient
  before(async () => {
    gw = await startGroupware()
    client = await gw.client()
  })
  after(() => gw.close())

  it('makes an enabled address, which is an identity at once; finds it by keyword; disables it', async () => {
    let identities: Identity[] = []
    const model = new MaskedModel(client, async () => {
      identities = [...(await client.call<GetResponse<Identity>>('Identity/get', {})).list]
    })
    assert.equal(model.supported, true)
    await model.load()
    assert.equal(model.list.length, 0)
    const made = await model.create({ description: 'Shop', forDomain: 'https://shop.example' })
    assert.match(made.email, /@cal\.test$/)
    assert.deepEqual([made.state, made.description], ['enabled', 'Shop'])
    assert.ok(identities.some((i) => i.email === made.email && i.name === ''))
    assert.equal(model.isMasked(made.email.toUpperCase()), true)
    assert.equal(model.isMasked('alice@cal.test'), false)
    assert.equal(model.of({ [maskedKeyword(made.id)]: true })?.email, made.email)
    assert.equal(model.of({ [maskedKeyword('gone')]: true }), null)
    await model.setState(made.id, 'disabled')
    assert.equal(model.list.find((x) => x.id === made.id)?.state, 'disabled')
    assert.ok(!identities.some((i) => i.email === made.email))
    await assert.rejects(model.create({ forDomain: 'x'.repeat(300) }), { name: 'JmapError' })
    await assert.rejects(model.setState('nope', 'enabled'), { name: 'JmapError' })
  })

  it('follows another device by the pushed state', async () => {
    const mine = new MaskedModel(client, async () => {})
    await mine.load()
    const other = new MaskedModel(await gw.client(), async () => {})
    await other.create({ description: 'Elsewhere' })
    await mine.applyChange({ '@type': 'StateChange', changed: { [client.ownAccountId]: { Email: 'x' } } })
    assert.ok(!mine.list.some((x) => x.description === 'Elsewhere'))
    await mine.applyChange({ '@type': 'StateChange', changed: { [client.ownAccountId]: { MaskedEmail: 'new' } } })
    assert.ok(mine.list.some((x) => x.description === 'Elsewhere'))
  })
})
