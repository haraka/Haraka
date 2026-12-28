import { expect, test } from '@playwright/test'
import { login } from '../../webmail/support.ts'
import { Finger } from '../../webmail/touch.ts'

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__test/reset', { data: { count: 60 } })).ok()).toBe(true)
})

test('a flick opens the folders however slowly a loaded machine delivers its touches', async ({
  page,
  browserName,
}) => {
  await login(page)
  // each touch move holds the page for 60 ms, as a starved CPU would: the flick lasts 70 ms on the finger's own clock
  await page.evaluate(() =>
    document.addEventListener(
      'touchmove',
      () => {
        for (const start = performance.now(); performance.now() - start < 60; );
      },
      { capture: true, passive: true },
    ),
  )
  await Finger.swipe(page, browserName, { x: 120, y: 420 }, 70, 3, 70, 6)
  await expect(page.locator('.app')).toHaveClass(/nav-open/)
})
