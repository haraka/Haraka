import { expect, type Locator, type Page, test } from '@playwright/test'
import type { MailingListSettings } from '../../../src/admin-ui/lists.ts'
import { sendMail } from '../../../test/admin-ui/support/smtp.ts'
import { arrived, clientsAt, queuedFrom } from './lists-support.ts'
import {
  Mailbox,
  nav,
  OPERATOR,
  operatorApi,
  type Person,
  person,
  post,
  signIn,
  TENANT,
  TENANT_ADMIN,
  unique,
  url,
  watchErrors,
} from './support.ts'
import { startA3Suite } from './server.ts'

const mx = () => Number(process.env.ADMIN_E2E_MX)
const toast = (page: Page, text: string | RegExp) => page.getByRole('status').filter({ hasText: text })
const card = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const listPage = (page: Page, id: string) => page.goto(`/admin/#/groups/${encodeURIComponent(id)}`)
const asOperator = (page: Page) => signIn(page, OPERATOR.username, OPERATOR.password)

interface Made {
  readonly id: string
  readonly name: string
}

const cleanup: (() => Promise<void>)[] = []
test.afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo().catch(() => undefined)
})

/** A distribution list (a mailing list too, when `settings` is given) whose members are `members`; removed after the test. */
async function makeList(
  o: {
    members?: readonly Person[]
    settings?: Partial<MailingListSettings>
    displayName?: string
    tenant?: string
  } = {},
): Promise<Made> {
  const { directory, lists } = await operatorApi()
  const name = `${unique('ml')}@admin.test`
  const list = await directory.createPrincipal({
    kind: 'list',
    name,
    emails: [name],
    displayName: o.displayName ?? 'Test list',
    members: (o.members ?? []).map((m) => m.id),
    ...(o.tenant ? { tenant: o.tenant } : {}),
  })
  cleanup.push(async () => {
    await lists.remove(list.id).catch(() => undefined)
    await directory.deletePrincipal(list.id)
  })
  if (o.settings) await lists.put(list.id, o.settings)
  return { id: list.id, name }
}

const heldCount = async (id: string) => (await (await operatorApi()).lists.list(id)).held.length

test.describe('AD-ML-001 mailing list on and off', () => {
  test('AD-ML-001: a plain list becomes a mailing list and goes back, dropping its subscribers and held posts', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { lists, todo } = await operatorApi()
    const member = await person('member')
    const writer = await person('writer')
    const list = await makeList({ members: [member] })
    await asOperator(page)
    await listPage(page, list.id)

    await expect(card(page, 'Mailing list')).toContainText('Posts to this list go to its members as they are.')
    await expect(card(page, 'Subscribers')).toHaveCount(0)
    await card(page, 'Mailing list').getByRole('button', { name: 'Make it a mailing list' }).click()
    await expect(toast(page, 'Mailing list on')).toBeVisible()
    for (const name of ['Held for moderation', 'Subscribers', 'Mailing list settings', 'Stop being a mailing list'])
      await expect(card(page, name)).toBeVisible()
    await expect(card(page, 'Mailing list')).toHaveCount(0)
    expect((await lists.list(list.id)).settings).toMatchObject({
      post: 'members',
      subscription: 'open',
      archive: false,
    })

    await card(page, 'Subscribers').getByLabel('Address').fill('reader@else.test')
    await card(page, 'Subscribers').getByRole('button', { name: 'Subscribe' }).click()
    await expect(toast(page, 'Subscribed reader@else.test')).toBeVisible()
    await lists.put(list.id, { post: 'moderated' })
    await post(writer, [list.name], 'held before off')
    await expect.poll(() => heldCount(list.id), { timeout: 20_000 }).toBe(1)
    await page.reload()
    await expect(card(page, 'Held for moderation').locator('tbody tr')).toHaveCount(1)
    expect((await lists.list(list.id)).subscribers.map((s) => s.address)).toEqual(['reader@else.test'])

    const stop = card(page, 'Stop being a mailing list')
    await stop.getByRole('button', { name: 'Back to a plain list' }).click()
    await expect(stop).toContainText(
      'Drop the subscribers and held posts, and deliver posts to the members as they are?',
    )
    await stop.getByRole('button', { name: 'Cancel' }).click()
    await expect(stop.getByRole('button', { name: 'Back to a plain list' })).toBeVisible()
    await expect(toast(page, 'Mailing list off')).toHaveCount(0)
    await stop.getByRole('button', { name: 'Back to a plain list' }).click()
    await stop.getByRole('button', { name: 'Confirm' }).click()
    await expect(toast(page, 'Mailing list off')).toBeVisible()
    for (const name of ['Held for moderation', 'Subscribers', 'Mailing list settings', 'Stop being a mailing list'])
      await expect(card(page, name)).toHaveCount(0)
    await expect(card(page, 'Mailing list').getByRole('button', { name: 'Make it a mailing list' })).toBeVisible()
    await expect(lists.list(list.id)).rejects.toThrow()
    expect((await todo.counts()).heldLists.map((l) => l.list)).not.toContain(list.id)

    // a plain list delivers posts to the members as they are
    await post(writer, [list.name], 'plain after off')
    const copy = await arrived(new Mailbox(member), 'plain after off', ['List-Id', 'List-Unsubscribe', 'Reply-To'])
    expect(copy.raw).toEqual({ 'List-Id': null, 'List-Unsubscribe': null, 'Reply-To': null })
    expect(await new Mailbox(member).subjects()).not.toContain('held before off')

    // the dropped subscribers and held posts do not come back
    await card(page, 'Mailing list').getByRole('button', { name: 'Make it a mailing list' }).click()
    await expect(toast(page, 'Mailing list on').first()).toBeVisible()
    await expect(card(page, 'Held for moderation')).toContainText('No held posts.')
    await expect(card(page, 'Subscribers').getByRole('table')).toHaveCount(0)
    const again = await lists.list(list.id)
    expect(again.subscribers).toEqual([])
    expect(again.held).toEqual([])
    expect(again.settings.post).toBe('members')
    expect(errors).toEqual([])
  })

  test('AD-ML-001: a tenant admin has no mailing-list card and the lists API refuses it', async ({ page }) => {
    const errors = watchErrors(page)
    const { lists } = await operatorApi()
    const list = await makeList({ tenant: TENANT.id, settings: {} })
    await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
    await listPage(page, list.id)
    await expect(page.getByRole('heading', { level: 1 })).toContainText(list.name)
    for (const name of ['Mailing list', 'Subscribers', 'Mailing list settings', 'Held for moderation'])
      await expect(card(page, name)).toHaveCount(0)
    const boss = await operatorApi(TENANT_ADMIN)
    await expect(boss.lists.list(list.id)).rejects.toMatchObject({ status: 403 })
    await expect(lists.list(list.id)).resolves.toBeDefined()
    expect(errors).toEqual([])
  })

  test('AD-ML-001: without the lists service the card says so and offers nothing', async ({ browser }) => {
    const bare = await startA3Suite({ without: ['lists'] })
    const context = await browser.newContext({
      baseURL: bare.url,
      locale: 'en-US',
      viewport: { width: 1300, height: 900 },
    })
    try {
      const page = await context.newPage()
      const errors = watchErrors(page)
      const { directory } = await clientsAt(bare.url)
      const name = `${unique('bare')}@admin.test`
      const list = await directory.createPrincipal({ kind: 'list', name, emails: [name], displayName: 'Bare' })
      await asOperator(page)
      await listPage(page, list.id)
      await expect(card(page, 'Mailing list')).toContainText('Mailing lists need the lists service in config/services.')
      await expect(page.getByRole('button', { name: 'Make it a mailing list' })).toHaveCount(0)
      await expect(card(page, 'Subscribers')).toHaveCount(0)
      expect(errors).toEqual([])
    } finally {
      await context.close()
      await bare.close()
    }
  })
})

