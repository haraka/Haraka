import type { Page } from '@playwright/test'
import { createCalendar, createFolder, evidence, FULL, newPerson, principalOf, bug, test } from './shr-support.ts'
import { expect, Jmap, newUser, unique, type User } from './support.ts'

const FILE_RIGHTS = {
  read: {
    mayRead: true,
    mayAddChildren: false,
    mayRename: false,
    mayDelete: false,
    mayModifyContent: false,
    mayShare: false,
  },
  write: {
    mayRead: true,
    mayAddChildren: true,
    mayRename: true,
    mayDelete: true,
    mayModifyContent: true,
    mayShare: false,
  },
  manage: {
    mayRead: true,
    mayAddChildren: true,
    mayRename: true,
    mayDelete: true,
    mayModifyContent: true,
    mayShare: true,
  },
}

async function folderWithFile(j: Jmap, name: string): Promise<{ id: string; account: string }> {
  const account = j.accounts['urn:ietf:params:jmap:filenode'] as string
  const id = (
    await j.set('FileNode/set', { accountId: account, create: { d: { '@type': 'Directory', parentId: null, name } } })
  ).d as string
  const blob = await fetch(`${process.env.WEBMAIL_SUITE_URL}/jmap/upload/${account}/`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${j.user.username}:${j.user.password}`).toString('base64')}`,
      'content-type': 'text/plain',
    },
    body: 'the plan',
  })
  const { blobId } = (await blob.json()) as { blobId: string }
  await j.set('FileNode/set', {
    accountId: account,
    create: { f: { '@type': 'File', parentId: id, name: 'plan.txt', blobId, mediaType: 'text/plain' } },
  })
  return { id, account }
}

const filesReady = (page: Page) => expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
const rowNamed = (page: Page, name: string) => page.locator(`.files-row[aria-label^="${name},"]`)

test('WM-SHR-004: a files folder is shared from its row icon, its menu, the s key and its details', async ({
  page,
  signIn,
  open,
}) => {
  const owner = await newUser('shr004')
  const bob = await newPerson('fbob', 'Fiona Bob')
  const j = await Jmap.as(owner)
  const name = unique('Docs ')
  const folder = await folderWithFile(j, name)
  await signIn(owner, '#/files')
  await filesReady(page)
  const row = rowNamed(page, name)
  const dialog = page.getByRole('dialog', { name: `Share folder “${name}”` })
  const hint =
    'Everything inside this folder gets the same access. People need to sign in. Only people you share with can open it.'
  const closeIt = async () => {
    await dialog.getByRole('button', { name: 'Done' }).click()
    await expect(dialog).toHaveCount(0)
  }

  await row.hover()
  await row.getByRole('button', { name: 'Share' }).click()
  await expect(dialog).toContainText(hint)
  await expect(dialog.getByText('Only you.')).toBeVisible()
  await closeIt()

  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: /^Share/ }).click()
  await expect(dialog).toBeVisible()
  await closeIt()

  await row.click()
  await page.keyboard.press('s')
  await expect(dialog).toBeVisible()
  await closeIt()

  await page.getByRole('button', { name: 'Show the details' }).click()
  await expect(page.getByText('Only you', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Share…' }).click()
  await expect(dialog).toBeVisible()

  await dialog.getByLabel('Access level').selectOption({ label: 'Can edit' })
  await dialog.getByLabel('Find people or groups').fill('Fiona')
  await dialog.getByRole('button', { name: `Fiona Bob <${bob.username}>` }).click()
  await expect(dialog.getByLabel(`Access for Fiona Bob <${bob.username}>`)).toHaveValue('write')
  const stored = (
    await j.call('FileNode/get', { accountId: folder.account, ids: [folder.id], properties: ['shareWith'] })
  ).list[0].shareWith
  expect(Object.values(stored)).toEqual([expect.objectContaining(FILE_RIGHTS.write)])
  await closeIt()

  const other = await open(bob, '#/files/shared')
  await other.getByRole('button', { name: /^Sharing notifications/ }).click()
  await expect(other.getByRole('dialog', { name: 'Shared with you' })).toContainText(
    `shared the folder ${name} with you (Can edit)`,
  )
})

/** bob holds Can edit and share on a folder of the owner's files, and has its share dialog open. */
async function ownAccessDialog(open: (u: User, hash?: string) => Promise<Page>, label: string) {
  const owner = await newUser(`${label}o`)
  const bob = await newUser(`${label}b`)
  const [jo, jb] = [await Jmap.as(owner), await Jmap.as(bob)]
  const bobId = await principalOf(jb, bob.username)
  const folder = await folderWithFile(jo, unique('Mine to lose '))
  const rightsOf = async () =>
    (await jo.call('FileNode/get', { accountId: folder.account, ids: [folder.id], properties: ['shareWith'] })).list[0]
      .shareWith?.[bobId]
  await jo.call('FileNode/set', {
    accountId: folder.account,
    update: { [folder.id]: { [`shareWith/${bobId}`]: FILE_RIGHTS.manage } },
  })
  await jb.call('FileNode/set', { accountId: folder.account, update: { [folder.id]: { isSubscribed: true } } })
  const page = await open(bob, `#/account/${folder.account}/files/folder/${folder.id}`)
  await filesReady(page)
  await rowNamed(page, 'plan.txt').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share folder…' }).click()
  const dialog = page.getByRole('dialog', { name: /^Share folder/ })
  return {
    page,
    bob,
    rightsOf,
    dialog,
    select: dialog.getByLabel(`Access for ${bob.username}`),
    ask: page.getByRole('dialog', { name: 'You are changing your own access to this folder.' }),
  }
}

