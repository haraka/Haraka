import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Route } from '../../src/webmail/routes.ts'
import {
  countLabel,
  inboxOnScreen,
  type Tab,
  TabBadge,
  tabCount,
  tabTitle,
  viewingInbox,
} from '../../ui/webmail/tab-badge.ts'

test('tabCount: the Inbox count only while some is unread and the Inbox is not on screen', () => {
  assert.equal(tabCount(0, false), null)
  assert.equal(tabCount(3, true), null)
  assert.equal(tabCount(3, false), 3)
})

test('the open Inbox is on screen only while the tab is visible: a hidden tab shows the count', () => {
  assert.equal(inboxOnScreen(true, 'visible'), true)
  assert.equal(inboxOnScreen(true, 'hidden'), false)
  // another folder is open: the Inbox is not on screen whatever the tab does
  assert.equal(inboxOnScreen(false, 'visible'), false)
  assert.equal(inboxOnScreen(false, 'hidden'), false)
})

test('the title: the site title, or the Inbox count before it, 99+ above 99', () => {
  assert.equal(tabTitle('Haraka Webmail', null), 'Haraka Webmail')
  assert.equal(tabTitle('Haraka Webmail', 1), 'Inbox (1) – Haraka Webmail')
  assert.equal(tabTitle('Haraka Webmail', 99), 'Inbox (99) – Haraka Webmail')
  assert.equal(tabTitle('Haraka Webmail', 100), 'Inbox (99+) – Haraka Webmail')
  assert.equal(countLabel(1234), '99+')
})

test('viewingInbox: the Inbox list of the user’s own account, a thread of it included; no search, other folder, account or screen', () => {
  const inbox = { mailboxId: 'i', search: '' }
  const mail = (mailboxId: string | null, search = '', thread: string | null = null): Route => ({
    kind: 'mail',
    mailboxId,
    search,
    thread,
  })
  assert.equal(viewingInbox(mail('i'), inbox, 'i'), true)
  assert.equal(viewingInbox(mail('i', '', 'e1'), inbox, 'i'), true)
  // the address `#/` shows the Inbox too
  assert.equal(viewingInbox(mail(null), inbox, 'i'), true)
  assert.equal(viewingInbox(mail('a'), { mailboxId: 'a', search: '' }, 'i'), false)
  assert.equal(viewingInbox(mail('i', 'invoice'), { mailboxId: 'i', search: 'invoice' }, 'i'), false)
  assert.equal(viewingInbox({ ...mail('i'), account: 'shared' }, inbox, 'i'), false)
  assert.equal(viewingInbox({ kind: 'calendar', view: 'week', date: '' }, inbox, 'i'), false)
  assert.equal(viewingInbox({ kind: 'settings', tab: '' }, inbox, 'i'), false)
  assert.equal(viewingInbox({ kind: 'scheduled' }, inbox, 'i'), false)
  // a server without an Inbox role
  assert.equal(viewingInbox(mail(null), inbox, null), false)
})

test('TabBadge writes the title and the icon only when what they show changes', () => {
  const shown: string[] = []
  const tab: Tab = {
    title: (text) => shown.push(`title: ${text}`),
    icon: (label) => shown.push(`icon: ${label}`),
  }
  const badge = new TabBadge(tab)
  badge.site('Haraka Webmail')
  assert.deepEqual(shown, ['title: Haraka Webmail'])
  badge.count(3)
  assert.deepEqual(shown.slice(1), ['title: Inbox (3) – Haraka Webmail', 'icon: 3'])
  // a push that leaves the count alone
  badge.count(3)
  assert.equal(shown.length, 3)
  // the app starts again (back from the back-forward cache): the title is composed anew with the count
  badge.site('Haraka Webmail')
  assert.equal(shown.length, 3)
  badge.count(150)
  assert.deepEqual(shown.slice(3), ['title: Inbox (99+) – Haraka Webmail', 'icon: 99+'])
  badge.site('Mail')
  assert.deepEqual(shown.slice(5), ['title: Inbox (99+) – Mail'])
  // the Inbox opens
  badge.count(null)
  assert.deepEqual(shown.slice(6), ['title: Mail', 'icon: null'])
  badge.count(null)
  assert.equal(shown.length, 8)
})