const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1300, height: 900 }
const banner = (page: Page) => page.getByRole('region', { name: 'Needs attention' })
/** The navigation's count of held posts (n = 0: no count); on a phone the menu is opened first. */
async function expectHeldTotal(page: Page, n: number) {
  const menu = page.getByRole('button', { name: 'Menu' })
  if ((await menu.isVisible()) && (await menu.getAttribute('aria-expanded')) !== 'true') await menu.click()
  const badge = nav(page).getByRole('img', { name: /held posts? to decide/ })
  if (n === 0) await expect(badge).toHaveCount(0)
  else await expect(badge).toHaveAccessibleName(`${n} held post${n === 1 ? '' : 's'} to decide`)
}

/** A moderated list whose member and subscriber are real accounts, and a writer who is neither. */
async function moderated() {
  const { lists } = await operatorApi()
  const member = await person('member')
  const subscriber = await person('subscriber')
  const writer = await person('writer')
  const list = await makeList({ members: [member], settings: { post: 'moderated' } })
  await lists.setSubscriber(list.id, subscriber.name, 'active')
  return { list, member, subscriber, writer }
}

async function held(id: string, n: number) {
  await expect.poll(() => heldCount(id), { timeout: 20_000 }).toBe(n)
}

for (const [mode, viewport] of [
  ['table', DESKTOP],
  ['phone cards', PHONE],
] as const) {
  test(`AD-ML-003 (${mode}): Reject discards the post, Approve sends it to the members and subscribers; counts follow`, async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { todo } = await operatorApi()
    const base = (await todo.counts()).lists
    const { list, member, subscriber, writer } = await moderated()
    await post(writer, [list.name], `reject me ${mode}`)
    await held(list.id, 1)
    await post(writer, [list.name], `approve me ${mode}`)
    await held(list.id, 2)

    await page.setViewportSize(viewport)
    await asOperator(page)
    await expectHeldTotal(page, base + 2)
    await page.goto('/admin/#/dashboard')
    await expect(banner(page).getByRole('link', { name: `${list.name}: 2 held for moderation` })).toBeVisible()
    await listPage(page, list.id)
    const rows =
      mode === 'table'
        ? card(page, 'Held for moderation').getByRole('table', { name: 'Held posts' }).locator('tbody tr')
        : page.getByRole('list', { name: 'Held posts' }).getByRole('listitem')
    await expect(rows).toHaveCount(2)

    await rows
      .filter({ hasText: `reject me ${mode}` })
      .getByRole('button', { name: 'Reject' })
      .click()
    await expect(toast(page, 'Rejected')).toBeVisible()
    await expect(rows).toHaveCount(1)
    await expect(rows).not.toContainText('reject me')
    await expectHeldTotal(page, base + 1)
    expect(await heldCount(list.id)).toBe(1)
    await page.goto('/admin/#/dashboard')
    await expect(banner(page).getByRole('link', { name: `${list.name}: 1 held for moderation` })).toBeVisible()
    await listPage(page, list.id)

    await rows
      .filter({ hasText: `approve me ${mode}` })
      .getByRole('button', { name: 'Approve' })
      .click()
    await expect(toast(page, 'Approved')).toBeVisible()
    await expect(card(page, 'Held for moderation')).toContainText('No held posts.')
    expect(await heldCount(list.id)).toBe(0)
    await expectHeldTotal(page, base)
    await page.goto('/admin/#/dashboard')
    await expect(banner(page).getByRole('link', { name: new RegExp(`${list.name}: `) })).toHaveCount(0)

    for (const reader of [member, subscriber]) {
      const copy = await arrived(new Mailbox(reader), `approve me ${mode}`, ['List-Id'])
      expect(copy.raw['List-Id']).toContain(list.name.split('@')[0])
      expect(copy.text).toContain('Hello.')
      expect(await new Mailbox(reader).subjects()).not.toContain(`reject me ${mode}`)
    }
    expect(await new Mailbox(writer).subjects()).not.toContain(`approve me ${mode}`)
    expect(errors).toEqual([])
  })
}

/** The id of the only post held by `list`. */
async function onlyHeld(id: string): Promise<string> {
  await held(id, 1)
  return ((await (await operatorApi()).lists.list(id)).held[0] as { id: string }).id
}

const heldPostPage = (page: Page, list: string, id: string) =>
  page.goto(`/admin/#/groups/${encodeURIComponent(list)}/held/${id}`)

test.describe('AD-ML-004 held post page', () => {
  test('AD-ML-004: a text over the bound is cut and says "Message truncated."; a short one does not', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { writer, list } = await moderated()
    const line = (n: number) => `line ${String(n).padStart(6, '0')} ${'x'.repeat(60)}`
    const long = Array.from({ length: 16_000 }, (_, n) => line(n)).join('\r\n')
    await post(writer, [list.name], 'a long one', long)
    await asOperator(page)
    await heldPostPage(page, list.id, await onlyHeld(list.id))
    const body = page.locator('.message-body')
    await expect(page.getByText('Message truncated.')).toBeVisible()
    const shown = (await body.textContent()) ?? ''
    expect(shown.startsWith(line(0))).toBe(true)
    expect(shown.length).toBeLessThanOrEqual(1024 * 1024)
    expect(shown.length).toBeGreaterThan(1024 * 1024 - 200)
    expect(shown).not.toContain(line(15_999))
    await page.getByRole('button', { name: 'Reject' }).click()
    await expect(toast(page, 'Rejected')).toBeVisible()

    await post(writer, [list.name], 'a short one', 'Just this.')
    await heldPostPage(page, list.id, await onlyHeld(list.id))
    await expect(body).toHaveText('Just this.')
    await expect(page.getByText('Message truncated.')).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test('AD-ML-004: an HTML-only post is shown as plain text, never rendered', async ({ page }) => {
    const errors = watchErrors(page)
    const { writer, list } = await moderated()
    const html =
      '<html><body><p>Hello <b>bold</b> world</p><img src="http://tracker.invalid/p.gif"><script>document.title="pwned"</script></body></html>'
    await post(writer, [list.name], 'html only', html, ['Content-Type: text/html; charset=utf-8'])
    const requested: string[] = []
    page.on('request', (r) => requested.push(r.url()))
    await asOperator(page)
    await heldPostPage(page, list.id, await onlyHeld(list.id))
    const body = page.locator('.message-body')
    await expect(body).toContainText('Hello bold world')
    await expect(body.locator('b, p, img, script')).toHaveCount(0)
    await expect(page.locator('main img[src*="tracker"]')).toHaveCount(0)
    expect(await body.textContent()).not.toContain('<')
    expect(await page.title()).not.toBe('pwned')
    expect(requested.filter((u) => u.includes('tracker.invalid'))).toEqual([])
    expect(errors).toEqual([])
  })

  // The server cannot be made to hold an unreadable message over SMTP; only the held-post GET is answered with `text: null`.
  test('AD-ML-004: a post the server cannot read says "Message unavailable" and can still be decided', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { writer, list, member } = await moderated()
    await post(writer, [list.name], 'unreadable', 'Body.')
    const id = await onlyHeld(list.id)
    await page.route(`**/api/v1/lists/${list.id}/held/${id}`, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback()
      const real = (await (await route.fetch()).json()) as object
      return route.fulfill({
        json: { ...real, from: '', to: '', date: '', text: null, truncated: false, attachments: [] },
      })
    })
    await asOperator(page)
    await heldPostPage(page, list.id, id)
    await expect(page.getByText('Message unavailable')).toBeVisible()
    await expect(page.locator('.message-body')).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Message', exact: true })).toContainText('unreadable')
    await page.getByRole('button', { name: 'Approve' }).click()
    await expect(toast(page, 'Approved')).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`#/groups/${list.id}$`))
    await arrived(new Mailbox(member), 'unreadable', [])
    expect(errors).toEqual([])
  })
})