test('WM-SHR-012: Cancel leaves the rights as they were and the select shows them again', async ({ open }) => {
  bug('w5-contacts-SHR-03: after Cancel on the own-access question the level select keeps the rejected level')
  const { page, rightsOf, select, ask } = await ownAccessDialog(open, 'shr012c')
  await expect(select).toHaveValue('manage')
  await select.selectOption({ label: 'Can view' })
  await expect(ask).toContainText('You may not be able to change it back.')
  await ask.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(ask).toHaveCount(0)
  expect(await rightsOf()).toMatchObject(FILE_RIGHTS.manage)
  await evidence(page, 'w5-contacts-SHR-03')
  await expect(select).toHaveValue('manage')
})

test('WM-SHR-012: lowering your own access to a files folder asks first; Cancel keeps it, Continue does it', async ({
  open,
}) => {
  const { bob, rightsOf, dialog, select, ask } = await ownAccessDialog(open, 'shr012')
  await test.step('WM-SHR-012 Remove: Cancel keeps the rights', async () => {
    await dialog.getByRole('button', { name: `Remove ${bob.username}` }).click()
    await expect(ask).toContainText('You may not be able to change it back.')
    await ask.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(ask).toHaveCount(0)
    expect(await rightsOf()).toMatchObject(FILE_RIGHTS.manage)
  })
  await test.step('WM-SHR-012 level change: Cancel keeps the rights', async () => {
    await select.selectOption({ label: 'Can view' })
    await ask.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(ask).toHaveCount(0)
    expect(await rightsOf()).toMatchObject(FILE_RIGHTS.manage)
  })
  await test.step('WM-SHR-012 level change: Continue lowers it', async () => {
    await select.selectOption({ label: 'Can edit' })
    await ask.getByRole('button', { name: 'Continue' }).click()
    await expect.poll(rightsOf).toMatchObject(FILE_RIGHTS.write)
  })
})

test('WM-SHR-012: removing your own access to a files folder asks first; Continue takes it away', async ({ open }) => {
  const { page, bob, rightsOf, dialog, ask } = await ownAccessDialog(open, 'shr012r')
  await dialog.getByRole('button', { name: `Remove ${bob.username}` }).click()
  await ask.getByRole('button', { name: 'Continue' }).click()
  await expect.poll(rightsOf).toBeUndefined()
  void page
})

test('WM-SHR-011: a bookmarked files folder says it is not available once the owner stopped sharing it', async ({
  open,
}) => {
  bug(
    'w5-contacts-SHR-05: reloading a files folder that is no longer shared shows "no FileNode/query response for call c1"',
  )
  const { page, bob, rightsOf, dialog, ask } = await ownAccessDialog(open, 'shr011f')
  await dialog.getByRole('button', { name: `Remove ${bob.username}` }).click()
  await ask.getByRole('button', { name: 'Continue' }).click()
  await expect.poll(rightsOf).toBeUndefined()
  await page.reload()
  await expect(page.getByRole('alert').or(page.getByText('This folder is not available.')).first()).toBeVisible()
  await evidence(page, 'w5-contacts-SHR-05')
  await expect(page.getByText('This folder is not available.')).toBeVisible()
})

test('WM-SHR-012: after lowering your own access the dialog does not claim Only you.', async ({ open }) => {
  bug('w5-contacts-SHR-04: after a sharee lowers their own files access the share dialog reads "Only you."')
  const { page, select, ask, dialog } = await ownAccessDialog(open, 'shr012n')
  await select.selectOption({ label: 'Can edit' })
  await ask.getByRole('button', { name: 'Continue' }).click()
  await expect(dialog.getByRole('list', { name: 'People with access' })).toHaveCount(0)
  await evidence(page, 'w5-contacts-SHR-04')
  await expect(dialog.getByText('Only you.')).toHaveCount(0)
})

test('WM-SHR-012: OBSERVATION the warning is only for files because mail folders, calendars and address books cannot be shared again by a sharee', async ({
  open,
}) => {
  const owner = await newUser('shr012m')
  const sharee = await newUser('shr012s')
  const [jo, js] = [await Jmap.as(owner), await Jmap.as(sharee)]
  const sid = await principalOf(js, sharee.username)
  const box = await createFolder(jo, unique('Managed '))
  const cal = await createCalendar(jo, unique('Managed '))
  const book = await jo.createBook(unique('Managed '))
  await jo.share('Mailbox/set', box, sid, FULL.Mailbox.manage ?? null)
  await jo.share('Calendar/set', cal, sid, FULL.Calendar.manage ?? null)
  await jo.share('AddressBook/set', book, sid, FULL.AddressBook.manage ?? null)
  await js.subscribe('Mailbox/set', jo.mail, box)
  await js.subscribe('Calendar/set', jo.calendars, cal)
  await js.subscribe('AddressBook/set', jo.contacts, book)
  const page = await open(sharee)
  for (const [tab, region] of [
    ['Mail', 'shared'],
    ['Calendar', 'shared'],
    ['Contacts', 'shared'],
  ] as const) {
    await page.getByRole('tab', { name: tab }).click()
    const item = page.getByRole('region', { name: owner.username }).locator('[data-shared]')
    await expect(item).toHaveCount(1)
    await expect(item.locator('button[title^="Share"]'), `${tab} ${region}`).toHaveCount(0)
    await item.click({ button: 'right' })
    await expect(page.getByRole('menuitem', { name: /^Share/ })).toHaveCount(0)
    await page.keyboard.press('Escape')
  }
})
