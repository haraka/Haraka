import {
  appReady,
  bell,
  createCalendar,
  createFolder,
  FULL,
  type Kind,
  newPerson,
  principalOf,
  bug,
  test,
} from './shr-support.ts'
import { evidence } from './shr-support.ts'
import { expect, Jmap, newUser, unique } from './support.ts'

const noun = { Mailbox: 'folder', Calendar: 'calendar', AddressBook: 'address book' } as const
const KINDS = ['Mailbox', 'Calendar', 'AddressBook'] as const

/** An object of the owner's own account, made over JMAP, and the account that holds it. */
async function make(j: Jmap, kind: Kind, label: string): Promise<{ id: string; name: string; account: string }> {
  const name = unique(`${label} `)
  if (kind === 'Mailbox') return { id: await createFolder(j, name), name, account: j.mail }
  if (kind === 'Calendar') return { id: await createCalendar(j, name), name, account: j.calendars }
  return { id: await j.createBook(name), name, account: j.contacts }
}

const read = (kind: Kind) => FULL[kind].read ?? null
const write = (kind: Kind) => FULL[kind].write ?? null

test('WM-SHR-016: the bell is hidden without notices, counts them and opens Shared with you', async ({ open }) => {
  const owner = await newPerson('bellowner', 'Bell Owner')
  const sharee = await newUser('shr016')
  const [j, js] = [await Jmap.as(owner), await Jmap.as(sharee)]
  const page = await open(sharee)
  await expect(page.locator('.share-bell')).toHaveCount(0)
  const sid = await principalOf(js, sharee.username)
  const one = await make(j, 'Mailbox', 'Bell')
  await j.share('Mailbox/set', one.id, sid, read('Mailbox'))
  const two = await make(j, 'Calendar', 'Bell')
  await j.share('Calendar/set', two.id, sid, read('Calendar'))
  await page.reload()
  await appReady(page)
  await expect(page.locator('.share-bell .count')).toHaveText('2')
  await bell(page).click()
  const notes = page.getByRole('dialog', { name: 'Shared with you' })
  await expect(notes.getByRole('listitem')).toHaveCount(2)
  await expect(notes).toContainText(`Bell Owner <${owner.username}>`.replace(/ <.*>/, ''))
  await notes.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('WM-SHR-016: the bell button is named once, "Sharing notifications: N"', async ({ open }) => {
  bug('w5-contacts-SHR-02: the bell reads its count twice ("Sharing notifications: 1 1")')
  const owner = await newUser('shr016n')
  const sharee = await newUser('shr016m')
  const [j, js] = [await Jmap.as(owner), await Jmap.as(sharee)]
  const one = await make(j, 'Mailbox', 'Named')
  await j.share('Mailbox/set', one.id, await principalOf(js, sharee.username), read('Mailbox'))
  const page = await open(sharee)
  await expect(bell(page)).toBeVisible()
  await evidence(page, 'w5-contacts-SHR-02')
  await expect(bell(page)).toHaveAccessibleName('Sharing notifications: 1')
})

test('WM-SHR-017: every notice sentence: shared, changed and stopped, for a folder, a calendar and an address book', async ({
  open,
}) => {
  const owner = await newPerson('noticer', 'Nora Noticer')
  const sharee = await newUser('shr017')
  const [j, js] = [await Jmap.as(owner), await Jmap.as(sharee)]
  const sid = await principalOf(js, sharee.username)
  const names = new Map<string, string>()
  for (const kind of KINDS) {
    const changed = await make(j, kind, `Changed${kind}`)
    await j.share(`${kind}/set`, changed.id, sid, read(kind))
    await j.share(`${kind}/set`, changed.id, sid, write(kind))
    const stopped = await make(j, kind, `Stopped${kind}`)
    await j.share(`${kind}/set`, stopped.id, sid, read(kind))
    await j.share(`${kind}/set`, stopped.id, sid, null)
    names.set(`changed${kind}`, changed.name)
    names.set(`stopped${kind}`, stopped.name)
  }
  const page = await open(sharee)
  await bell(page).click()
  const notes = page.getByRole('dialog', { name: 'Shared with you' })
  for (const kind of KINDS) {
    const n = noun[kind]
    const changed = names.get(`changed${kind}`) as string
    const stopped = names.get(`stopped${kind}`) as string
    const item = (name: string) => notes.getByRole('listitem').filter({ hasText: name })
    await test.step(`WM-SHR-017 ${kind}`, async () => {
      await expect(item(changed)).toHaveCount(2)
      await expect(item(changed).filter({ hasText: 'shared the' })).toContainText(
        `Nora Noticer shared the ${n} ${changed} with you (Can view)`,
      )
      await expect(item(changed).filter({ hasText: 'changed your' })).toContainText(
        `Nora Noticer changed your access to the ${n} ${changed} (Can edit)`,
      )
      await expect(item(stopped)).toHaveCount(2)
      const gone = item(stopped).filter({ hasText: 'stopped sharing' })
      await expect(gone).toContainText(`Nora Noticer stopped sharing the ${n} ${stopped} with you`)
      await expect(gone.getByRole('button', { name: 'Show it' })).toHaveCount(0)
      await expect(gone.getByRole('button', { name: 'Dismiss' })).toBeVisible()
      await expect(
        item(stopped).filter({ hasText: 'shared the' }).getByRole('button', { name: 'Show it' }),
      ).toBeVisible()
    })
  }
})

test('WM-SHR-018: Show it subscribes, dismisses and opens the folder, calendar and address book of the owner; Dismiss and Close', async ({
  open,
}) => {
  const owner = await newUser('shr018')
  const sharee = await newUser('shr018s')
  const [j, js] = [await Jmap.as(owner), await Jmap.as(sharee)]
  const sid = await principalOf(js, sharee.username)
  const made = new Map<Kind, { id: string; name: string; account: string }>()
  for (const kind of KINDS) {
    const obj = await make(j, kind, `Show${kind}`)
    made.set(kind, obj)
    await j.share(`${kind}/set`, obj.id, sid, read(kind))
  }
  const page = await open(sharee)
  const routes: Record<Kind, (o: { id: string; account: string }) => RegExp> = {
    Mailbox: (o) => new RegExp(`#/account/${o.account}/mailbox/${o.id}$`),
    Calendar: (o) => new RegExp(`#/account/${o.account}/calendar/week`),
    AddressBook: (o) => new RegExp(`#/account/${o.account}/contacts`),
  }
  for (const kind of KINDS) {
    const obj = made.get(kind) as { id: string; name: string; account: string }
    await bell(page).click()
    const notes = page.getByRole('dialog', { name: 'Shared with you' })
    await notes.getByRole('listitem').filter({ hasText: obj.name }).getByRole('button', { name: 'Show it' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page).toHaveURL(routes[kind](obj))
    // it is now in the lists of the sharee, and its notice is gone
    const shared = await js.call(`${kind}/get`, { accountId: obj.account, ids: [obj.id], properties: ['isSubscribed'] })
    expect(shared.list[0].isSubscribed, kind).toBe(true)
  }
  await expect(page.locator('.share-bell')).toHaveCount(0)
})

test('WM-SHR-018: Dismiss removes one notice, the last one leaves No notifications., Close hides the bell', async ({
  open,
}) => {
  const owner = await newUser('shr018d')
  const sharee = await newUser('shr018e')
  const [j, js] = [await Jmap.as(owner), await Jmap.as(sharee)]
  const sid = await principalOf(js, sharee.username)
  const names: string[] = []
  for (const kind of KINDS) {
    const obj = await make(j, kind, `Dismiss${kind}`)
    names.push(obj.name)
    await j.share(`${kind}/set`, obj.id, sid, read(kind))
  }
  const page = await open(sharee)
  await bell(page).click()
  const notes = page.getByRole('dialog', { name: 'Shared with you' })
  await expect(notes.getByRole('listitem')).toHaveCount(3)
  await notes
    .getByRole('listitem')
    .filter({ hasText: names[0] as string })
    .getByRole('button', { name: 'Dismiss' })
    .click()
  await expect(notes.getByRole('listitem')).toHaveCount(2)
  await expect(notes.getByText('No notifications.')).toHaveCount(0)
  for (const name of names.slice(1))
    await notes.getByRole('listitem').filter({ hasText: name }).getByRole('button', { name: 'Dismiss' }).click()
  await expect(notes.getByRole('listitem')).toHaveCount(0)
  await expect(notes.getByText('No notifications.')).toBeVisible()
  await notes.getByRole('button', { name: 'Close' }).click()
  await expect(page.locator('.share-bell')).toHaveCount(0)
  // dismissed for good: the server holds none
  const left = await js.call('ShareNotification/query', { accountId: js.mail })
  expect(left.ids).toEqual([])
})

test('WM-SHR-019: the bell appears and counts up without a reload while the page is open', async ({ open }) => {
  const owner = await newUser('shr019')
  const sharee = await newUser('shr019s')
  const [j, js] = [await Jmap.as(owner), await Jmap.as(sharee)]
  const sid = await principalOf(js, sharee.username)
  const page = await open(sharee)
  await expect(page.locator('.share-bell')).toHaveCount(0)
  const first = await make(j, 'Mailbox', 'Live')
  await j.share('Mailbox/set', first.id, sid, read('Mailbox'))
  await expect(page.locator('.share-bell .count')).toHaveText('1')
  const second = await make(j, 'Calendar', 'Live')
  await j.share('Calendar/set', second.id, sid, read('Calendar'))
  await expect(page.locator('.share-bell .count')).toHaveText('2')
  // and the shared folder is listed too, once the sharee has shown it
  await js.subscribe('Mailbox/set', j.mail, first.id)
  await expect(page.locator(`[data-shared="${first.name}"]`)).toBeVisible()
})
