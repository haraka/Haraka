import type { Page } from '@playwright/test'
import { fitsPhone } from '../../webmail/phone.ts'
import {
  bug,
  createCalendar,
  createFolder,
  evidence,
  FULL,
  newPerson,
  principalOf,
  searchFor,
  test,
} from './shr-support.ts'
import { expect, Jmap, newUser, unique } from './support.ts'

test.use({ serviceWorkers: 'block' })

const drawer = async (page: Page) => {
  await page.getByRole('banner').getByRole('button', { name: 'Folders' }).click()
  await expect(page.locator('.nav-open')).toHaveCount(1)
}

/** The row's menu, opened as a context menu: the icon in the row shows on hover or focus only (see SHR-08). */
async function openShareFromMenu(page: Page, row: string): Promise<void> {
  await page.locator(row).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share…' }).tap()
}

test('WM-SHR-015: the folder, calendar and address book share dialogs fit a phone', async ({ page, signIn }, info) => {
  const owner = await newUser('shr015')
  const guest = await newPerson('ph', 'Phone Guest')
  const j = await Jmap.as(owner)
  const folder = unique('Phone folder ')
  const calendar = unique('Phone calendar ')
  const book = unique('Phone book ')
  await createFolder(j, folder)
  await createCalendar(j, calendar)
  await j.createBook(book)
  await j.share(
    'Mailbox/set',
    await createFolder(j, unique('Shared ')),
    await principalOf(j, guest.username),
    FULL.Mailbox.read ?? null,
  )
  await signIn(owner)

  await drawer(page)
  await openShareFromMenu(page, `.folder[data-mailbox="${folder}"]`)
  const mail = page.getByRole('dialog', { name: `Share folder “${folder}”` })
  await expect(mail).toBeVisible()
  await mail.getByLabel('Find people or groups').fill('Phone Guest')
  await mail.getByRole('button', { name: `Phone Guest <${guest.username}>` }).tap()
  await expect(mail.getByLabel(`Access for Phone Guest <${guest.username}>`)).toHaveValue('read')
  await searchFor(page, mail.getByLabel('Find people or groups'), 'no-such-person')
  await expect(mail.getByRole('list', { name: 'People and groups' }).getByRole('listitem')).toHaveCount(0)
  await fitsPhone(page, info, 'share-mail', [
    mail.getByLabel('Find people or groups'),
    mail.getByRole('button', { name: 'Done' }),
  ])
  await mail.getByRole('button', { name: 'Done' }).tap()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.goto('/webmail/#/calendar/week')
  await drawer(page)
  await openShareFromMenu(page, `.cal-item[data-calendar="${calendar}"]`)
  const cal = page.getByRole('dialog', { name: `Share calendar “${calendar}”` })
  await expect(cal).toBeVisible()
  await searchFor(page, cal.getByLabel('Find people or groups'), 'no-such-person')
  await expect(cal.getByRole('list', { name: 'People and groups' }).getByRole('listitem')).toHaveCount(0)
  await fitsPhone(page, info, 'share-calendar', [cal.getByRole('button', { name: 'Done' })])
  await cal.getByRole('button', { name: 'Done' }).tap()

  await page.goto('/webmail/#/contacts')
  await drawer(page)
  await openShareFromMenu(page, `[data-book="${book}"]`)
  const abook = page.getByRole('dialog', { name: `Share address book “${book}”` })
  await expect(abook).toBeVisible()
  await searchFor(page, abook.getByLabel('Find people or groups'), 'no-such-person')
  await expect(abook.getByRole('list', { name: 'People and groups' }).getByRole('listitem')).toHaveCount(0)
  await fitsPhone(page, info, 'share-book', [abook.getByRole('button', { name: 'Done' })])
})

