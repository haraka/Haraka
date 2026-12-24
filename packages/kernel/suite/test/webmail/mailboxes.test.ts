import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import type { Mailbox } from '../../src/webmail/jmap/types.ts'
import { byRole, findMailbox, isDescendant, mailboxTree } from '../../src/webmail/state/mailboxes.ts'
import { Store } from '../../src/webmail/state/store.ts'

const mb = (id: string, name: string, role: string | null, parentId: string | null = null, sortOrder = 0): Mailbox => ({
  id,
  name,
  role,
  parentId,
  sortOrder,
  totalEmails: 0,
  unreadEmails: 0,
  totalThreads: 0,
  unreadThreads: 0,
})

const boxes = [
  mb('t', 'Trash', 'trash'),
  mb('w', 'Work', null, null, 5),
  mb('c', 'Clients', null, 'w'),
  mb('a', 'Acme', null, 'c'),
  mb('i', 'Inbox', 'inbox'),
  mb('o', 'Orphan', null, 'gone'),
  mb('b', 'Books', null, null, 5),
]

test('mailboxTree orders roles first, then sortOrder and name, depth first', () => {
  assert.deepEqual(
    mailboxTree(boxes).map((n) => `${n.depth}:${n.path}`),
    ['0:Inbox', '0:Trash', '0:Orphan', '0:Books', '0:Work', '1:Work/Clients', '2:Work/Clients/Acme'],
  )
})

test('findMailbox by role, path or name; byRole; isDescendant', () => {
  const tree = mailboxTree(boxes)
  assert.equal(findMailbox(tree, 'INBOX'), 'i')
  assert.equal(findMailbox(tree, 'work/clients'), 'c')
  assert.equal(findMailbox(tree, 'acme'), 'a')
  assert.equal(findMailbox(tree, 'nope'), undefined)
  assert.equal(byRole(boxes, 'trash')?.id, 't')
  assert.equal(isDescendant(boxes, 'a', 'w'), true)
  assert.equal(isDescendant(boxes, 'w', 'a'), false)
})

test('Store notifies subscribers until they unsubscribe', () => {
  const s = new Store({ n: 1, m: 'x' })
  let calls = 0
  const off = s.subscribe(() => calls++)
  s.set({ n: 2 })
  s.set((st) => ({ n: st.n + 1 }))
  assert.deepEqual(s.get(), { n: 3, m: 'x' })
  off()
  s.set({ n: 4 })
  assert.equal(calls, 2)
})

test('siblings sort by the name rules of the app language', async (t) => {
  t.after(() => setLocale('en'))
  const siblings = [mb('1', 'coté', null), mb('2', 'côte', null)]
  setLocale('en')
  assert.deepEqual(
    mailboxTree(siblings).map((n) => n.path),
    ['coté', 'côte'],
  )
  await loadCatalogs('fr-CA', [])
  setLocale('fr-CA')
  assert.deepEqual(
    mailboxTree(siblings).map((n) => n.path),
    ['côte', 'coté'],
  )
})
