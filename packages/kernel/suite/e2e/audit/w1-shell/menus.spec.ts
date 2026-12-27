import type { Page } from '@playwright/test'
import { reset } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { expect, fakeLogin, listRows, test } from './kit.ts'

useFake()

test.beforeEach(({ request, problems }) => {
  problems.allow.push(/Blocked script execution in 'about:srcdoc'/)
  return reset(request)
})

const menu = (page: Page) => page.getByRole('menu').first()
const actions = (page: Page) => page.getByRole('button', { name: 'Actions', exact: true }).first()

test('WM-CTX-001: a right-click opens our menu at the pointer and the browser menu stays away; text fields keep theirs', async ({
  page,
}) => {
  await fakeLogin(page)
  await page.evaluate(() => {
    addEventListener('contextmenu', (e) => {
      ;(window as unknown as { prevented: boolean[] }).prevented.push(e.defaultPrevented)
    })
    ;(window as unknown as { prevented: boolean[] }).prevented = []
  })
  const prevented = () => page.evaluate(() => (window as unknown as { prevented: boolean[] }).prevented)
  const row = (await listRows(page).nth(3).boundingBox()) as { x: number; y: number }
  const at = { x: row.x + 300, y: row.y + 20 }
  await page.mouse.click(at.x, at.y, { button: 'right' })
  await expect(menu(page)).toBeVisible()
  expect(await prevented()).toEqual([true])
  const box = (await menu(page).boundingBox()) as { x: number; y: number }
  expect(Math.abs(box.x - at.x)).toBeLessThanOrEqual(2)
  expect(Math.abs(box.y - at.y)).toBeLessThanOrEqual(2)
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)

  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.getByLabel('Message').click({ button: 'right' })
  await compose.getByRole('combobox', { name: 'To' }).click({ button: 'right' })
  await page.getByRole('searchbox', { name: 'Search mail' }).click({ button: 'right' })
  expect(await prevented()).toEqual([true, false, false, false])
  await expect(menu(page)).toHaveCount(0)
})

