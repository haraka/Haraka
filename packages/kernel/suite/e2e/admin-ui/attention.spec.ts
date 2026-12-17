import { expect, type Locator, type Page, test } from '@playwright/test'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { sendMail } from '../../test/admin-ui/support/smtp.ts'
import { newUser, OPERATOR, operatorApi, signIn, unique, watchErrors } from './support.ts'

const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1280, height: 800 }

/** `ATTENTION_SHOTS=<dir>` writes the screenshots there. */
const shot = async (page: Page, name: string) => {
  if (process.env.ATTENTION_SHOTS) await page.screenshot({ path: `${process.env.ATTENTION_SHOTS}/${name}.png` })
}

const POSTERS = [
  {
    name: 'Maximilian Alexander von Hohenberg-Lichtenstein',
    subject: 'Re: Proposal for the 2027 regional meetup schedule, venues and catering budget',
  },
  {
    name: 'Dr. Annabelle Fitzgerald-Okonkwo',
    subject: 'Urgent: updated volunteer rota for the Saturday morning registration desk (please read)',
  },
  { name: 'Jürgen Weißenbach', subject: 'Photos from last week' },
  {
    name: 'Priya Ramachandran Subramaniam',
    subject: 'Question about the membership renewal form, the payment link returns an error on my phone',
  },
  {
    name: 'Customer Support Notifications Team',
    subject: 'Your ticket #48213 has been updated: “Cannot unsubscribe from the weekly digest”',
  },
]

const made: string[] = []

// the other specs count the held posts of the whole server
test.afterEach(async () => {
  const { directory, lists } = await operatorApi()
  for (const id of made.splice(0)) {
    await lists.remove(id)
    await directory.deletePrincipal(id)
  }
})

const LONGEST = POSTERS[0] as (typeof POSTERS)[number]

/** A moderated list holding a post from each of the first `posts` posters. */
async function heldList(prefix: string, displayName: string, posts: number) {
  const { directory, lists, todo } = await operatorApi()
  const name = `${unique(prefix)}@admin.test`
  const list = await directory.createPrincipal({ kind: 'list', name, emails: [name], displayName })
  made.push(list.id)
  await lists.put(list.id, { post: 'moderated' })
  for (const p of POSTERS.slice(0, posts)) {
    const writer = await newUser('poster')
    await sendMail({
      port: Number(process.env.ADMIN_E2E_SUBMISSION),
      from: writer.name,
      to: [name],
      auth: { username: writer.name, password: writer.password },
      data: [`From: ${p.name} <${writer.name}>`, `To: ${name}`, `Subject: ${p.subject}`, '', 'Hello.', '.'].join(
        '\r\n',
      ),
    })
  }
  // delivery from the queue is asynchronous
  await expect
    .poll(async () => (await todo.counts()).heldLists.find((l) => l.list === list.id)?.held, { timeout: 20_000 })
    .toBe(posts)
  return { id: list.id, name, posts }
}

/** Nothing scrolls sideways, and each control is on screen and big enough to tap. */
async function fitsPhone(page: Page, controls: readonly Locator[]) {
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(sideways).toBe(0)
  for (const control of controls) {
    await control.scrollIntoViewIfNeeded()
    await expect(control).toBeInViewport({ ratio: 1 })
    expect((await control.boundingBox())?.height).toBeGreaterThanOrEqual(44)
  }
}

const banner = (page: Page) => page.getByRole('region', { name: 'Needs attention' })
const queueCards = (page: Page) => page.getByRole('list', { name: 'Held posts' })

