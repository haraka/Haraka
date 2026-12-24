import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Asker } from '../../src/webmail/state/ask.ts'

const confirmOptions = { title: 'Delete the folder?', confirm: 'Delete', danger: true }
const textOptions = { title: 'New folder name', label: 'Folder name', confirm: 'Create' }

describe('Asker', () => {
  it('shows a question and answers a confirm with the person’s word', async () => {
    const asker = new Asker()
    assert.equal(asker.store.get().current, null)
    const yes = asker.confirm(confirmOptions)
    const open = asker.store.get().current
    assert.equal(open?.kind, 'confirm')
    assert.equal(open?.title, 'Delete the folder?')
    asker.answer(open?.id as number, true)
    assert.equal(await yes, true)
    assert.equal(asker.store.get().current, null)
    const no = asker.confirm(confirmOptions)
    asker.answer(asker.store.get().current?.id as number, false)
    assert.equal(await no, false)
  })

  it('answers a text question with the trimmed text, and null for nothing or a cancel', async () => {
    const asker = new Asker()
    const first = asker.text(textOptions)
    asker.answer(asker.store.get().current?.id as number, '  Projects ')
    assert.equal(await first, 'Projects')
    const empty = asker.text(textOptions)
    asker.answer(asker.store.get().current?.id as number, '   ')
    assert.equal(await empty, null)
    const cancelled = asker.text(textOptions)
    asker.answer(asker.store.get().current?.id as number, null)
    assert.equal(await cancelled, null)
  })

  it('keeps a second question waiting until the first is answered', async () => {
    const asker = new Asker()
    const a = asker.confirm({ ...confirmOptions, title: 'A' })
    const b = asker.text({ ...textOptions, title: 'B' })
    assert.equal(asker.store.get().current?.title, 'A')
    asker.answer(asker.store.get().current?.id as number, true)
    assert.equal(await a, true)
    assert.equal(asker.store.get().current?.title, 'B')
    asker.answer(asker.store.get().current?.id as number, 'x')
    assert.equal(await b, 'x')
  })

  it('ignores an answer to a question that is no longer open', async () => {
    const asker = new Asker()
    const a = asker.confirm(confirmOptions)
    const id = asker.store.get().current?.id as number
    asker.answer(id, true)
    asker.answer(id, false)
    asker.answer(999, true)
    assert.equal(await a, true)
  })

  it('dismisses every question on close: a confirm says no, a text question says nothing', async () => {
    const asker = new Asker()
    const a = asker.confirm(confirmOptions)
    const b = asker.text(textOptions)
    asker.close()
    assert.equal(await a, false)
    assert.equal(await b, null)
    assert.equal(asker.store.get().current, null)
  })
})
