import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { LabelError, LabelsModel } from '../../src/webmail/state/labels.ts'
import { RemoteImagesModel } from '../../src/webmail/state/images.ts'
import { MailModel } from '../../src/webmail/state/mail.ts'
import { type Fixture, fixture } from './support/fixture.ts'

describe('LabelsModel', () => {
  let f: Fixture
  let mail: MailModel
  let images: RemoteImagesModel
  let labels: LabelsModel
  beforeEach(async () => {
    f = await fixture(12, { imageProxy: { sign: (u) => u } })
    mail = new MailModel(f.client, { now: () => new Date('2026-11-29T12:00:00Z') })
    await mail.start()
    images = new RemoteImagesModel(f.client, () => null)
    await images.load()
    labels = new LabelsModel(images, mail)
  })
  afterEach(() => f.close())

  const reload = async () => {
    const other = new RemoteImagesModel(f.client, () => null)
    await other.load()
    return other.settings.labels
  }

  it('makes a label with a slug from its name, and keeps it on the server for another device', async () => {
    assert.equal(labels.supported, true)
    const slug = await labels.create('  Factures été ', 'teal', 'receipt')
    assert.equal(slug, 'factures-ete')
    assert.deepEqual(labels.labels, { 'factures-ete': { name: 'Factures été', color: 'teal', icon: 'receipt' } })
    assert.deepEqual(await reload(), labels.labels)
    assert.equal(await labels.create('Factures ete 2', 'red', 'tag'), 'factures-ete-2')
    assert.deepEqual(
      labels.list().map((l) => l.slug),
      ['factures-ete', 'factures-ete-2'],
    )
  })

  it('refuses a name in use, ignoring case and accents, and the 101st label', async () => {
    await labels.create('Été', 'red', 'tag')
    await assert.rejects(
      labels.create('ETE', 'blue', 'tag'),
      (e) => e instanceof LabelError && e.reason === 'duplicate',
    )
    for (let i = 0; i < 99; i++) await labels.create(`Label ${i}`, 'blue', 'tag')
    await assert.rejects(
      labels.create('One more', 'blue', 'tag'),
      (e) => e instanceof LabelError && e.reason === 'limit',
    )
    assert.equal(Object.keys(await reload()).length, 100)
  })

  it('renames and recolours a label without changing its slug, and refuses a name another label has', async () => {
    const a = await labels.create('Work', 'red', 'tag')
    await labels.create('Home', 'green', 'home')
    await labels.update(a, { name: 'Job', color: 'blue' })
    assert.deepEqual((await reload())[a], { name: 'Job', color: 'blue', icon: 'tag' })
    await labels.update(a, { name: 'Job' })
    await assert.rejects(labels.update(a, { name: 'home' }), (e) => e instanceof LabelError)
    assert.equal(labels.labels[a]?.name, 'Job')
  })

  it('applies a label to conversations as the keyword, and removes it', async () => {
    const slug = await labels.create('Work', 'red', 'tag')
    await mail.setView({ mailboxId: mail.mailbox('inbox')?.id as string, search: '' })
    const id = mail.state.list.ids[0] as string
    await labels.apply([id], slug, true)
    assert.equal(mail.emails.get(id)?.keywords[`$label.${slug}`], true)
    assert.match(mail.state.toast?.message ?? '', /Work/)
    await labels.apply([id], slug, false)
    assert.equal(mail.emails.get(id)?.keywords[`$label.${slug}`], undefined)
  })

  it('finds a label’s messages by slug or by name in a search', async () => {
    const slug = await labels.create('Work', 'red', 'tag')
    await mail.setView({ mailboxId: mail.mailbox('inbox')?.id as string, search: '' })
    const id = mail.state.list.ids[0] as string
    await labels.apply([id], slug, true)
    for (const q of [`label:${slug}`, 'label:work', 'label:"WORK"']) {
      await mail.setView({ mailboxId: null, search: q })
      assert.deepEqual(mail.state.list.ids, [id], q)
    }
    await mail.setView({ mailboxId: null, search: 'label:nope' })
    assert.deepEqual(mail.state.list.errors, ['no label "nope"'])
  })

  it('does nothing for a label it does not know, and finds no filter rules on a server without Sieve', async () => {
    await labels.update('nope', { name: 'X' })
    await labels.apply(['whatever'], 'nope', true)
    assert.deepEqual(labels.labels, {})
    assert.deepEqual(await labels.usedBy('nope'), [])
  })

  it('counts a label’s messages and deletes it with its keyword on every message', async () => {
    const slug = await labels.create('Work', 'red', 'tag')
    await mail.setView({ mailboxId: mail.mailbox('inbox')?.id as string, search: '' })
    const ids = mail.state.list.ids.slice(0, 3) as string[]
    await labels.apply(ids, slug, true)
    assert.equal(
      await labels.count(slug),
      mail.threadEmails(ids).length,
      'the label goes on every message of a conversation',
    )
    await labels.remove(slug)
    assert.deepEqual(await reload(), {})
    assert.equal(await labels.count(slug), 0)
    for (const id of ids) assert.equal(mail.emails.get(id)?.keywords[`$label.${slug}`], undefined)
  })
})
