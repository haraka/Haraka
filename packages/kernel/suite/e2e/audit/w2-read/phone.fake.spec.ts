import { fakeTest as test, expect } from './fixtures.ts'
import { fitsPhone } from '../../webmail/phone.ts'
import { login, reset, rows } from '../../webmail/support.ts'

test.beforeEach(async ({ request }) => reset(request))

test('WM-RDR-001 and WM-RDR-003: on a phone a conversation takes the screen; Back returns to the list and the position pill shows n of N', async ({
  page,
}, info) => {
  await login(page)
  await rows(page).nth(1).click()
  await expect(page.locator('.list')).toBeHidden()
  const bar = page.getByRole('toolbar', { name: 'Conversation actions' })
  await expect(bar).toContainText(/2 of \d+/)
  await fitsPhone(page, info, 'reader', [bar.getByRole('button', { name: 'Back' })])
  await bar.getByRole('button', { name: 'Back' }).click()
  await expect(page.locator('.list')).toBeVisible()
})

test('WM-RDR-014: an HTML message fits the phone width and stays sandboxed', async ({ page, request }) => {
  const wide =
    '<table width="900"><tr><td>wide table</td></tr></table><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" width="1200" height="10">'
  await request.post('/__test/deliver', {
    data: { subject: 'Wide HTML', html: wide, fromEmail: 'w@example.net', read: true },
  })
  await login(page)
  await rows(page).filter({ hasText: 'Wide HTML' }).first().click()
  const frame = page.locator('.html-body iframe')
  expect((await frame.getAttribute('sandbox')) ?? '').not.toContain('allow-scripts')
  await expect(page.frameLocator('.html-body iframe').getByText('wide table')).toBeVisible()
  const { page: docWidth, view } = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: innerWidth,
  }))
  expect(docWidth).toBeLessThanOrEqual(view)
})

test('WM-CMP-001 and WM-CMP-008 and WM-CMP-012: compose on a phone: full screen, attach, and the Plain and Rich toggle', async ({
  page,
}, info) => {
  await login(page)
  await page.locator('.top-compose').click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose).toBeVisible()
  await compose
    .locator('input[type=file]')
    .setInputFiles({ name: 'phone.txt', mimeType: 'text/plain', buffer: Buffer.from('from a phone') })
  await expect(compose.locator('.att-name')).toHaveText('phone.txt')
  await compose.getByRole('button', { name: 'Rich text' }).scrollIntoViewIfNeeded()
  await compose.getByRole('button', { name: 'Rich text' }).click()
  await expect(compose.getByRole('textbox', { name: 'Message' })).toBeVisible()
  await expect(compose.getByRole('toolbar', { name: 'Formatting' })).toBeVisible()
  await fitsPhone(page, info, 'compose-rich', [compose.getByRole('button', { name: 'Close' })])
  await compose.getByRole('button', { name: 'Plain text' }).click()
  await expect(compose.getByLabel('Message')).toBeVisible()
})

test('WM-APR-001 and WM-APR-021: the Appearance and Remote images tabs fit a phone', async ({ page }, info) => {
  await login(page)
  for (const [hash, name] of [
    ['#/settings/appearance', 'Light'],
    ['#/settings/images', 'Ask'],
  ] as const) {
    await page.goto(`/webmail/${hash}`)
    await expect(page.getByRole('radio', { name, exact: true })).toBeVisible()
    const box = await page.locator('label.check').filter({ hasText: name }).boundingBox()
    console.log('LABELBOX', hash, JSON.stringify(box))
    await fitsPhone(page, info, hash.slice(11), [])
  }
})

test('WM-IMG-003 and WM-IMG-017: the blocked-images bar fits a phone and offers both buttons', async ({
  page,
  request,
  baseURL,
}) => {
  const html = `<p>Phone images</p><img alt="banner" src="${baseURL}/__test/pixel.png">`
  await request.post('/__test/deliver', {
    data: {
      subject: 'Phone images',
      html,
      fromEmail: 'news@shop.example',
      authResults: [' mail.example; dmarc=pass header.from=shop.example'],
    },
  })
  await login(page)
  await rows(page).filter({ hasText: 'Phone images' }).first().click()
  const bar = page.locator('.remote-bar')
  await expect(bar.getByRole('button', { name: 'Load images' })).toBeVisible()
  await expect(bar.getByRole('button', { name: 'Always load from news@shop.example' })).toBeVisible()
  const box = await bar.boundingBox()
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0)
})
