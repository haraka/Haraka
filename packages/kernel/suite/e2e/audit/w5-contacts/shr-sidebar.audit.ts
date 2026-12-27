import type { Page } from '@playwright/test'
import { appReady, createCalendar, createFolder, FULL, type Kind, principalOf, putMail, test } from './shr-support.ts'
import { expect, Jmap, newUser, unique } from './support.ts'

const KINDS = ['Mailbox', 'Calendar', 'AddressBook'] as const
const accountOf = (j: Jmap, kind: Kind) =>
  kind === 'Mailbox' ? j.mail : kind === 'Calendar' ? j.calendars : j.contacts
const tabOf = { Mailbox: 'Mail', Calendar: 'Calendar', AddressBook: 'Contacts' } as const

async function make(j: Jmap, kind: Kind, label: string): Promise<{ id: string; name: string }> {
  const name = unique(`${label} `)
  if (kind === 'Mailbox') return { id: await createFolder(j, name), name }
  if (kind === 'Calendar') return { id: await createCalendar(j, name), name }
  return { id: await j.createBook(name), name }
}

/** A folder in the owner's files, and the files account id. */
async function makeFolder(j: Jmap, name: string): Promise<{ id: string; account: string }> {
  const account = j.accounts['urn:ietf:params:jmap:filenode'] as string
  const id = (
    await j.set('FileNode/set', { accountId: account, create: { d: { '@type': 'Directory', parentId: null, name } } })
  ).d as string
  return { id, account }
}

const region = (page: Page, owner: string) => page.getByRole('region', { name: owner })

/** The owner's objects of every kind, shared at `can view` with the sharee, and shown to them. */
async function sharedWorld(label: string) {
  const owner = await newUser(`${label}o`)
  const sharee = await newUser(`${label}s`)
  const [jo, js] = [await Jmap.as(owner), await Jmap.as(sharee)]
  const sid = await principalOf(js, sharee.username)
  const objects = {} as Record<Kind, { id: string; name: string }>
  for (const kind of KINDS) {
    objects[kind] = await make(jo, kind, `${label}${kind}`)
    await jo.share(`${kind}/set`, objects[kind].id, sid, FULL[kind].read ?? null)
    await js.subscribe(`${kind}/set`, accountOf(jo, kind), objects[kind].id)
  }
  return { owner, sharee, jo, js, sid, objects }
}

test('WM-SHR-020: a shared mail folder is listed under its owner with unread count, opens its own route and is current', async ({
  open,
}) => {
  const w = await sharedWorld('shr020')
  await putMail(w.jo, w.jo.mail, w.objects.Mailbox.id, 'First shared')
  await putMail(w.jo, w.jo.mail, w.objects.Mailbox.id, 'Second shared')
  const page = await open(w.sharee)
  const group = region(page, w.owner.username)
  await expect(page.getByRole('heading', { name: 'Shared with me' })).toBeVisible()
  const item = group.locator(`[data-shared="${w.objects.Mailbox.name}"]`)
  await expect(item.locator('.count')).toHaveText('2')
  await item.getByRole('button').click()
  await expect(page).toHaveURL(new RegExp(`#/account/${w.jo.mail}/mailbox/${w.objects.Mailbox.id}$`))
  await expect(item).toHaveClass(/current/)
  await expect(item.getByRole('button')).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('.row:not(.placeholder)')).toHaveCount(2)
  // the owner's own Inbox is not marked
  await expect(page.locator('.sidebar .folder.current')).toHaveCount(1)
})

test('WM-SHR-023: a folder shared at Can view has no Archive, Delete or Flag and no key reaches the owner’s mail', async ({
  open,
}) => {
  const w = await sharedWorld('shr023')
  await putMail(w.jo, w.jo.mail, w.objects.Mailbox.id, 'Keep me')
  const page = await open(w.sharee, `#/account/${w.jo.mail}/mailbox/${w.objects.Mailbox.id}`)
  const rows = page.locator('.row:not(.placeholder)')
  await expect(rows).toHaveCount(1)
  const toolbar = page.getByRole('toolbar', { name: 'Actions' })
  for (const name of ['Archive', 'Delete', 'Flag', 'Spam', 'Move to'])
    await expect(toolbar.getByRole('button', { name }), name).toHaveCount(0)
  await rows.first().click()
  for (const key of ['e', '#', 's', 'Shift+I'] as const) await page.keyboard.press(key)
  await expect(rows).toHaveCount(1)
  const inbox = await w.jo.call('Mailbox/get', {
    accountId: w.jo.mail,
    ids: [w.objects.Mailbox.id],
    properties: ['totalEmails'],
  })
  expect(inbox.list[0].totalEmails).toBe(1)
  const sharee = await w.js.call('Email/query', { accountId: w.js.mail })
  expect(sharee.ids).toEqual([])
})

