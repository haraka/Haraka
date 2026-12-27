import { suiteTest as test, knownBug, evidence, expect } from './fixtures.ts'
import { ALICE, addMail, loginSuite, openMail, unique, upload } from './suite.ts'

const base = () => process.env.W2_SUITE_URL as string
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n')
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><script>1</script></svg>')

async function withAttachments(subject: string, files: { name: string | null; type: string; body: Buffer }[]) {
  const attachments = []
  for (const f of files)
    attachments.push({
      blobId: await upload(base(), ALICE, f.body, f.type),
      type: f.type,
      name: f.name as string,
      disposition: 'attachment',
    })
  await addMail(base(), ALICE, { subject, attachments })
}

test('WM-ATT-001: the attachment list has a button per file with its name and size', async ({ page, browserName }) => {
  const subject = unique('Attachment list')
  await withAttachments(subject, [
    { name: 'notes.txt', type: 'text/plain', body: Buffer.from('x'.repeat(2048)) },
    { name: 'data.bin', type: 'application/octet-stream', body: Buffer.alloc(3 * 1024 * 1024, 1) },
  ])
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const list = page.locator('.message.expanded').last().getByRole('list', { name: 'Attachments' })
  const buttons = list.getByRole('button')
  await expect(buttons).toHaveCount(2)
  await expect(buttons.nth(0).locator('.att-name')).toHaveText('notes.txt')
  await expect(buttons.nth(0)).toContainText('2.0 KB')
  await expect(buttons.nth(1).locator('.att-name')).toHaveText('data.bin')
  await expect(buttons.nth(1)).toContainText('3.0 MB')
  await expect(buttons.nth(0).locator('svg')).toBeVisible()
  // neither is an image or a PDF: no thumbnail, no Preview
  await expect(list.locator('.thumb')).toHaveCount(0)
  await expect(list.getByText('Preview', { exact: true })).toHaveCount(0)
})

test('WM-ATT-002: clicking an attachment downloads it with its name and its bytes', async ({ page, browserName }) => {
  const subject = unique('Attachment download')
  await withAttachments(subject, [
    { name: 'Quarterly report.txt', type: 'text/plain', body: Buffer.from('q4 numbers\n') },
  ])
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: /Quarterly report\.txt/ }).click()
  const d = await download
  expect(d.suggestedFilename()).toBe('Quarterly report.txt')
  const stream = await d.createReadStream()
  const chunks: Buffer[] = []
  for await (const c of stream) chunks.push(c as Buffer)
  expect(Buffer.concat(chunks).toString()).toBe('q4 numbers\n')
})

test('WM-ATT-003: an image thumbnail opens a lightbox that a click closes; an SVG is never previewed', async ({
  page,
  browserName,
}) => {
  const subject = unique('Attachment lightbox')
  await withAttachments(subject, [
    { name: 'dot.png', type: 'image/png', body: PNG },
    { name: 'drawing.svg', type: 'image/svg+xml', body: SVG },
  ])
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const thumb = page.getByRole('button', { name: 'Preview dot.png' })
  await expect(thumb.locator('img')).toHaveAttribute('alt', 'dot.png')
  await expect(page.getByRole('button', { name: 'Preview drawing.svg' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /drawing\.svg/ })).toBeVisible()
  const lightbox = page.getByRole('dialog', { name: 'dot.png' })
  await thumb.click()
  await expect(lightbox).toBeVisible()
  await expect(lightbox.locator('img')).toHaveAttribute('src', /^blob:/)
  await lightbox.click()
  await expect(lightbox).toHaveCount(0)
})

test('WM-ATT-003: Escape closes the lightbox', async ({ page, browserName }) => {
  knownBug('BUG w2-read-01: the attachment lightbox ignores Escape (a non-modal dialog)')
  const subject = unique('Attachment lightbox escape')
  await withAttachments(subject, [{ name: 'dot.png', type: 'image/png', body: PNG }])
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const lightbox = page.getByRole('dialog', { name: 'dot.png' })
  await page.getByRole('button', { name: 'Preview dot.png' }).click()
  await expect(lightbox).toBeVisible()
  await page.keyboard.press('Escape')
  try {
    await expect(lightbox).toHaveCount(0, { timeout: 2000 })
  } finally {
    await evidence(page, 'w2-read-01')
  }
})

test('WM-ATT-004: Preview beside a PDF opens its blob URL in a new tab', async ({ page, browserName }) => {
  const subject = unique('Attachment pdf')
  await withAttachments(subject, [{ name: 'contract.pdf', type: 'application/pdf', body: PDF }])
  // headless Chromium has no PDF viewer, so the new tab cannot show one: the call that asks for the tab is recorded
  await page.addInitScript(() => {
    const opened: unknown[][] = []
    ;(window as unknown as { opened: unknown[][] }).opened = opened
    const blobs = new Map<string, Blob>()
    ;(window as unknown as { blobs: Map<string, Blob> }).blobs = blobs
    const make = URL.createObjectURL.bind(URL)
    URL.createObjectURL = (o: Blob | MediaSource) => {
      const url = make(o)
      blobs.set(url, o as Blob)
      return url
    }
    window.open = (...args: unknown[]) => {
      opened.push(args)
      return null
    }
  })
  await loginSuite(page, browserName)
  await openMail(page, subject)
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { opened: unknown[][] }).opened.length)).toBe(1)
  const [args] = await page.evaluate(() => (window as unknown as { opened: [string, string, string][] }).opened)
  const [url, target, features] = args as [string, string, string]
  expect(url).toMatch(/^blob:/)
  expect(target).toBe('_blank')
  expect(features).toBe('noopener')
  const pdf = await page.evaluate(async (u) => {
    const blob = (window as unknown as { blobs: Map<string, Blob> }).blobs.get(u) as Blob
    return { type: blob.type, head: await blob.slice(0, 8).text() }
  }, url)
  expect(pdf).toEqual({ type: 'application/pdf', head: '%PDF-1.4' })
})

test('WM-ATT-005: an attachment over 10 MiB has no thumbnail and no Preview, and still downloads', async ({
  page,
  browserName,
}) => {
  const subject = unique('Attachment big')
  const big = Buffer.alloc(10 * 1024 * 1024 + 1024, 7)
  await withAttachments(subject, [
    { name: 'huge.png', type: 'image/png', body: big },
    { name: 'huge.pdf', type: 'application/pdf', body: big },
  ])
  await loginSuite(page, browserName)
  await openMail(page, subject)
  await expect(page.getByRole('button', { name: /huge\.png/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /huge\.pdf/ })).toBeVisible()
  await expect(page.locator('.thumb')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Preview', exact: true })).toHaveCount(0)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: /huge\.png/ }).click()
  const d = await download
  expect(d.suggestedFilename()).toBe('huge.png')
  let size = 0
  for await (const c of await d.createReadStream()) size += (c as Buffer).length
  expect(size).toBe(big.length)
})
