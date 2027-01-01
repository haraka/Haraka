import { expect, type Page, test } from '@playwright/test'
import { login, reset } from './support.ts'

const quota = (page: Page) => page.locator('.sidebar .quota')
const meter = (page: Page) => quota(page).getByRole('meter', { name: 'Storage used' })
const fill = (page: Page) => quota(page).locator('.meter-fill')
const colour = (page: Page) => fill(page).evaluate((el) => getComputedStyle(el).backgroundColor)

test('the meter is a named meter with a value, a text line and a bar that grows with the use', async ({
  request,
  page,
}) => {
  await reset(request, 60, { quotaPercent: 50 })
  await login(page)
  await expect(quota(page)).toHaveClass(/\bok\b/)
  await expect(meter(page)).toHaveAttribute('aria-valuemin', '0')
  const max = Number(await meter(page).getAttribute('aria-valuemax'))
  const now = Number(await meter(page).getAttribute('aria-valuenow'))
  expect(now / max).toBeCloseTo(0.5, 1)
  await expect(meter(page)).toHaveAttribute('aria-valuetext', /^.+ of .+ used$/)
  await expect(quota(page).locator('span.muted')).toHaveText(/^.+ of .+ used$/)
  const box = (await fill(page).boundingBox()) as { width: number }
  const track = (await meter(page).boundingBox()) as { width: number }
  expect(box.width / track.width).toBeCloseTo(0.5, 1)
})

for (const scheme of ['light', 'dark'] as const)
  test(`${scheme}: the bar changes colour from 80 % and again from 95 %, and says so in words`, async ({
    request,
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme })
    const seen: Record<string, string> = {}
    for (const [percent, level, words] of [
      [50, 'ok', null],
      [85, 'warn', 'filling up'],
      [97, 'critical', 'almost full'],
    ] as const) {
      await reset(request, 60, { quotaPercent: percent })
      await login(page)
      await expect(quota(page)).toHaveClass(new RegExp(`\\b${level}\\b`))
      seen[level] = await colour(page)
      if (words !== null) await expect(meter(page)).toHaveAttribute('aria-valuetext', new RegExp(`, ${words}$`))
      else await expect(meter(page)).not.toHaveAttribute('aria-valuetext', /,/)
    }
    expect(new Set(Object.values(seen)).size).toBe(3)
  })

test('an account without a limit has no meter at all', async ({ request, page }) => {
  await reset(request, 60, { quotaPercent: false })
  await login(page)
  await expect(quota(page)).toHaveCount(0)
})

test('a full mailbox reads as full', async ({ request, page }) => {
  await reset(request, 60, { quotaPercent: 100 })
  await login(page)
  await expect(meter(page)).toHaveAttribute('aria-valuetext', /, full$/)
  await expect(quota(page)).toHaveClass(/\bcritical\b/)
})
