import type { Page } from '@playwright/test'
import { expect, Jmap, makePage, newUser, reachMailDomain, test, unusedSlug, bookOrigin } from './support.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London' })

async function noSidewaysScroll(page: Page, where: string): Promise<void> {
  const { scrollWidth, width } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    width: innerWidth,
  }))
  expect(scrollWidth, `${where}: scrolls sideways`).toBeLessThanOrEqual(width)
}

test('WM-BKV-041: the visitor app fits a phone at the slots, the form and the booked screen, with tappable controls', async ({
  page,
  context,
}, info) => {
  await reachMailDomain(context)
  const user = await newUser('bkvphone')
  const slug = unusedSlug(`phone-${info.project.name}`)
  await makePage(new Jmap(user), {
    slug,
    title: 'Phone page',
    shownAs: 'Olga Owner',
    description: 'A long description that wraps on a narrow screen, with more words than fit on one line.',
    location: 'https://meet.example/a-rather-long-meeting-room-address-for-the-test',
  })
  await page.goto(`${bookOrigin()}/book/${slug}`)
  const time = page.locator('.book-times button').first()
  await expect(time).toBeVisible()
  await noSidewaysScroll(page, 'slots')
  for (const c of [
    time,
    page.getByRole('button', { name: /Later/ }),
    ...(await page.locator('.book-daybtn:not([disabled])').all()),
  ]) {
    const box = await c.boundingBox()
    expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(36)
  }
  await time.click()
  await noSidewaysScroll(page, 'form')
  await page.getByRole('textbox', { name: 'Name' }).fill('Vera Visitor With A Rather Long Name Indeed')
  await page.getByRole('textbox', { name: 'Email' }).fill('vera.with.a.long.address@remote-domain.example')
  for (const c of [page.getByRole('button', { name: 'Book' }), page.getByRole('button', { name: 'Back' })]) {
    const box = await c.boundingBox()
    expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(36)
  }
  const fonts = await page
    .locator('input, textarea, select')
    .evaluateAll((els) =>
      els.filter((e) => e.checkVisibility()).map((e) => Number.parseFloat(getComputedStyle(e).fontSize)),
    )
  for (const size of fonts) expect(size, 'iOS zooms in on fields under 16px').toBeGreaterThanOrEqual(16)
  await page.getByRole('button', { name: 'Book' }).click()
  await expect(page.getByRole('heading', { name: 'Booked' })).toBeVisible()
  await noSidewaysScroll(page, 'booked')
  for (const name of ['Reschedule', 'Cancel booking']) {
    const box = await page.getByRole('button', { name }).boundingBox()
    expect(Math.min(box?.width ?? 0, box?.height ?? 0), name).toBeGreaterThanOrEqual(36)
  }
  const ics = await page.getByRole('link', { name: 'Add to calendar' }).boundingBox()
  expect(Math.min(ics?.width ?? 0, ics?.height ?? 0)).toBeGreaterThanOrEqual(36)
})
