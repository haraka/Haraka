import { expect, type APIRequestContext, type Page, test } from '@playwright/test'
import { login, reset, rows, serverState } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const LINES = 'A line of the message that is long enough to wrap on a phone and fill the card.\n'.repeat(30)

/** One conversation of `count` messages, oldest first; the first `read` of them arrive read. */
async function conversation(
  request: APIRequestContext,
  subject: string,
  { count, read, day = 1, text = LINES }: { count: number; read: number; day?: number; text?: string },
): Promise<void> {
  const base = Date.parse(`2026-12-0${day}T09:00:00Z`)
  let root: string | undefined
  for (let i = 0; i < count; i++) {
    const res = await request.post('/__test/deliver', {
      data: {
        subject,
        text: `Message ${i + 1}\n${text}`,
        read: i < read,
        at: new Date(base + i * 60_000).toISOString(),
        inReplyTo: root,
      },
    })
    expect(res.ok()).toBe(true)
    root ??= (await serverState(request)).emails.find((e) => e.subject === subject)?.messageId
  }
}

interface Placement {
  scrollTop: number
  cardTop: number
  barBottom: number
}

const placement = (page: Page, n: number): Promise<Placement> =>
  page.evaluate((i) => {
    const pane = document.querySelector('.reader-col') as HTMLElement
    const bar = document.querySelector('.reader-bar') as HTMLElement
    const card = document.querySelectorAll('.reader .message')[i] as HTMLElement
    return {
      scrollTop: pane.scrollTop,
      cardTop: card.getBoundingClientRect().top,
      barBottom: bar.getBoundingClientRect().bottom,
    }
  }, n)

/** The card starts below the toolbar, within one card margin of it. */
async function expectBelowToolbar(page: Page, n: number): Promise<void> {
  await expect
    .poll(async () => {
      const p = await placement(page, n)
      return p.scrollTop > 0 && p.cardTop >= p.barBottom && p.cardTop - p.barBottom < 24
    })
    .toBe(true)
}

const openRow = async (page: Page, subject: string): Promise<void> => {
  const row = rows(page).filter({ hasText: subject }).first()
  await row.click()
  await expect(page.locator('.thread-subject')).toHaveText(subject)
  await expect(row).not.toHaveClass(/unread/)
}

const scrollTop = (page: Page): Promise<number> =>
  page.evaluate(() => (document.querySelector('.reader-col') as HTMLElement).scrollTop)

test('a long conversation opens at its first new message, below the toolbar', async ({ page, request }) => {
  await conversation(request, 'Alpha thread', { count: 12, read: 8 })
  await login(page)
  await openRow(page, 'Alpha thread')
  await expect(page.locator('.reader .message')).toHaveCount(12)
  await expectBelowToolbar(page, 8)
  await expect(page.locator('.reader .message').nth(8)).toHaveClass(/expanded/)
  await expect(page.locator('.reader .message').nth(7)).not.toHaveClass(/expanded/)
})

test('the position holds while the thread settles, and when a card is toggled or mail arrives', async ({
  page,
  request,
}) => {
  await conversation(request, 'Alpha thread', { count: 12, read: 8 })
  await login(page)
  await openRow(page, 'Alpha thread')
  await expectBelowToolbar(page, 8)
  const before = await placement(page, 8)
  await page.waitForTimeout(1000)
  expect(await placement(page, 8)).toEqual(before)

  const moved = before.scrollTop + 300
  await page.evaluate((top) => document.querySelector('.reader-col')?.scrollTo({ top, behavior: 'instant' }), moved)
  const head = page.locator('.reader .message').nth(9).locator('.message-head')
  await head.evaluate((el) => (el as HTMLElement).click())
  await expect(head).toHaveAttribute('aria-expanded', 'false')
  await head.evaluate((el) => (el as HTMLElement).click())
  await expect(head).toHaveAttribute('aria-expanded', 'true')
  expect(await scrollTop(page)).toBe(moved)

  const root = (await serverState(request)).emails.find((e) => e.subject === 'Alpha thread')?.messageId
  await request.post('/__test/deliver', { data: { subject: 'Alpha thread', inReplyTo: root, text: 'Late reply' } })
  await expect(page.locator('.reader .message')).toHaveCount(13)
  // the toolbar can change height with the arrival (Mark read/unread), and scroll anchoring then moves scrollTop
  expect((await placement(page, 8)).cardTop).toBe(before.cardTop - 300)
})

test('a long conversation that is all read opens at its last message', async ({ page, request }) => {
  await conversation(request, 'Beta all read', { count: 12, read: 12 })
  await login(page)
  await openRow(page, 'Beta all read')
  await expectBelowToolbar(page, 11)
})

test('a short conversation stays at the top', async ({ page, request }) => {
  await conversation(request, 'Brief note', { count: 3, read: 1, text: 'Hi' })
  await login(page)
  await openRow(page, 'Brief note')
  await expect(page.locator('.reader .message.expanded')).toHaveCount(2)
  expect(await scrollTop(page)).toBe(0)
})

test('a conversation opened after a scrolled one starts at the top, or at the last message when it was read', async ({
  page,
  request,
}) => {
  await conversation(request, 'Alpha thread', { count: 12, read: 3 })
  await conversation(request, 'Brief note', { count: 2, read: 0, day: 2, text: 'Hi' })
  await login(page)
  await openRow(page, 'Alpha thread')
  await expectBelowToolbar(page, 3)

  await page.locator('.nav-up').click()
  await expect(page.locator('.thread-subject')).toHaveText('Brief note')
  await expect(page.locator('.reader .message')).toHaveCount(2)
  await expect.poll(() => scrollTop(page)).toBe(0)

  // read by the first visit
  await page.locator('.nav-down').click()
  await expect(page.locator('.thread-subject')).toHaveText('Alpha thread')
  await expect(page.locator('.reader .message')).toHaveCount(12)
  await expectBelowToolbar(page, 11)
})

test('no frame shows the conversation at the top before it moves to the first new message', async ({
  page,
  request,
}) => {
  await conversation(request, 'Alpha thread', { count: 12, read: 8 })
  await login(page)
  await page.evaluate(() => {
    const frames: number[] = []
    Object.assign(window, { frames })
    const tick = (): void => {
      const cards = document.querySelectorAll('.reader .message').length
      const pane = document.querySelector('.reader-col') as HTMLElement
      if (cards > 1) frames.push(pane.scrollTop)
      requestAnimationFrame(tick)
    }
    tick()
  })
  await openRow(page, 'Alpha thread')
  await expectBelowToolbar(page, 8)
  const frames = await page.evaluate(() => (window as unknown as { frames: number[] }).frames)
  expect(frames.length).toBeGreaterThan(0)
  expect(frames.filter((top) => top === 0)).toEqual([])
})