test.describe('AD-ML-005 subscribers', () => {
  test('AD-ML-005: subscribers are listed with status and bounces, added, re-subscribed and removed, and get posts only while active', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { lists } = await operatorApi()
    const member = await person('member')
    const reader = await person('reader')
    const list = await makeList({ members: [member], settings: {} })
    const posted = (subject: string) => post(member, [list.name], subject)
    await asOperator(page)
    await listPage(page, list.id)
    const subscribers = card(page, 'Subscribers')
    await expect(subscribers).toContainText('Members above get posts too (1).')
    await expect(subscribers.getByRole('table')).toHaveCount(0)
    const table = subscribers.getByRole('table', { name: 'Subscribers' })
    const row = table.getByRole('row').filter({ hasText: reader.name })

    await subscribers.getByLabel('Address').fill(reader.name)
    await subscribers.getByRole('button', { name: 'Subscribe', exact: true }).click()
    await expect(toast(page, `Subscribed ${reader.name}`)).toBeVisible()
    await expect(table.getByRole('columnheader')).toHaveText(['Address', 'Status', 'Bounces', 'Actions'])
    await expect(row.getByRole('rowheader')).toHaveText(reader.name)
    await expect(row.getByRole('cell').nth(0)).toHaveText('active')
    await expect(row.getByRole('cell').nth(1)).toHaveText('0')
    await expect(row.getByRole('button', { name: 'Subscribe' })).toHaveCount(0)
    await expect(subscribers.getByLabel('Address')).toHaveValue('')
    expect((await lists.list(list.id)).subscribers).toMatchObject([
      { address: reader.name, status: 'active', bounces: 0 },
    ])

    await posted('while active')
    await arrived(new Mailbox(reader), 'while active', [])

    // unsubscribed: no posts; the row offers Subscribe
    await lists.setSubscriber(list.id, reader.name, 'unsubscribed')
    await page.reload()
    await expect(row.getByRole('cell').nth(0)).toHaveText('unsubscribed')
    await posted('while unsubscribed')
    await row.getByRole('button', { name: 'Subscribe' }).click()
    await expect(toast(page, `Subscribed ${reader.name}`)).toBeVisible()
    await expect(row.getByRole('cell').nth(0)).toHaveText('active')
    await posted('active again')
    await arrived(new Mailbox(reader), 'active again', [])
    expect(await new Mailbox(reader).subjects()).not.toContain('while unsubscribed')

    // disabled shows its own badge and can be switched on the same way
    await lists.setSubscriber(list.id, reader.name, 'disabled')
    await page.reload()
    await expect(row.getByRole('cell').nth(0)).toHaveText('disabled')
    await expect(row.getByRole('button', { name: 'Subscribe' })).toBeVisible()
    await posted('while disabled')
    await row.getByRole('button', { name: 'Subscribe' }).click()
    await expect(row.getByRole('cell').nth(0)).toHaveText('active')
    await posted('enabled again')
    await arrived(new Mailbox(reader), 'enabled again', [])
    expect(await new Mailbox(reader).subjects()).not.toContain('while disabled')

    // removed: the row goes and so do the posts
    await row.getByRole('button', { name: `Remove ${reader.name}` }).click()
    await expect(toast(page, `Removed ${reader.name}`)).toBeVisible()
    await expect(row).toHaveCount(0)
    await expect(subscribers.getByRole('table')).toHaveCount(0)
    expect((await lists.list(list.id)).subscribers).toEqual([])
    await posted('after removal')
    await subscribers.getByLabel('Address').fill(reader.name.toUpperCase())
    await subscribers.getByRole('button', { name: 'Subscribe', exact: true }).click()
    await expect(row).toBeVisible()
    await posted('back again')
    await arrived(new Mailbox(reader), 'back again', [])
    expect(await new Mailbox(reader).subjects()).not.toContain('after removal')
    expect(errors).toEqual([])
  })

  test('AD-ML-005: the member count counts directory members, not subscribers', async ({ page }) => {
    const errors = watchErrors(page)
    const { lists } = await operatorApi()
    const members = [await person('m1'), await person('m2')]
    const list = await makeList({ members, settings: {} })
    await lists.setSubscriber(list.id, 'outside@else.test', 'active')
    await asOperator(page)
    await listPage(page, list.id)
    await expect(card(page, 'Subscribers')).toContainText('Members above get posts too (2).')
    await expect(card(page, 'Subscribers').getByRole('table').locator('tbody tr')).toHaveCount(1)
    expect(errors).toEqual([])
  })

  test('AD-ML-005: an address the form cannot accept gives a visible answer', async ({ page }) => {
    test.fail(true, 'BUG a3-people-02: Subscribe with an address like someone@localhost does nothing and says nothing')
    const { lists } = await operatorApi()
    const list = await makeList({ settings: {} })
    await asOperator(page)
    await listPage(page, list.id)
    const subscribers = card(page, 'Subscribers')
    await subscribers.getByLabel('Address').fill('someone@localhost')
    await subscribers.getByRole('button', { name: 'Subscribe', exact: true }).click()
    await expect(page.getByRole('alert').or(page.getByRole('status').filter({ hasText: /\S/ }))).toBeVisible({
      timeout: 3000,
    })
    expect((await lists.list(list.id)).subscribers).toEqual([])
  })
})

const settingsCard = (page: Page) => card(page, 'Mailing list settings')
const field = (form: Locator, label: string) =>
  ['combobox', 'textbox', 'spinbutton', 'checkbox']
    .map((role) => form.getByRole(role as 'textbox', { name: label, exact: true }))
    .reduce((a, b) => a.or(b))

/** Fills the settings form by label (selects by option text, checkboxes by true/false), saves, and waits until the server has it. */
async function saveSettings(
  page: Page,
  id: string,
  fields: Readonly<Record<string, string | boolean>>,
  stored: Partial<MailingListSettings>,
) {
  const form = settingsCard(page)
  await expect(form.getByRole('button', { name: 'Save' })).toBeVisible()
  for (const [label, value] of Object.entries(fields)) {
    if (typeof value === 'boolean') await field(form, label).setChecked(value)
    else if ((await form.getByRole('combobox', { name: label, exact: true }).count()) > 0)
      await field(form, label).selectOption({ label: value })
    else await field(form, label).fill(value)
  }
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(toast(page, 'Saved').first()).toBeVisible()
  await expect.poll(async () => (await (await operatorApi()).lists.list(id)).settings).toMatchObject(stored)
}

const publicGet = (path: string, init?: RequestInit) => fetch(`${url()}${path}`, { redirect: 'manual', ...init })

