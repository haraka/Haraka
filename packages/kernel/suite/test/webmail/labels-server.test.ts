import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { harness, type Harness, message } from '../jmap/support.ts'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import { emptyRule, generate } from '../../src/webmail/sieve-rules.ts'
import { FILTERS_SCRIPT, saveScript } from '../../src/webmail/state/filters.ts'
import { RemoteImagesModel } from '../../src/webmail/state/images.ts'
import { LabelsModel } from '../../src/webmail/state/labels.ts'
import { MailModel } from '../../src/webmail/state/mail.ts'

// the real JMAP server: the keyword cap, Email/set patches across folders and the Sieve scripts behind the delete dialog
describe('LabelsModel against the JMAP server', () => {
  let h: Harness
  let client: JmapClient
  let mail: MailModel
  let images: RemoteImagesModel
  let labels: LabelsModel
  before(async () => {
    h = await harness()
    for (const subject of ['one', 'two', 'three']) await h.deliver(message({ subject }))
    client = new JmapClient({
      sessionUrl: `${h.url}/jmap/session`,
      headers: () => ({ authorization: 'Bearer alice-token' }),
    })
    await client.connect()
    mail = new MailModel(client)
    await mail.start()
    images = new RemoteImagesModel(client, () => null)
    await images.load()
    labels = new LabelsModel(images, mail)
  })
  after(() => h.close())

  it('keeps definitions in the settings the server validates, and labels messages in every folder', async () => {
    const slug = await labels.create('À faire', 'amber', 'flag')
    assert.equal(slug, 'a-faire')
    const other = new RemoteImagesModel(client, () => null)
    await other.load()
    assert.deepEqual(other.settings.labels, { 'a-faire': { name: 'À faire', color: 'amber', icon: 'flag' } })
    const inbox = mail.mailbox('inbox')?.id as string
    await mail.setView({ mailboxId: inbox, search: '' })
    const ids = mail.state.list.ids as string[]
    await labels.apply(ids, slug, true)
    await mail.setView({ mailboxId: null, search: 'label:a-faire' })
    assert.equal(mail.state.list.total, 3)
    assert.equal(await labels.count(slug), 3)
  })

  it('names the filter rules and the hand-written scripts that use a label, then deletes it and every keyword', async () => {
    const slug = 'a-faire'
    assert.deepEqual(await labels.usedBy(slug), [])
    const rule = { ...emptyRule('Toujours à faire'), actions: [{ kind: 'label', slug }] as const }
    await saveScript(client, {
      name: FILTERS_SCRIPT,
      source: generate([{ ...rule, actions: [...rule.actions] }]),
      activate: true,
    })
    await saveScript(client, {
      name: 'mine',
      source: 'require "imap4flags";\naddflag "$label.a-faire";\n',
      activate: false,
    })
    assert.deepEqual((await labels.usedBy(slug)).toSorted(), ['Toujours à faire', 'mine'])
    await labels.remove(slug)
    assert.equal(await labels.count(slug), 0)
    assert.deepEqual(images.settings.labels, {})
    await mail.setView({ mailboxId: null, search: 'label:a-faire' })
    assert.deepEqual(mail.state.list.errors, ['no label "a-faire"'])
    const [q] = (await client.call<{ ids: string[] }>('Email/query', { filter: { hasKeyword: '$label.a-faire' } })).ids
    assert.equal(q, undefined)
  })
})
