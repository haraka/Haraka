import {
  destroyPage,
  expect,
  Jmap,
  makePage,
  newUser,
  type PageInput,
  updatePage,
  test,
  unusedSlug,
  visitorApi,
  visitorPage,
  bookOrigin,
} from '../w4-book/support.ts'

test.use({ serviceWorkers: 'block' })

const VISITOR = { timezoneId: 'Europe/London', locale: 'en-US' } as const

async function owner(more: Partial<PageInput> = {}) {
  const user = await newUser('g3b')
  const jmap = new Jmap(user)
  const slug = unusedSlug('g3b')
  const id = await makePage(jmap, { slug, title: 'Follow-up page', shownAs: 'Olga Owner', ...more })
  return { user, jmap, slug, id }
}

test("Part B 8: the visitor cannot page past the page's days-ahead horizon", async ({ browser, watch }) => {
  const { slug } = await owner({ maxDaysAhead: 9 })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(`${bookOrigin()}/book/${slug}`)
  const later = v.getByRole('button', { name: /Later/ })
  await expect(v.locator('.book-times button').first()).toBeVisible()
  // 9 days from today is within the second week from today, the third week starts 14 days out
  await later.click()
  await expect(v.locator('.book-week h2')).toBeVisible()
  await expect(later).toBeDisabled()
})

test('Part B 18: a booking deleted between the page and its details reads "This booking no longer exists."', async ({
  browser,
  watch,
}) => {
  const { slug } = await owner()
  const api = visitorApi((await browser.newContext()).request, slug)
  const first = (await api.slots()).slots[0]?.start as string
  const booked = await api.book(first, 'Gone Visitor', 'gone@remote.test')
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  watch.allow(/404/)
  await v.route('**/info', async (route) => {
    expect((await api.cancel(booked.token)).status()).toBe(200)
    await route.fallback()
  })
  await v.goto(`${bookOrigin()}/book/${slug}/b/${booked.token}`)
  await expect(v.getByRole('status')).toHaveText('This booking no longer exists.')
  await expect(v.getByRole('button', { name: /Later/ })).toHaveCount(0)
})

test('Part B 7: the link of a booking still works after its page gets a new address, and after the page is deleted', async ({
  browser,
  watch,
}) => {
  const { jmap, slug, id } = await owner()
  const api = visitorApi((await browser.newContext()).request, slug)
  const first = (await api.slots()).slots[0]?.start as string
  const booked = await api.book(first, 'Kept Visitor', 'kept@remote.test')
  await updatePage(jmap, id, { slug: `${slug}-new` })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(`${bookOrigin()}/book/${slug}/b/${booked.token}`)
  await expect(v.getByRole('heading', { name: 'Booked' })).toBeVisible()
  await expect(v.getByRole('button', { name: 'Cancel booking' })).toBeVisible()
  // the old address is no page: it offers no times
  watch.allow(/404/)
  expect((await visitorApi(v.request, slug).page()).status()).toBe(404)
  await destroyPage(jmap, id)
  await v.reload()
  await expect(v.getByRole('heading', { name: 'Booked' })).toBeVisible()
  v.once('dialog', (d) => void d.accept())
  await v.getByRole('button', { name: 'Cancel booking' }).click()
  await expect(v.getByRole('heading', { name: 'Cancelled' })).toBeVisible()
  await expect.poll(async () => (await jmap.eventsTitled('Kept Visitor')).length).toBe(0)
})