test.describe('AD-ML-006 settings form', () => {
  test('AD-ML-006 (round trip): every field is saved as typed and the form shows it again after a reload', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { lists } = await operatorApi()
    const list = await makeList({ settings: {} })
    await asOperator(page)
    await listPage(page, list.id)
    const form = settingsCard(page)
    await expect(field(form, 'Who may post')).toHaveValue('members')
    await expect(field(form, 'Largest post (MB)')).toHaveValue('10')
    await expect(form.getByRole('link', { name: /\/lists\// })).toHaveCount(0)
    await saveSettings(
      page,
      list.id,
      {
        'Who may post': 'Moderated (every post is held)',
        'Replies go to': 'The author',
        Subscription: 'Closed (owners add members)',
        'Subject prefix': '[dev]',
        Description: 'The developers',
        'Largest post (MB)': '2.5',
        Owners: 'own1@else.test\nown2@else.test',
        Moderators: 'mod@else.test, mod2@else.test',
        'Archive posts': true,
        'Web archive': 'Public, with a homepage',
        'Language of notices': 'Français (Canada)',
      },
      {},
    )
    expect((await lists.list(list.id)).settings).toEqual({
      list: list.id,
      post: 'moderated',
      replyTo: 'sender',
      subscription: 'closed',
      subjectPrefix: '[dev]',
      description: 'The developers',
      maxSize: 2.5 * 1024 * 1024,
      owners: ['own1@else.test', 'own2@else.test'],
      moderators: ['mod@else.test', 'mod2@else.test'],
      archive: true,
      archiveAccess: 'public',
      language: 'fr-CA',
    })
    await expect(form.getByRole('link', { name: `/lists/${list.name}/` })).toBeVisible()
    await page.reload()
    await expect(field(form, 'Who may post')).toHaveValue('moderated')
    await expect(field(form, 'Replies go to')).toHaveValue('sender')
    await expect(field(form, 'Subscription')).toHaveValue('closed')
    await expect(field(form, 'Subject prefix')).toHaveValue('[dev]')
    await expect(field(form, 'Description')).toHaveValue('The developers')
    await expect(field(form, 'Largest post (MB)')).toHaveValue('2.5')
    await expect(field(form, 'Owners')).toHaveValue('own1@else.test\nown2@else.test')
    await expect(field(form, 'Moderators')).toHaveValue('mod@else.test\nmod2@else.test')
    await expect(field(form, 'Archive posts')).toBeChecked()
    await expect(field(form, 'Web archive')).toHaveValue('public')
    await expect(field(form, 'Language of notices')).toHaveValue('fr-CA')

    // and back: every field cleared or reset
    await saveSettings(
      page,
      list.id,
      {
        'Who may post': 'Anyone',
        'Replies go to': 'The list',
        Subscription: 'Open (confirmed by mail)',
        'Subject prefix': '',
        Description: '',
        'Largest post (MB)': '10',
        Owners: '',
        Moderators: '',
        'Archive posts': false,
        'Web archive': 'Off',
        'Language of notices': 'Domain default',
      },
      { post: 'anyone' },
    )
    expect((await lists.list(list.id)).settings).toMatchObject({
      replyTo: 'list',
      subscription: 'open',
      subjectPrefix: '',
      description: '',
      maxSize: 10 * 1024 * 1024,
      owners: [],
      moderators: [],
      archive: false,
      archiveAccess: 'off',
      language: '',
    })
    await expect(form.getByRole('link', { name: /\/lists\// })).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test('AD-ML-006 (validation): a value the server refuses is shown next to the Save button and nothing is saved', async ({
    page,
  }) => {
    test.fail(
      true,
      'BUG a3-people-03: a refused settings Save shows its error in the Subscribers card, far above the form',
    )
    const { lists } = await operatorApi()
    const list = await makeList({ settings: {} })
    await asOperator(page)
    await listPage(page, list.id)
    const form = settingsCard(page)
    await expect(form.getByRole('button', { name: 'Save' })).toBeVisible()
    await field(form, 'Largest post (MB)').fill('60')
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByRole('alert')).toContainText('maxSize')
    expect((await lists.list(list.id)).settings.maxSize).toBe(10 * 1024 * 1024)
    await expect(form.getByRole('alert')).toContainText('maxSize', { timeout: 2000 })
  })

  test('AD-ML-006 (validation): an owner that is not an address is refused', async ({ page }) => {
    const errors = watchErrors(page)
    const { lists } = await operatorApi()
    const list = await makeList({ settings: {} })
    await asOperator(page)
    await listPage(page, list.id)
    const form = settingsCard(page)
    await expect(form.getByRole('button', { name: 'Save' })).toBeVisible()
    await field(form, 'Owners').fill('not an address')
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByRole('alert')).toContainText('owners')
    expect((await lists.list(list.id)).settings.owners).toEqual([])
    expect(errors).toEqual([])
  })

  test('AD-ML-006 (post rules): Members holds outsiders, Anyone lets everybody in, Moderated holds everybody', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { lists } = await operatorApi()
    const [member, other, outsider, owner, moderator] = (await Promise.all(
      ['member', 'other', 'outsider', 'owner', 'moderator'].map((n) => person(n)),
    )) as [Person, Person, Person, Person, Person]
    const list = await makeList({
      members: [member, other],
      settings: { owners: [owner.name], moderators: [moderator.name] },
    })
    const reader = new Mailbox(other)
    await asOperator(page)
    await listPage(page, list.id)

    // Members (the default): an outsider's post is held, a member's, an owner's and a moderator's go through
    await post(outsider, [list.name], 'by outsider')
    await post(owner, [list.name], 'by owner')
    await post(moderator, [list.name], 'by moderator')
    await post(member, [list.name], 'by member')
    for (const s of ['by owner', 'by moderator', 'by member']) await reader.waitFor(s)
    expect(await reader.subjects()).not.toContain('by outsider')
    expect((await lists.list(list.id)).held.map((h) => h.subject)).toEqual(['by outsider'])

    // Anyone: the outsider and a sender from another site are delivered, nothing more is held
    await saveSettings(page, list.id, { 'Who may post': 'Anyone' }, { post: 'anyone' })
    await post(outsider, [list.name], 'anyone: outsider')
    await sendMail({ port: mx(), from: `${unique('street')}@ext.test`, to: [list.name], subject: 'anyone: street' })
    for (const s of ['anyone: outsider', 'anyone: street']) await reader.waitFor(s)
    expect(await heldCount(list.id)).toBe(1)

    // Moderated: even a member's post waits
    await saveSettings(page, list.id, { 'Who may post': 'Moderated (every post is held)' }, { post: 'moderated' })
    await post(member, [list.name], 'moderated: member')
    await held(list.id, 2)
    const copy = await arrived(new Mailbox(owner), `Post to ${list.name} held for approval`, ['Reply-To'])
    expect(copy.raw['Reply-To']).toContain('+approve-')
    expect(await reader.subjects()).not.toContain('moderated: member')
    expect(errors).toEqual([])
  })

  test('AD-ML-006 (Replies go to): the list or the author', async ({ page }) => {
    const errors = watchErrors(page)
    const [member, other] = (await Promise.all([person('member'), person('other')])) as [Person, Person]
    const list = await makeList({ members: [member, other], settings: {} })
    await asOperator(page)
    await listPage(page, list.id)
    await post(member, [list.name], 'reply to the list')
    const toList = await arrived(new Mailbox(other), 'reply to the list', ['Reply-To'])
    expect(toList.raw['Reply-To']).toBe(`<${list.name}>`)
    await saveSettings(page, list.id, { 'Replies go to': 'The author' }, { replyTo: 'sender' })
    await post(member, [list.name], 'reply to the author')
    const toAuthor = await arrived(new Mailbox(other), 'reply to the author', ['Reply-To'])
    expect(toAuthor.raw['Reply-To']).toBeNull()
    expect(errors).toEqual([])
  })

  test('AD-ML-006 (Subject prefix): added once, kept off a reply that has it, gone when cleared', async ({ page }) => {
    const errors = watchErrors(page)
    const [member, other] = (await Promise.all([person('member'), person('other')])) as [Person, Person]
    const list = await makeList({ members: [member, other], settings: {} })
    await asOperator(page)
    await listPage(page, list.id)
    await saveSettings(page, list.id, { 'Subject prefix': '[dev]' }, { subjectPrefix: '[dev]' })
    await post(member, [list.name], 'plain subject')
    await post(member, [list.name], 'Re: [dev] already there')
    await post(member, [list.name], 'Ünïcode sübject')
    const reader = new Mailbox(other)
    await reader.waitFor('[dev] plain subject')
    await reader.waitFor('Re: [dev] already there')
    await reader.waitFor('[dev] Ünïcode sübject')
    await saveSettings(page, list.id, { 'Subject prefix': '' }, { subjectPrefix: '' })
    await post(member, [list.name], 'no prefix now')
    await reader.waitFor('no prefix now')
    expect(errors).toEqual([])
  })

  test('AD-ML-006 (Largest post): a post over the limit is refused, one under it is delivered', async ({ page }) => {
    const errors = watchErrors(page)
    const [member, other] = (await Promise.all([person('member'), person('other')])) as [Person, Person]
    const list = await makeList({ members: [member, other], settings: {} })
    await asOperator(page)
    await listPage(page, list.id)
    await saveSettings(page, list.id, { 'Largest post (MB)': '0.002' }, { maxSize: 2097 })
    await post(member, [list.name], 'too big', 'y'.repeat(4000))
    const bounce = await arrived(new Mailbox(member), 'Undelivered Mail Returned to Sender', [])
    expect(bounce.text).toContain(`Message too big for ${list.name}`)
    // from another site the post is accepted first and then dropped: the bounce to an unverified sender is not sent
    const street = `${unique('street')}@ext.test`
    await sendMail({
      port: mx(),
      from: street,
      to: [list.name],
      data: `From: ${street}\r\nTo: ${list.name}\r\nSubject: big from outside\r\n\r\n${'y'.repeat(4000)}\r\n.`,
    })
    await post(member, [list.name], 'small enough', 'y'.repeat(400))
    await arrived(new Mailbox(other), 'small enough', [])
    const received = await new Mailbox(other).subjects()
    expect(received).not.toContain('too big')
    expect(received).not.toContain('big from outside')
    expect(errors).toEqual([])
  })

  test('AD-ML-006 (Owners and Moderators): they are told of held posts, a moderator approves by reply, mail to +owner reaches the owners', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const [member, outsider, owner, moderator] = (await Promise.all(
      ['member', 'outsider', 'owner', 'moderator'].map((n) => person(n)),
    )) as [Person, Person, Person, Person]
    const list = await makeList({ members: [member], settings: {} })
    await asOperator(page)
    await listPage(page, list.id)
    await saveSettings(
      page,
      list.id,
      { Owners: owner.name, Moderators: moderator.name },
      { owners: [owner.name], moderators: [moderator.name] },
    )
    await post(outsider, [list.name], 'please approve me')
    const notice = `Post to ${list.name} held for approval`
    const toOwner = await arrived(new Mailbox(owner), notice, ['Reply-To'])
    const toModerator = await arrived(new Mailbox(moderator), notice, ['Reply-To'])
    expect(toOwner.text).toContain('please approve me')
    expect(toOwner.text).toContain(outsider.name)
    const approve = /<?([^<>\s]+\+approve-[^<>\s]+@admin\.test)>?/.exec(
      toModerator.raw['Reply-To'] ?? '',
    )?.[1] as string
    expect(approve).toBeTruthy()
    // a person who is not a moderator cannot decide, whatever they send; the owners' mail sent after it has been handled
    await post(outsider, [approve], 'Re: held', 'approve')
    await post(outsider, [list.name.replace('@', '+owner@')], 'a question for the owners')
    await arrived(new Mailbox(owner), 'a question for the owners', [])
    expect(await heldCount(list.id)).toBe(1)
    await post(moderator, [approve], 'Re: held', 'approve')
    await arrived(new Mailbox(member), 'please approve me', [])
    expect(await heldCount(list.id)).toBe(0)
    expect(errors).toEqual([])
  })

  test('AD-ML-006 (Language of notices): the held-post notice is written in the list language', async ({ page }) => {
    const errors = watchErrors(page)
    const [outsider, owner] = (await Promise.all([person('outsider'), person('owner')])) as [Person, Person]
    const list = await makeList({ settings: { owners: [owner.name] } })
    await asOperator(page)
    await listPage(page, list.id)
    await saveSettings(page, list.id, { 'Language of notices': 'Français (Canada)' }, { language: 'fr-CA' })
    await post(outsider, [list.name], 'bonjour')
    await arrived(new Mailbox(owner), `Message retenu pour approbation (liste ${list.name})`, [])
    await saveSettings(page, list.id, { 'Language of notices': 'English' }, { language: 'en' })
    await post(outsider, [list.name], 'hello')
    await arrived(new Mailbox(owner), `Post to ${list.name} held for approval`, [])
    expect(errors).toEqual([])
  })
})

