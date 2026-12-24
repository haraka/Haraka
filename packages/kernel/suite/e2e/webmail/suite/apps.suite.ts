import { expect, type Page, test } from '@playwright/test'
import { answerConfirm } from '../dialog.ts'
import { assertWcagContrast } from '../support.ts'
import { ALICE } from './global-setup.ts'

async function login(page: Page, hash = ''): Promise<void> {
  await page.goto(`/webmail/${hash}`)
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

test('Settings → Connected apps lists an OAuth client in plain words and disconnects it', async ({ page }) => {
  await login(page, '#/settings')
  await page.getByRole('button', { name: 'Connected apps' }).click()
  const app = page.getByRole('listitem', { name: 'Assistant Desktop' })
  await expect(app.getByRole('heading', { name: 'Assistant Desktop' })).toBeVisible()
  await expect(app.getByRole('list', { name: 'Access' })).toHaveText(/Read mail\s*Send mail\s*Read calendars/)
  await expect(app).toContainText('Limited to the last 90 days of mail.')
  await expect(app).toContainText('last used today')
  await app.getByRole('button', { name: 'Disconnect' }).click()
  const ask = page.getByRole('dialog', { name: 'Disconnect Assistant Desktop?' })
  await expect(ask).toContainText('It will lose access to your account at once.')
  await ask.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(ask).toHaveCount(0)
  await expect(app).toBeVisible()
  await app.getByRole('button', { name: 'Disconnect' }).click()
  await answerConfirm(page, 'Disconnect')
  await expect(page.getByRole('status')).toContainText('Assistant Desktop disconnected')
  await expect(app).toHaveCount(0)
  await expect(page.getByText('No apps are connected.')).toBeVisible()
  await page.reload()
  await expect(page.getByText('No apps are connected.')).toBeVisible()
})

test('design system: Calendar and Contacts have unified control heights, integer headings, and zero overflow (light & dark)', async ({
  page,
}) => {
  const checkView = async (name: string) => {
    const m = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth
      const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => Number.parseFloat(getComputedStyle(el).fontSize))
      const toolbarButtons = Array.from(document.querySelectorAll('.cal-toolbar button, .contacts-toolbar button'))
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => ({ cls: el.className, h: Math.round(el.getBoundingClientRect().height) }))
      return { overflow, headings, toolbarButtons }
    })
    expect(m.overflow, `${name}: horizontal overflow`).toBeLessThanOrEqual(0)
    for (const fs of m.headings) {
      expect(Number.isInteger(fs), `${name}: non-integer heading ${fs}`).toBe(true)
    }
    for (const b of m.toolbarButtons) {
      expect([28, 32, 36], `${name}: toolbar button height ${b.h} (${b.cls})`).toContain(b.h)
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 })
  await login(page, '#/calendar/week/2027-03-01')
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await checkView('calendar-1440-light')
  await assertWcagContrast(page, 'calendar-1440-light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await checkView('calendar-1440-dark')
  await assertWcagContrast(page, 'calendar-1440-dark')
  await page.setViewportSize({ width: 900, height: 800 })
  await checkView('calendar-900-dark')

  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/webmail/#/contacts')
  await expect(page.locator('.contacts-list[data-status=ready]')).toBeVisible()
  await checkView('contacts-1440-light')
  await assertWcagContrast(page, 'contacts-1440-light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await assertWcagContrast(page, 'contacts-1440-dark')
  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize({ width: 900, height: 800 })
  await checkView('contacts-900-light')
})
