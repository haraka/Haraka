import { reset } from '../../webmail/support.ts'
import { deliver } from './helpers.ts'
import { expect, fakeLogin, listRows, test } from './kit.ts'
import { useFakeHandle } from './stream.ts'

const server = useFakeHandle()

test.beforeEach(({ request }) => reset(request))

test('WM-LST-016: when the push stream comes back the list resyncs: mail that arrived during the outage appears', async ({
  page,
  request,
  problems,
}) => {
  problems.allow.push(/eventsource/)
  await fakeLogin(page)
  await expect.poll(() => server.fake().openStreams).toBe(1)

  let reachable = false
  await page.route('**/jmap/eventsource*', (route) => (reachable ? route.continue() : route.abort()))
  const refused = page.waitForEvent('requestfailed', (r) => r.url().includes('/jmap/eventsource'))
  server.fake().close()
  await refused
  await expect.poll(() => server.fake().openStreams).toBe(0)

  await deliver(request, { subject: 'Arrived during the outage', from: 'Nina Push' })
  await expect(listRows(page).first().locator('.subject')).not.toHaveText('Arrived during the outage')
  const inbox = page.locator('[data-role=inbox] .count')
  const unreadBefore = Number(await inbox.textContent())

  reachable = true
  await expect(listRows(page).first().locator('.subject')).toHaveText('Arrived during the outage')
  await expect(listRows(page).first()).toHaveClass(/unread/)
  await expect(inbox).toHaveText(String(unreadBefore + 1))
  await expect.poll(() => server.fake().openStreams).toBe(1)
})