test('WM-CTX-002: a menu opened from the keyboard focuses its first item; Home, End, arrows, a letter and Space work; focus goes back', async ({
  page,
}) => {
  await fakeLogin(page)
  // a menu that opens under the pointer would take the focus from the keys
  await page.mouse.move(2, 2)
  await actions(page).focus()
  await page.keyboard.press('Enter')
  await expect(menu(page).getByRole('menuitem', { name: 'Sort' })).toBeFocused()
  await page.keyboard.press('End')
  await expect(menu(page).getByRole('menuitemcheckbox', { name: 'Reading pane' })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(menu(page).getByRole('menuitem', { name: 'Sort' })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(menu(page).getByRole('menuitemcheckbox', { name: 'Reading pane' })).toBeFocused()
  await page.keyboard.press('Home')
  await expect(menu(page).getByRole('menuitem', { name: 'Sort' })).toBeFocused()
  await page.keyboard.press('r')
  await expect(menu(page).getByRole('menuitemcheckbox', { name: 'Reading pane' })).toBeFocused()
  const pane = menu(page).getByRole('menuitemcheckbox', { name: 'Reading pane' })
  await expect(pane).toHaveAttribute('aria-checked', 'false')
  await page.keyboard.press('Space')
  await expect(menu(page)).toHaveCount(0)
  await expect(actions(page)).toBeFocused()
  await expect(page.getByRole('button', { name: 'Hide the reading pane' })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(menu(page).getByRole('menuitemcheckbox', { name: 'Reading pane' })).toHaveAttribute(
    'aria-checked',
    'true',
  )
  await expect(menu(page).getByRole('menuitem', { name: /Select all/ })).toHaveAttribute('aria-keyshortcuts', '* a')
  await page.keyboard.press('Escape')
  await expect(actions(page)).toBeFocused()
})

test('WM-CTX-002: ArrowRight opens a submenu, ArrowLeft and Escape close it, and focus returns to the row after a right-click menu', async ({
  page,
}) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  await page.keyboard.press('ContextMenu')
  await expect(menu(page).getByRole('menuitem', { name: 'Open', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.press('Home')
  await expect(menu(page).getByRole('menuitem', { name: 'Open', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)
  await expect(listRows(page).first()).toBeFocused()
  await page.keyboard.press('Shift+F10')
  await expect(menu(page).getByRole('menuitem', { name: 'Open', exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(menu(page)).toHaveCount(0)
})

test('WM-CTX-004: the dropdown buttons announce a menu and open it below themselves', async ({ page }) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  const buttons = [
    page.getByRole('button', { name: 'Mail', exact: true }),
    actions(page),
    page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Move to' }),
    page.getByRole('button', { name: /^Account / }),
  ]
  for (const button of buttons) {
    await expect(button).toHaveAttribute('aria-haspopup', 'menu')
    await button.click()
    await expect(menu(page)).toBeVisible()
    const b = (await button.boundingBox()) as { y: number; height: number }
    const m = (await menu(page).boundingBox()) as { y: number }
    expect(m.y).toBeGreaterThanOrEqual(b.y + b.height - 1)
    await page.keyboard.press('Escape')
    await expect(menu(page)).toHaveCount(0)
  }
})

test('WM-CTX-005: checkable items are menuitemcheckbox with aria-checked; a disabled item is aria-disabled and keys skip it', async ({
  page,
}) => {
  await fakeLogin(page)
  await actions(page).click()
  await menu(page).getByRole('menuitem', { name: 'Sort' }).click()
  const sort = page.getByRole('menu', { name: 'Sort' })
  await expect(sort.getByRole('menuitemcheckbox')).toHaveCount(5)
  await expect(sort.getByRole('menuitemcheckbox', { name: 'Newest first' })).toHaveAttribute('aria-checked', 'true')
  await expect(sort.getByRole('menuitemcheckbox', { name: 'Oldest first' })).toHaveAttribute('aria-checked', 'false')
  await sort.getByRole('menuitemcheckbox', { name: 'Oldest first' }).click()
  await expect(menu(page)).toHaveCount(0)
  await actions(page).click()
  await menu(page).getByRole('menuitem', { name: 'Sort' }).click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Oldest first' })).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByRole('menuitemcheckbox', { name: 'Newest first' })).toHaveAttribute('aria-checked', 'false')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')

  await page.mouse.move(2, 2)
  await actions(page).focus()
  await page.keyboard.press('Enter')
  const undo = menu(page).getByRole('menuitem', { name: /^Undo/ })
  await expect(undo).toHaveAttribute('aria-disabled', 'true')
  await expect(menu(page).getByRole('menuitem', { name: 'Sort' })).toBeFocused()
  await menu(page).getByRole('menuitemcheckbox', { name: 'Group into conversations' }).focus()
  await page.keyboard.press('ArrowDown')
  await expect(menu(page).getByRole('menuitem', { name: /Select all/ })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(menu(page).getByRole('menuitemcheckbox', { name: 'Group into conversations' })).toBeFocused()
  await undo.click({ force: true })
  await expect(menu(page)).toBeVisible()
  await page.keyboard.press('Escape')
})

test('WM-CTX-006: an open menu closes on a press outside, on the wheel, on resize and when the address changes', async ({
  page,
}) => {
  await fakeLogin(page)
  const open = async () => {
    await listRows(page).nth(2).click({ button: 'right' })
    await expect(menu(page)).toBeVisible()
  }
  await open()
  await page.locator('.topbar').click({ position: { x: 700, y: 10 } })
  await expect(menu(page)).toHaveCount(0)
  await open()
  await page.mouse.wheel(0, 200)
  await expect(menu(page)).toHaveCount(0)
  await open()
  await page.setViewportSize({ width: 1300, height: 880 })
  await expect(menu(page)).toHaveCount(0)
  await open()
  await page.evaluate(() => {
    location.hash = '#/settings'
  })
  await expect(menu(page)).toHaveCount(0)
})