test('the dashboard has a row for each list with held posts, each opening its moderation queue', async ({ page }) => {
  const errors = watchErrors(page)
  const announce = await heldList('announce', 'Announcements', 2)
  const dev = await heldList('dev', 'Developers', 1)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const row = (l: { name: string; posts: number }) =>
    banner(page).getByRole('link', { name: `${l.name}: ${l.posts} held for moderation` })
  for (const [size, viewport] of [
    ['desktop', DESKTOP],
    ['phone', PHONE],
  ] as const) {
    await page.setViewportSize(viewport)
    await page.goto('/admin/#/dashboard')
    await expect(row(announce)).toHaveAttribute('href', formatRoute({ view: 'groups', id: announce.id, sub: 'held' }))
    await expect(row(dev)).toHaveAttribute('href', formatRoute({ view: 'groups', id: dev.id, sub: 'held' }))
    await fitsPhone(page, size === 'phone' ? [row(announce), row(dev)] : [])
    await shot(page, `dashboard-${size}`)
  }
  await row(announce).click()
  await expect(queueCards(page).getByRole('listitem')).toHaveCount(2)
  await expect(queueCards(page)).toBeInViewport()
  expect(errors).toEqual([])
})

test('no banner while nothing waits', async ({ page }) => {
  await page.route('**/api/v1/todo', (route) =>
    route.fulfill({
      json: { lists: 0, heldLists: [], dns: 0, certificates: 0, blocklists: 0, password: 0, total: 0 },
    }),
  )
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Server summary' })).toBeVisible()
  await expect(banner(page)).toHaveCount(0)
})

test('on a phone the red count on the list row and the link at the top of its page lead to its queue, a card per post', async ({
  page,
}) => {
  const errors = watchErrors(page)
  const list = await heldList('community', 'Community', 5)
  await page.setViewportSize(PHONE)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/groups')
  const count = page
    .getByRole('table', { name: 'Groups and lists' })
    .getByRole('link', { name: '5 held posts to decide' })
  await count.scrollIntoViewIfNeeded()
  await expect(count).toBeInViewport({ ratio: 1 })
  await expect(count).toHaveAttribute('href', formatRoute({ view: 'groups', id: list.id, sub: 'held' }))
  await shot(page, 'groups-phone')

  await page.getByRole('link', { name: list.name }).click()
  const held = page.getByRole('link', { name: '5 held for moderation' })
  await expect(held).toBeInViewport({ ratio: 1 })
  await shot(page, 'list-phone')
  await held.click()
  const cards = queueCards(page).getByRole('listitem')
  await expect(cards).toHaveCount(5)
  // scrolled down to the queue
  await expect(held).not.toBeInViewport()
  await expect(queueCards(page)).toBeInViewport()
  await expect(page.getByRole('table', { name: 'Held posts' })).toBeHidden()
  await shot(page, 'queue-phone')
  const first = cards.filter({ hasText: LONGEST.subject })
  await expect(first).toContainText(LONGEST.name)
  await fitsPhone(page, [
    first.getByRole('button', { name: 'Approve' }),
    first.getByRole('button', { name: 'Reject' }),
    first.getByRole('link', { name: LONGEST.subject }),
  ])
  await first.getByRole('button', { name: 'Reject' }).click()
  await expect(cards).toHaveCount(4)
  await expect(page.getByRole('link', { name: '4 held for moderation' })).toBeVisible()
  expect(errors).toEqual([])
})

test('on a desktop the queue is a table: the subject gets the room, a long From is cut with the whole of it in its title', async ({
  page,
}) => {
  const list = await heldList('board', 'Board', 5)
  await page.setViewportSize(DESKTOP)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/${formatRoute({ view: 'groups', id: list.id })}`)
  const held = page.getByRole('link', { name: '5 held for moderation' })
  await expect(held).toBeInViewport()
  await shot(page, 'list-desktop')
  await held.click()
  const table = page.getByRole('table', { name: 'Held posts' })
  await expect(table.locator('tbody tr')).toHaveCount(5)
  await expect(table).toBeInViewport()
  await expect(queueCards(page)).toBeHidden()
  const from = table.getByRole('row', { name: LONGEST.subject }).getByRole('rowheader')
  await expect(from).toHaveAttribute('title', new RegExp(`^${LONGEST.name} <poster`))
  expect(await from.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true)
  const width = async (n: number) => (await table.locator('thead th').nth(n).boundingBox())?.width ?? 0
  expect(await width(1)).toBeGreaterThan(await width(0))
  await shot(page, 'queue-desktop')
  await page.goto('/admin/#/groups')
  await shot(page, 'groups-desktop')
})
