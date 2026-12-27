import { useFake } from './fake.ts'
import { expect, fakeLogin, listRows, test } from './kit.ts'
import { reset } from '../../webmail/support.ts'
import { Finger } from '../../webmail/touch.ts'

useFake()
test.beforeEach(async ({ request }) => reset(request))

test('WM-GES-009: a long press selects the row, shuts the OS context menu and ends without its click', async ({
  page,
  browserName,
}) => {
  await fakeLogin(page)
  const box = await listRows(page).nth(1).boundingBox()
  if (box === null) throw new Error('row not on screen')
  const finger = await Finger.down(page, browserName, { x: box.x + box.width / 2, y: box.y + box.height / 2 })
  // the row is selected once the hold is long enough
  await expect(page.locator('.sel-count')).toHaveText('1 selected')
  const prevented = await listRows(page)
    .nth(1)
    .evaluate((row) => {
      const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      row.dispatchEvent(e)
      return e.defaultPrevented
    })
  expect(prevented, 'the browser menu of the long press is cancelled').toBe(true)
  await expect(page.getByRole('menu')).toHaveCount(0)
  await finger.up()
  // the click that would follow a touch end did not happen: the row neither opened nor lost its selection
  await expect(page.locator('.thread-subject')).toHaveCount(0)
  await expect(page).not.toHaveURL(/\/thread\//)
  await expect(page.locator('.sel-count')).toHaveText('1 selected')
})

test('WM-GES-011: the history Back that the iOS edge swipe performs returns from a message to the list (substitute for the real gesture)', async ({
  page,
}) => {
  await fakeLogin(page)
  const subject = (await listRows(page).first().locator('.subject').textContent()) as string
  await listRows(page).first().click()
  await expect(page.locator('.thread-subject')).toHaveText(subject)
  await expect(page).toHaveURL(/#\/mailbox\/.+\/thread\//)
  await page.goBack()
  await expect(page.locator('.thread-subject')).toHaveCount(0)
  await expect(page).not.toHaveURL(/\/thread\//)
  await expect(listRows(page).first()).toBeVisible()
  await page.goForward()
  await expect(page.locator('.thread-subject')).toHaveText(subject)
})
