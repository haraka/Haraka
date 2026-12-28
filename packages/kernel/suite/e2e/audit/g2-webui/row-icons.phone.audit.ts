import type { Page } from '@playwright/test'
import { fitsPhone } from '../../webmail/phone.ts'
import { createCalendar, createFolder } from '../w5-contacts/shr-support.ts'
import { expect, Jmap, newUser, test, unique } from '../w5-contacts/support.ts'

test.use({ serviceWorkers: 'block' })

const drawer = async (page: Page) => {
  await page.getByRole('banner').getByRole('button', { name: 'Folders' }).click()
  await expect(page.locator('.nav-open')).toHaveCount(1)
}

test('g2-webui-f5: the rename and delete icons of folders, calendars and address books are tappable on a phone', async ({
  page,
  signIn,
}, info) => {
  const user = await newUser('f5icons')
  const j = await Jmap.as(user)
  const folder = unique('Phone folder ')
  const calendar = unique('Phone calendar ')
  const book = unique('Phone book ')
  await createFolder(j, folder)
  await createCalendar(j, calendar)
  await j.createBook(book)
  await signIn(user)

  await drawer(page)
  const mail = page.locator(`.folder[data-mailbox="${folder}"]`)
  await fitsPhone(page, info, 'row-icons-folder', [mail.getByRole('button', { name: `Delete ${folder}` })])

  await page.goto('/webmail/#/calendar/week')
  await drawer(page)
  const cal = page.locator(`.cal-item[data-calendar="${calendar}"]`)
  await fitsPhone(page, info, 'row-icons-calendar', [
    cal.getByRole('button', { name: `Rename ${calendar}` }),
    cal.getByRole('button', { name: `Delete ${calendar}` }),
  ])

  await page.goto('/webmail/#/contacts')
  await drawer(page)
  const abook = page.locator(`[data-book="${book}"]`)
  await fitsPhone(page, info, 'row-icons-book', [
    abook.getByRole('button', { name: `Rename ${book}` }),
    abook.getByRole('button', { name: `Delete ${book}` }),
  ])
})