const strip = (html: string) => html.replace(/<(style|script)[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, ' ')

test.describe('AD-ML-006 archive, homepage and subscription', () => {
  test('AD-ML-006 (Archive posts, Web archive, Description): the web archive keeps what the setting says and is shown to whom it names', async ({
    page,
    browser,
  }) => {
    const errors = watchErrors(page)
    const [member, other, stranger] = (await Promise.all([person('member'), person('other'), person('stranger')])) as [
      Person,
      Person,
      Person,
    ]
    const list = await makeList({ members: [member, other], displayName: 'Archive List', settings: {} })
    const home = `/lists/${list.name}/`
    const archive = `${home}archive/`
    await asOperator(page)
    await listPage(page, list.id)

    // everything off: nothing is public
    expect((await publicGet(home)).status).toBe(404)
    expect((await publicGet(archive)).status).toBe(404)

    await saveSettings(
      page,
      list.id,
      { 'Archive posts': true, 'Web archive': 'Public, with a homepage', Description: 'About us' },
      { archive: true, archiveAccess: 'public' },
    )
    const homepage = await publicGet(home)
    expect(homepage.status).toBe(200)
    const text = strip(await homepage.text())
    expect(text).toContain('Archive List')
    expect(text).toContain('About us')
    expect(text).not.toContain('Read the archive')
    await post(member, [list.name], 'kept in the archive', 'archive body text')
    await post(member, [list.name], 'kept out', 'do not keep', ['X-No-Archive: yes'])
    const copy = await arrived(new Mailbox(other), 'kept in the archive', ['Archived-At', 'List-Archive', 'List-Id'])
    await arrived(new Mailbox(other), 'kept out', [])
    expect(copy.raw['List-Id']).toMatch(/^About us <ml[a-z0-9-]+\.admin\.test>$/)
    expect(copy.raw['List-Archive']).toContain(`/lists/${list.name}/archive/`)
    await expect
      .poll(async () => strip(await (await publicGet(archive)).text()), { message: 'the archive lists the month' })
      .toMatch(/December 2026\s+1\s/)
    const permalink = new URL((copy.raw['Archived-At'] as string).slice(1, -1)).pathname
    const message = await publicGet(permalink)
    expect(message.status).toBe(200)
    const body = strip(await message.text())
    expect(body).toContain('archive body text')
    expect(body).not.toContain('do not keep')
    await page.goto(home)
    await page.getByRole('link', { name: 'Read the archive' }).click()
    await expect(page.getByRole('link', { name: /December 2026/ })).toBeVisible()

    // Archive posts off: the page stays, new posts are not kept
    await listPage(page, list.id)
    await saveSettings(page, list.id, { 'Archive posts': false }, { archive: false })
    await post(member, [list.name], 'after archive off', 'not kept either')
    await arrived(new Mailbox(other), 'after archive off', [])
    await page.goto(home)
    await expect(page.getByRole('link', { name: 'Read the archive' })).toHaveCount(0)
    await listPage(page, list.id)
    await saveSettings(page, list.id, { 'Archive posts': true }, { archive: true })
    expect(strip(await (await publicGet(archive)).text())).not.toContain('not kept either')
    expect((await publicGet(permalink)).status).toBe(200)

    // Members only: the homepage goes, the archive asks for a sign-in and opens for members only
    await saveSettings(page, list.id, { 'Web archive': 'Members only (signed in)' }, { archiveAccess: 'members' })
    expect((await publicGet(home)).status).toBe(404)
    const anonymous = await publicGet(archive)
    expect(anonymous.status).toBe(403)
    expect(strip(await anonymous.text())).toContain('This archive is for members of')
    for (const [who, status] of [
      [other, 200],
      [stranger, 403],
    ] as const) {
      const context = await browser.newContext()
      try {
        const reader = await context.newPage()
        await signIn(reader, who.name, who.password)
        const res = await reader.goto(archive)
        expect(res?.status(), who.name).toBe(status)
      } finally {
        await context.close()
      }
    }

    // Off: neither is served
    await saveSettings(page, list.id, { 'Web archive': 'Off' }, { archiveAccess: 'off' })
    expect((await publicGet(home)).status).toBe(404)
    expect((await publicGet(archive)).status).toBe(404)
    expect((await publicGet(permalink)).status).toBe(404)
    expect(errors).toEqual([])
  })

  test('AD-ML-006 (Subscription): a closed list refuses the public form and says so on its homepage', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const [member, reader] = (await Promise.all([person('member'), person('reader')])) as [Person, Person]
    const list = await makeList({
      members: [member],
      settings: { archive: true, archiveAccess: 'public', description: 'Closed or open' },
    })
    await asOperator(page)
    await listPage(page, list.id)
    await post(member, [list.name], 'open list')
    const open = await arrived(new Mailbox(member), 'open list', ['List-Subscribe'])
    expect(open.raw['List-Subscribe']).toContain('+subscribe@')
    await page.goto(`/lists/${list.name}/`)
    await expect(page.getByLabel('Your address')).toBeVisible()

    await listPage(page, list.id)
    await saveSettings(page, list.id, { Subscription: 'Closed (owners add members)' }, { subscription: 'closed' })
    await page.goto(`/lists/${list.name}/`)
    await expect(page.getByText("Subscription is closed: the list's owners add members.")).toBeVisible()
    await expect(page.getByLabel('Your address')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Subscribe' })).toHaveCount(0)
    // the form's own page answers as for any address, and sends nothing
    const refused = await publicGet('/lists/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ l: list.name, email: reader.name }),
    })
    expect(strip(await refused.text())).toContain(
      `If ${reader.name} can subscribe, a confirmation request is on its way.`,
    )
    await post(member, [list.name], 'closed list')
    const closed = await arrived(new Mailbox(member), 'closed list', ['List-Subscribe', 'List-Unsubscribe'])
    expect(closed.raw['List-Subscribe']).toBeNull()
    expect(closed.raw['List-Unsubscribe']).toContain('/lists/unsubscribe')

    // open again: the same request now sends the confirmation, and it is the only one
    await listPage(page, list.id)
    await saveSettings(page, list.id, { Subscription: 'Open (confirmed by mail)' }, { subscription: 'open' })
    await publicGet('/lists/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ l: list.name, email: reader.name }),
    })
    await new Mailbox(reader).waitFor(`Confirm: subscribe ${list.name}`)
    expect((await new Mailbox(reader).subjects()).filter((x) => x.startsWith('Confirm:'))).toHaveLength(1)
    expect(errors).toEqual([])
  })
})