test('WM-SHR-021: Manage shows every shared object with a checkbox; unticking hides it for this person only', async ({
  open,
}) => {
  const w = await sharedWorld('shr021')
  const other = await newUser('shr021x')
  const jx = await Jmap.as(other)
  const xid = await principalOf(jx, other.username)
  for (const kind of KINDS) {
    await w.jo.share(`${kind}/set`, w.objects[kind].id, xid, FULL[kind].read ?? null)
    await jx.subscribe(`${kind}/set`, accountOf(w.jo, kind), w.objects[kind].id)
  }
  const page = await open(w.sharee)
  for (const kind of KINDS) {
    await test.step(`WM-SHR-021 ${kind}`, async () => {
      await page.getByRole('tab', { name: tabOf[kind] }).click()
      const group = region(page, w.owner.username)
      const obj = w.objects[kind]
      await group.getByRole('button', { name: `Manage ${w.owner.username}` }).click()
      await group.getByLabel(`Show ${obj.name}`).uncheck()
      await group.getByRole('button', { name: 'Done' }).click()
      await expect(group.getByText(obj.name)).toHaveCount(0)
      await expect(group.getByText('Nothing shown. Use Manage to pick.')).toBeVisible()
      expect(
        (
          await w.js.call(`${kind}/get`, {
            accountId: accountOf(w.jo, kind),
            ids: [obj.id],
            properties: ['isSubscribed'],
          })
        ).list[0].isSubscribed,
      ).toBe(false)
      // another person's subscription is their own
      expect(
        (
          await jx.call(`${kind}/get`, {
            accountId: accountOf(w.jo, kind),
            ids: [obj.id],
            properties: ['isSubscribed'],
          })
        ).list[0].isSubscribed,
      ).toBe(true)
      await group.getByRole('button', { name: `Manage ${w.owner.username}` }).click()
      await expect(group.getByLabel(`Show ${obj.name}`)).not.toBeChecked()
      await group.getByLabel(`Show ${obj.name}`).check()
      await group.getByRole('button', { name: 'Done' }).click()
      await expect(group.getByText(obj.name)).toBeVisible()
    })
  }
})

test('WM-SHR-022: right-clicking a shared item offers Open, Open in new tab, Copy link, Mark all as read (mail) and Hide', async ({
  open,
}) => {
  const w = await sharedWorld('shr022')
  await putMail(w.jo, w.jo.mail, w.objects.Mailbox.id, 'Unread one')
  const fileName = unique('Shared files ')
  const shared = await makeFolder(w.jo, fileName)
  await w.jo.call('FileNode/set', {
    accountId: shared.account,
    update: { [shared.id]: { [`shareWith/${w.sid}`]: { mayRead: true } } },
  })
  await w.js.call('FileNode/set', { accountId: shared.account, update: { [shared.id]: { isSubscribed: true } } })
  const page = await open(w.sharee)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin })

  const hash = (kind: Kind, id: string, account: string) =>
    kind === 'Mailbox'
      ? `#/account/${account}/mailbox/${id}`
      : kind === 'Calendar'
        ? `#/account/${account}/calendar/week`
        : `#/account/${account}/contacts`
  for (const kind of KINDS) {
    await test.step(`WM-SHR-022 ${kind}`, async () => {
      await page.getByRole('tab', { name: tabOf[kind] }).click()
      const obj = w.objects[kind]
      const item = region(page, w.owner.username).locator(`[data-shared="${obj.name}"]`)
      await item.click({ button: 'right' })
      const menu = page.getByRole('menu')
      const items =
        kind === 'Mailbox'
          ? ['Open', 'Open in new tab', 'Copy link', 'Mark all as read', 'Hide']
          : ['Open', 'Open in new tab', 'Copy link', 'Hide']
      await expect(menu.getByRole('menuitem')).toHaveText(items.map((i) => new RegExp(`^${i}`)))
      const target = hash(kind, obj.id, accountOf(w.jo, kind))
      await menu.getByRole('menuitem', { name: 'Copy link' }).click()
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toMatch(new RegExp(`${target.replace(/[#/]/g, (c) => `\\${c}`)}$`))
      await item.click({ button: 'right' })
      const [tab] = await Promise.all([
        page.context().waitForEvent('page'),
        page.getByRole('menuitem', { name: 'Open in new tab' }).click(),
      ])
      await expect(tab).toHaveURL(new RegExp(`${target.replace(/[#/]/g, (c) => `\\${c}`)}$`))
      await tab.close()
      await item.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Open', exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`${target.replace(/[#/]/g, (c) => `\\${c}`)}`))
      await item.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Hide' }).click()
      await expect(item).toHaveCount(0)
      expect(
        (
          await w.js.call(`${kind}/get`, {
            accountId: accountOf(w.jo, kind),
            ids: [obj.id],
            properties: ['isSubscribed'],
          })
        ).list[0].isSubscribed,
      ).toBe(false)
    })
  }
  await test.step('WM-SHR-022 Files', async () => {
    await page.getByRole('tab', { name: 'Files' }).click()
    const item = page.locator(`[data-shared="${fileName}"]`)
    await item.click({ button: 'right' })
    const menu = page.getByRole('menu')
    await expect(menu.getByRole('menuitem')).toHaveText([/^Open/, /^Open in new tab/, /^Copy link/, /^Hide/])
    await menu.getByRole('menuitem', { name: 'Hide' }).click()
    await expect(item).toHaveCount(0)
  })
  await appReady(page)
})