test('WM-SHR-015: the share dialog and the notices fit a phone in French', async ({ page, signIn }, info) => {
  const owner = await newPerson('phfr', 'Fran Owner')
  const sharee = await newUser('phfrs')
  const [jo, js] = [await Jmap.as(owner), await Jmap.as(sharee)]
  const folder = unique('Dossier ')
  const box = await createFolder(jo, folder)
  await jo.share('Mailbox/set', box, await principalOf(js, sharee.username), FULL.Mailbox.read ?? null)
  await signIn(sharee)
  await expect(page.locator('.share-bell')).toBeVisible()
  await page.goto('/webmail/?lang=fr-CA#/')
  await page.locator('.share-bell').tap()
  const notes = page.getByRole('dialog', { name: 'Partagé avec vous' })
  await expect(notes).toContainText(`a partagé le dossier «\u00a0${folder}\u00a0» avec vous (Peut consulter)`)
  await fitsPhone(page, info, 'share-notes-fr', [notes.getByRole('button', { name: 'Fermer' })])
})

test('WM-SHR-015: the Share icon of a folder is on screen on a phone without a hover', async ({ page, signIn }) => {
  bug(
    'w5-contacts-SHR-08: on a phone the Share icon of a mail folder, calendar or address book exists only after a touch on the row (hover or focus)',
  )
  const owner = await newUser('shr001p')
  const j = await Jmap.as(owner)
  const folder = unique('Phone only ')
  await createFolder(j, folder)
  await signIn(owner)
  await drawer(page)
  await page.locator(`.folder[data-mailbox="${folder}"]`).scrollIntoViewIfNeeded()
  await evidence(page, `w5-contacts-SHR-08-${test.info().project.name}`)
  await expect(page.locator(`.folder[data-mailbox="${folder}"] button[title="Share ${folder}"]`)).toBeVisible()
})

test('WM-SHR-015: the calendar share dialog keeps its search field and Remove inside the screen on a small phone', async ({
  page,
  signIn,
}, info) => {
  if (info.project.name === 'android')
    bug(
      'w5-contacts-SHR-09: on a 360 px Android phone the calendar share dialog squeezes the search field to 22 px and cuts off Remove',
    )
  const owner = await newUser('shr015t')
  const j = await Jmap.as(owner)
  const calendar = unique('Tap calendar ')
  await createCalendar(j, calendar)
  await signIn(owner)
  await page.goto('/webmail/#/calendar/week')
  await drawer(page)
  await openShareFromMenu(page, `.cal-item[data-calendar="${calendar}"]`)
  const dialog = page.getByRole('dialog', { name: `Share calendar “${calendar}”` })
  const find = dialog.getByLabel('Find people or groups')
  await expect(find).toBeVisible()
  await expect(dialog.getByRole('list', { name: 'People with access' })).toBeVisible()
  if (info.project.name === 'android') await evidence(page, 'w5-contacts-SHR-09-android')
  const [field, remove, edge] = await Promise.all([
    find.boundingBox(),
    dialog.getByRole('button', { name: 'Remove Everyone' }).boundingBox(),
    dialog.boundingBox(),
  ])
  expect(Math.min(field?.width ?? 0, field?.height ?? 0), 'the search field').toBeGreaterThanOrEqual(44)
  expect((remove?.x ?? 0) + (remove?.width ?? 0), 'Remove inside the dialog').toBeLessThanOrEqual(
    (edge?.x ?? 0) + (edge?.width ?? 0),
  )
})

test('WM-SHR-015: with a long list of people the Done button is still reachable on a phone', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr015l')
  for (let i = 0; i < 20; i++) await newUser(`crowd${i}`)
  const j = await Jmap.as(owner)
  const folder = unique('Crowded ')
  await createFolder(j, folder)
  await signIn(owner)
  await drawer(page)
  await openShareFromMenu(page, `.folder[data-mailbox="${folder}"]`)
  const dialog = page.getByRole('dialog', { name: `Share folder “${folder}”` })
  await expect(dialog.getByRole('list', { name: 'People and groups' }).getByRole('listitem')).toHaveCount(20)
  const done = dialog.getByRole('button', { name: 'Done' })
  await done.scrollIntoViewIfNeeded()
  await expect(done).toBeInViewport({ ratio: 1 })
})