const LIST_HEADERS = [
  'List-Id',
  'List-Post',
  'List-Help',
  'List-Subscribe',
  'List-Unsubscribe',
  'List-Unsubscribe-Post',
  'List-Owner',
  'List-Archive',
  'Precedence',
  'X-Loop',
]

/** The one-click URL (on this test server's origin) and the mailto of a copy's List-Unsubscribe. */
function unsubscribeLinks(header: string) {
  const web = /<https?:\/\/[^/]+(\/lists\/unsubscribe\?[^>]+)>/.exec(header)?.[1] as string
  const mailto = /<mailto:([^>?]+)>/.exec(header)?.[1] as string
  return { web, mailto }
}

const formPost = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  publicGet(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields),
  })

const dsn = (kind: 'hard' | 'delay', to: string) =>
  [
    'From: MAILER-DAEMON@elsewhere.test',
    `To: ${to}`,
    'Subject: Delivery Status Notification',
    'MIME-Version: 1.0',
    'Content-Type: multipart/report; report-type=delivery-status; boundary="dsn"',
    '',
    '--dsn',
    'Content-Type: text/plain',
    '',
    'The message could not be delivered.',
    '--dsn',
    'Content-Type: message/delivery-status',
    '',
    'Reporting-MTA: dns; elsewhere.test',
    '',
    `Final-Recipient: rfc822; gone@elsewhere.test`,
    kind === 'hard' ? 'Action: failed' : 'Action: delayed',
    kind === 'hard' ? 'Status: 5.1.1' : 'Status: 4.4.1',
    '--dsn--',
    '.',
  ].join('\r\n')

