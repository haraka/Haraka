import { expect, type Frame, test } from '@playwright/test'

const POST = '/lists/team@example.com/archive/msg/h1@example.com'

test('with scripts, an HTML post shows sanitised in a sandboxed frame: no script, no remote image', async ({
  page,
}) => {
  const remote: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('tracker.example')) remote.push(r.url())
  })
  const errors: string[] = []
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.goto(POST)
  const frame = page.locator('div.post iframe.html')
  await expect(frame).toBeVisible()
  expect(await frame.getAttribute('sandbox')).toBe('allow-same-origin allow-popups allow-popups-to-escape-sandbox')
  const body = page.frameLocator('div.post iframe.html')
  await expect(body.locator('b')).toHaveText('Rich')
  await expect(body.locator('a')).toHaveText('ev…@example.com')
  await expect(body.locator('a')).toHaveAttribute('href', 'mailto:ev…@example.com')
  expect(await body.locator('script').count()).toBe(0)
  await expect(body.locator('img')).not.toHaveAttribute('src', /.+/)
  await expect(page.locator('div.post .text')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined()
  expect(remote).toEqual([])
  expect(errors).toEqual([])
})

for (const [post, last] of [
  ['h1', 'b'],
  ['h2', 'p:last-child'],
] as const) {
  test(`the ${post} frame fits its content: no scroll bar of its own, no empty space`, async ({ page }) => {
    await page.goto(`/lists/team@example.com/archive/msg/${post}@example.com`)
    const frame = page.locator('div.post iframe.html')
    await expect(page.frameLocator('div.post iframe.html').locator(last)).toBeVisible()
    const inner = (await (await frame.elementHandle())?.contentFrame()) as Frame
    await expect
      .poll(() =>
        inner.evaluate(() => {
          const content = document.documentElement.getBoundingClientRect().height
          return [document.documentElement.scrollHeight <= innerHeight, innerHeight - content < 4]
        }),
      )
      .toEqual([true, true])
  })
}

test.describe('without scripts', () => {
  test.use({ javaScriptEnabled: false })

  test('an HTML post shows its text version', async ({ page }) => {
    await page.goto(POST)
    await expect(page.locator('div.post .text')).toHaveText('Plain version, write to ev…@example.com')
    await expect(page.locator('iframe')).toHaveCount(0)
  })
})
