import { useFake } from './fake.ts'
import { expect, fakeLogin, listRows, test } from './kit.ts'
import { fitsPhone } from '../../webmail/phone.ts'
import { reset } from '../../webmail/support.ts'

useFake()
test.beforeEach(async ({ request }) => reset(request))

test('WM-PHN-004: the reader fits a phone (Back, long subject, tap-size actions) and the list toolbar keeps Spam and Flag in More actions', async ({
  page,
  request,
}, info) => {
  await fakeLogin(page)
  const subject = (await listRows(page).first().locator('.subject').textContent()) as string
  // the list toolbar of a selection: Spam and Flag live in More actions, and work from there
  await listRows(page).first().getByRole('button', { name: 'Select' }).tap()
  const list = page.getByRole('toolbar', { name: 'Actions' })
  await expect(list.getByRole('button', { name: 'Spam' })).toBeHidden()
  await expect(list.getByRole('button', { name: 'Flag', exact: true })).toBeHidden()
  await list.getByRole('button', { name: 'More actions' }).tap()
  const menu = page.getByRole('menu', { name: 'More actions' })
  await expect(menu.getByRole('menuitem', { name: 'Spam', exact: true })).toBeVisible()
  await menu.getByRole('menuitem', { name: 'Flag', exact: true }).tap()
  await expect(page.getByRole('status')).toContainText('Flagged 1 conversation')
  const state = (await (await request.get('/__test/state')).json()) as {
    emails: { subject: string; keywords: Record<string, true> }[]
  }
  expect(state.emails.find((e) => e.subject === subject)?.keywords.$flagged).toBe(true)
  // the reader: Back first, its own toolbar one tap-size row, nothing past the screen edge; Flag is in its More actions
  await page.getByRole('button', { name: 'Clear' }).tap()
  await listRows(page).first().tap()
  await expect(page.locator('.thread-subject')).toHaveText(subject)
  const bar = page.getByRole('toolbar', { name: 'Conversation actions' })
  await expect(bar.getByRole('button').first()).toHaveText('Back')
  await fitsPhone(page, info, 'reader-toolbar', [
    bar.getByRole('button', { name: 'Back' }),
    bar.getByRole('button', { name: 'Archive' }),
    bar.getByRole('button', { name: 'Delete' }),
    bar.getByRole('button', { name: 'More actions' }),
  ])
  await expect(bar.getByRole('button', { name: 'Flag', exact: true })).toHaveCount(0)
})