test.describe('AD-ML-008 list mail effects', () => {
  test('AD-ML-008: a delivered copy carries the List headers, a one-click unsubscribe of its own, and the post is archived', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const [one, two] = (await Promise.all([person('one'), person('two')])) as [Person, Person]
    const list = await makeList({
      members: [one, two],
      displayName: 'Headers',
      settings: { archive: true, archiveAccess: 'public', description: 'The headers list' },
    })
    await post(one, [list.name], 'with headers', 'text of the post')
    const mine = await arrived(new Mailbox(one), 'with headers', LIST_HEADERS)
    const yours = await arrived(new Mailbox(two), 'with headers', LIST_HEADERS)
    const local = list.name.split('@')[0] as string
    expect(mine.raw).toMatchObject({
      'List-Id': `The headers list <${local}.admin.test>`,
      'List-Post': `<mailto:${list.name}>`,
      'List-Help': `<mailto:${local}+help@admin.test?subject=help>`,
      'List-Owner': `<mailto:${local}+owner@admin.test>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      Precedence: 'list',
      'X-Loop': list.name,
    })
    expect(mine.raw['List-Subscribe']).toContain(`<mailto:${local}+subscribe@admin.test?subject=subscribe>`)
    expect(mine.raw['List-Subscribe']).toContain(`/lists/subscribe?l=${encodeURIComponent(list.name)}`)
    expect(mine.raw['List-Archive']).toContain(`/lists/${list.name}/archive/`)
    const [a, b] = [
      unsubscribeLinks(mine.raw['List-Unsubscribe'] as string),
      unsubscribeLinks(yours.raw['List-Unsubscribe'] as string),
    ]
    expect(a.web).toContain(`a=${encodeURIComponent(one.name)}`)
    expect(b.web).toContain(`a=${encodeURIComponent(two.name)}`)
    expect(a.web).not.toBe(b.web)
    expect(a.mailto).toMatch(new RegExp(`^${local}\\+unsubscribe-[0-9a-f]+@admin\\.test$`))

    // a moderated list says so in List-Post
    await (await operatorApi()).lists.put(list.id, { post: 'moderated', moderators: [one.name] })
    await post(one, [list.name], 'moderated one')
    const mod = await arrived(new Mailbox(two), 'moderated one', ['List-Post'])
    expect(mod.raw['List-Post']).toMatch(/^<mailto:[^>]+> \(.*moderated.*\)$/)
    await expect
      .poll(async () => strip(await (await publicGet(`/lists/${list.name}/archive/`)).text()))
      .toMatch(/December 2026\s+2\s/)
    expect(errors).toEqual([])
  })

  test('AD-ML-008: the one-click unsubscribe (RFC 8058) POST makes the member unsubscribed and stops their copies', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { lists } = await operatorApi()
    const [one, two, three] = (await Promise.all([person('one'), person('two'), person('three')])) as [
      Person,
      Person,
      Person,
    ]
    const list = await makeList({ members: [one, two, three], settings: {} })
    await post(one, [list.name], 'first')
    const copy = await arrived(new Mailbox(two), 'first', ['List-Unsubscribe'])
    const { web, mailto } = unsubscribeLinks(copy.raw['List-Unsubscribe'] as string)
    const params = Object.fromEntries(new URL(web, url()).searchParams)

    // a GET (a link scanner) changes nothing
    const scanned = await publicGet(web)
    expect(scanned.status).toBe(200)
    expect(strip(await scanned.text())).toContain(`Unsubscribe ${two.name}?`)
    expect((await lists.list(list.id)).subscribers).toEqual([])
    // a wrong token is refused
    const wrong = await formPost(
      '/lists/unsubscribe',
      { ...params, t: '0'.repeat(20) },
      { origin: 'https://mail.example' },
    )
    expect(wrong.status).toBe(400)
    expect(strip(await wrong.text())).toContain('This link is not valid.')
    expect((await lists.list(list.id)).subscribers).toEqual([])
    // the mail client's POST comes from the provider, not from our form: any origin
    const done = await formPost(web, { 'List-Unsubscribe': 'One-Click' }, { origin: 'https://mail.example' })
    expect(done.status).toBe(200)
    expect(strip(await done.text())).toContain(`${two.name} gets no more mail from this list.`)
    expect((await lists.list(list.id)).subscribers).toMatchObject([{ address: two.name, status: 'unsubscribed' }])

    // the mailto: form of the same link
    const copy3 = await arrived(new Mailbox(three), 'first', ['List-Unsubscribe'])
    await post(three, [unsubscribeLinks(copy3.raw['List-Unsubscribe'] as string).mailto], 'unsubscribe')
    await expect
      .poll(async () => (await lists.list(list.id)).subscribers.map((x) => `${x.address} ${x.status}`).sort())
      .toEqual([`${three.name} unsubscribed`, `${two.name} unsubscribed`].sort())
    expect(mailto).toContain('+unsubscribe-')

    await post(one, [list.name], 'second')
    await arrived(new Mailbox(one), 'second', [])
    // `one` still gets it; the others were sent nothing: a later post that does reach them, once they are back
    await lists.setSubscriber(list.id, two.name, 'active')
    await lists.setSubscriber(list.id, three.name, 'active')
    await post(one, [list.name], 'third')
    await arrived(new Mailbox(two), 'third', [])
    await arrived(new Mailbox(three), 'third', [])
    for (const gone of [two, three]) expect(await new Mailbox(gone).subjects()).not.toContain('second')
    expect(errors).toEqual([])
  })

  test('AD-ML-008: hard bounces of a subscriber count against it and disable it after three; other mail to the bounce address counts as nothing', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { lists } = await operatorApi()
    const member = await person('member')
    const list = await makeList({ members: [member], settings: {} })
    const ghost = `ghost@${unique('g')}.defer.test`
    await lists.setSubscriber(list.id, ghost, 'active')
    await post(member, [list.name], 'first')
    // the copy for the subscriber waits in the queue under its own bounce address
    const verp = await queuedFrom(ghost)
    expect(verp).toMatch(new RegExp(`^${list.name.split('@')[0]}\\+bounces-[0-9a-f]+@admin\\.test$`))
    const bounces = async () => (await lists.list(list.id)).subscribers.find((x) => x.address === ghost)
    const inject = (data: string, to = verp) => sendMail({ port: mx(), from: '', to: [to], data })
    // a delay notice and a bounce for another address count as nothing: the next hard one is the first
    await inject(dsn('delay', verp))
    await inject(
      dsn('hard', verp.replace(/bounces-[0-9a-f]+/, `bounces-${'0'.repeat(20)}`)),
      verp.replace(/bounces-[0-9a-f]+/, `bounces-${'0'.repeat(20)}`),
    )
    await inject(`From: gone@elsewhere.test\r\nTo: ${verp}\r\nSubject: out of office\r\n\r\nI am away.\r\n.`)
    await inject(dsn('hard', verp))
    await expect.poll(async () => (await bounces())?.bounces).toBe(1)
    expect(await bounces()).toMatchObject({ status: 'active', bounces: 1 })

    await asOperator(page)
    await listPage(page, list.id)
    const row = card(page, 'Subscribers').getByRole('row').filter({ hasText: ghost })
    await expect(row.getByRole('cell').nth(0)).toHaveText('active')
    await expect(row.getByRole('cell').nth(1)).toHaveText('1')

    await inject(dsn('hard', verp))
    await expect.poll(async () => (await bounces())?.bounces).toBe(2)
    expect((await bounces())?.status).toBe('active')
    await inject(dsn('hard', verp))
    await expect.poll(async () => (await bounces())?.status).toBe('disabled')
    expect((await bounces())?.bounces).toBe(3)
    await page.reload()
    await expect(row.getByRole('cell').nth(0)).toHaveText('disabled')
    await expect(row.getByRole('cell').nth(1)).toHaveText('3')

    // a disabled subscriber is sent nothing; Subscribe turns it on again
    const { server } = await clientsAt(url())
    const queuedFor = async () => (await server.queue({ rcpt: ghost })).items.length
    expect(await queuedFor()).toBe(1)
    await post(member, [list.name], 'while disabled')
    await arrived(new Mailbox(member), 'while disabled', [])
    await row.getByRole('button', { name: 'Subscribe' }).click()
    await expect(row.getByRole('cell').nth(0)).toHaveText('active')
    await post(member, [list.name], 'enabled again')
    await expect.poll(queuedFor).toBe(2)
    await arrived(new Mailbox(member), 'enabled again', [])
    expect(await queuedFor()).toBe(2)
    expect(errors).toEqual([])
  })

  test('AD-ML-008: a delivery the server itself gives up on bounces to the list and counts', async () => {
    const { lists } = await operatorApi()
    const member = await person('member')
    const list = await makeList({ members: [member], settings: {} })
    const domain = `${unique('g')}.defer.test`
    const ghost = `ghost@${domain}`
    await lists.setSubscriber(list.id, ghost, 'active')
    const { server } = await clientsAt(url())
    for (const n of [1, 2, 3]) {
      await post(member, [list.name], `post ${n}`)
      await expect.poll(async () => (await server.queue({ rcpt: ghost })).items.length).toBe(1)
      await server.bounce({ domain }, 'mailbox unknown')
      await expect.poll(async () => (await lists.list(list.id)).subscribers[0]?.bounces).toBe(n)
    }
    expect((await lists.list(list.id)).subscribers[0]?.status).toBe('disabled')
  })
})

const confirmToken = async (who: Person, subject: string) => {
  const mail = await new Mailbox(who).waitFor(subject)
  return /\/lists\/confirm\?t=([0-9a-f]{32})/.exec(mail.text)?.[1] as string
}

test.describe('AD-ML-009 public pages', () => {
  test('AD-ML-009: the homepage form asks for a confirmation by mail; the link changes nothing until its button is pressed', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { lists } = await operatorApi()
    const reader = await person('reader')
    const list = await makeList({ displayName: 'Public', settings: { archiveAccess: 'public', archive: true } })
    await page.goto(`/lists/${list.name}/`)
    await expect(page.getByRole('heading', { level: 1, name: 'Public' })).toBeVisible()
    await page.getByLabel('Your address').fill(reader.name)
    await page.getByRole('button', { name: 'Subscribe' }).click()
    await expect(page.getByText(`If ${reader.name} can subscribe, a confirmation request is on its way.`)).toBeVisible()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Subscribe to ${list.name}`)

    const subject = `Confirm: subscribe ${list.name}`
    const mail = await new Mailbox(reader).waitFor(subject)
    expect(mail.text).toContain(`Someone, perhaps you, asked to subscribe ${reader.name} to ${list.name}.`)
    const token = (await confirmToken(reader, subject)) as string
    expect(token).toMatch(/^[0-9a-f]{32}$/)

    for (const _ of [1, 2]) {
      await page.goto(`/lists/confirm?t=${token}`)
      await expect(page.getByRole('heading', { level: 1, name: 'Confirm' })).toBeVisible()
    }
    expect((await lists.list(list.id)).subscribers).toEqual([])
    await page.getByRole('button', { name: 'Confirm' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Confirmed' })).toBeVisible()
    await expect(page.getByText(`${reader.name}: subscribe confirmed.`)).toBeVisible()
    expect((await lists.list(list.id)).subscribers).toMatchObject([{ address: reader.name, status: 'active' }])

    // the token is spent
    const again = await formPost('/lists/confirm', { t: token })
    expect(again.status).toBe(400)
    expect(strip(await again.text())).toContain('This link is not valid or has expired.')
    expect(errors).toEqual([])
  })

  test('AD-ML-009: the unsubscribe page from a copy asks first, and its button unsubscribes', async ({ page }) => {
    const errors = watchErrors(page)
    const { lists } = await operatorApi()
    const [one, two] = (await Promise.all([person('one'), person('two')])) as [Person, Person]
    const list = await makeList({ members: [one, two], settings: {} })
    await post(one, [list.name], 'hello')
    const copy = await arrived(new Mailbox(two), 'hello', ['List-Unsubscribe'])
    const { web } = unsubscribeLinks(copy.raw['List-Unsubscribe'] as string)
    await page.goto(web)
    await expect(page.getByRole('heading', { level: 1, name: 'Unsubscribe' })).toBeVisible()
    await expect(page.getByText(`Unsubscribe ${two.name}?`)).toBeVisible()
    expect((await lists.list(list.id)).subscribers).toEqual([])
    await page.getByRole('button', { name: 'Unsubscribe' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Unsubscribed' })).toBeVisible()
    await expect(page.getByText(`${two.name} gets no more mail from this list.`)).toBeVisible()
    expect((await lists.list(list.id)).subscribers).toMatchObject([{ address: two.name, status: 'unsubscribed' }])

    await page.goto(web.replace(/t=[0-9a-f]+/, 't=deadbeef'))
    await page.getByRole('button', { name: 'Unsubscribe' }).click()
    await expect(page.getByText('This link is not valid.')).toBeVisible()
    expect(errors).toEqual([])
  })

  test('AD-ML-009: forms refuse a bad address and a foreign origin; unknown, closed and non-public lists answer alike', async () => {
    const reader = await person('reader')
    const hidden = await makeList({ settings: { archiveAccess: 'members', description: 'secret' } })
    const closed = await makeList({ settings: { archiveAccess: 'public', subscription: 'closed' } })
    const subscribe = (fields: Record<string, string>, headers?: Record<string, string>) =>
      formPost('/lists/subscribe', fields, headers)

    const invalid = await subscribe({ l: closed.name, email: 'not an address' })
    expect(invalid.status).toBe(400)
    expect(strip(await invalid.text())).toContain('That is not an address.')
    const foreign = await subscribe({ l: closed.name, email: reader.name }, { origin: 'https://evil.example' })
    expect(foreign.status).toBe(403)
    expect(strip(await foreign.text())).toContain('This form was sent from another site.')
    const crossSite = await subscribe({ l: closed.name, email: reader.name }, { 'sec-fetch-site': 'cross-site' })
    expect(crossSite.status).toBe(403)

    // the answer names no list: a closed, a hidden and an unknown one are the same
    const answers = await Promise.all(
      [closed.name, hidden.name, 'nobody@admin.test'].map(async (l) => {
        const r = await subscribe({ l, email: reader.name })
        return [
          r.status,
          strip(await r.text())
            .replaceAll(l, 'LIST')
            .replace(/\s+/g, ' '),
        ]
      }),
    )
    expect(answers[1]).toEqual(answers[0])
    expect(answers[2]).toEqual(answers[0])
    expect(answers[0]?.[0]).toBe(200)

    // and so is the homepage of a list that is not public
    const homes = await Promise.all(
      [hidden.name, 'nobody@admin.test'].map(async (l) => {
        const r = await publicGet(`/lists/${l}/`)
        return [r.status, await r.text()]
      }),
    )
    expect(homes[0]?.[0]).toBe(404)
    expect(homes[1]).toEqual(homes[0])

    expect((await publicGet(`/lists/${closed.name}`)).status).toBe(301)
    expect((await publicGet('/lists/nothing-here')).status).toBe(404)
    expect((await publicGet('/lists/subscribe', { method: 'PUT' })).status).toBe(405)
    const page = await publicGet(`/lists/subscribe?l=${encodeURIComponent(closed.name)}`)
    expect(strip(await page.text())).toContain(`Subscribe to ${closed.name}`)
    // a token that cannot exist is asked for like any other: the page tells nothing
    expect((await publicGet('/lists/confirm?t=nonsense')).status).toBe(200)
    expect((await formPost('/lists/confirm', { t: 'nonsense' })).status).toBe(400)
  })

  test('AD-ML-009: the fourth subscribe request naming one address in an hour is answered 429', async () => {
    const reader = await person('reader')
    const list = await makeList({ settings: { archiveAccess: 'public' } })
    const asks = async () => {
      const r = await formPost('/lists/subscribe', { l: list.name, email: reader.name })
      return [r.status, r.headers.get('retry-after'), strip(await r.text())] as const
    }
    for (const _ of [1, 2, 3]) expect((await asks())[0]).toBe(200)
    const [status, retry, text] = await asks()
    expect(status).toBe(429)
    expect(retry).toBe('3600')
    expect(text).toContain('Too many requests. Try again later.')
    // another address is not affected
    const other = await formPost('/lists/subscribe', { l: list.name, email: `${unique('else')}@else.test` })
    expect(other.status).toBe(200)
  })
})

test.describe('AD-ML-006 and AD-ML-009 defects', () => {
  test('AD-ML-006 (post rules): a fourth post by one author in an hour is held like the first three', async () => {
    test.fail(
      true,
      'BUG a3-people-04: the 4th post an author sends in an hour to a moderated list is accepted by SMTP and silently dropped',
    )
    const { writer, list } = await moderated()
    for (const n of [1, 2, 3, 4]) await post(writer, [list.name], `held ${n}`)
    await expect.poll(() => heldCount(list.id), { timeout: 10_000 }).toBe(4)
  })

  test('AD-ML-009: the archive page of a list without a web archive has a title that says so', async () => {
    test.fail(true, 'BUG a3-people-05: the 404 page of a missing archive is titled "Not found archive"')
    const list = await makeList({ settings: {} })
    const res = await publicGet(`/lists/${list.name}/archive/`)
    expect(res.status).toBe(404)
    expect(await res.text()).not.toContain('<title>Not found archive</title>')
  })
})
