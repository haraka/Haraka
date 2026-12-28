import { expect, test } from '@playwright/test'
import { login, reset, watchErrors } from './support.ts'

test('the Calendar screen opens on the fake server, with its one empty calendar', async ({ page, request }) => {
  await reset(request, 60, { calendar: true })
  const errors = watchErrors(page)
  await login(page)
  await page.goto('/webmail/#/calendar/week')
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await expect(page.locator('.cal-item[data-calendar="Calendar"]')).toBeVisible()
  await expect(page.locator('.event-box')).toHaveCount(0)
  expect(errors).toEqual([])
})
