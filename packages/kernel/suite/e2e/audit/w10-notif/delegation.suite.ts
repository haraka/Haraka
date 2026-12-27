import type { Page } from '@playwright/test'
import {
  accountOf,
  admin,
  as,
  delegate,
  delegations,
  expect,
  fromAndSender,
  jmap,
  newUser,
  people,
  putMail,
  shot,
  signIn,
  test,
  type Who,
} from './support.ts'

const tab = (page: Page) => page.locator('.delegation')
const table = (page: Page) => page.getByRole('table', { name: 'Delegates' })
const rowOf = (page: Page, who: Who) => table(page).getByRole('row').filter({ hasText: who.username })

async function openTab(page: Page, owner: Who): Promise<void> {
  await signIn(page, owner, '#/settings/delegation')
  await expect(page.getByRole('heading', { name: 'Delegation', level: 2 })).toBeVisible()
}

/** Opens "Add a delegate", finds `who` and picks them. */
async function pick(page: Page, who: Who) {
  await page.getByRole('button', { name: 'Add a delegate' }).click()
  const add = page.getByRole('dialog', { name: 'Add a delegate' })
  await add.getByLabel('Find a person').fill(who.username)
  await add.getByRole('button', { name: who.username }).click()
  return page.getByRole('dialog', { name: `Delegate: ${who.username}` })
}

const options = (select: import('@playwright/test').Locator) => select.locator('option').allTextContents()

test('WM-DLG-001: the Delegation tab shows its title, the intro, the empty text and the add button', async ({
  page,
}) => {
  const { owner } = await people()
  await openTab(page, owner)
  await expect(
    tab(page).getByText(
      'Give an assistant access to your mail, calendars and contacts, and let them send for you. They use it with their own sign-in.',
    ),
  ).toBeVisible()
  await expect(tab(page).getByText('Nobody has access to your account.')).toBeVisible()
  await expect(table(page)).toHaveCount(0)
  await expect(tab(page).getByRole('button', { name: 'Add a delegate' })).toBeEnabled()
})

test('WM-DLG-001: with a delegate the tab shows the table with its six columns', async ({ page }) => {
  const { owner, other } = await people()
  await delegate(owner, other, { mailbox: 'lrs' }, 'as')
  await openTab(page, owner)
  await expect(table(page).getByRole('columnheader')).toHaveText([
    'Who',
    'Mail',
    'Calendars',
    'Contacts',
    'Sending',
    'Actions',
  ])
  await expect(tab(page).getByText('Nobody has access to your account.')).toHaveCount(0)
  await expect(rowOf(page, other)).toContainText('Can send as me')
})

test('WM-DLG-003: the tab says Loading… while the list loads, and shows the error when it fails', async ({ page }) => {
  const { owner } = await people()
  await signIn(page, owner, '#/settings/appearance')
  let release: () => void = () => {}
  const held = new Promise<void>((ok) => {
    release = ok
  })
  await page.route('**/jmap/api', async (route) => {
    if (!(route.request().postData() ?? '').includes('Delegation/get')) return route.fallback()
    await held
    await route.fallback()
  })
  await page.goto('/webmail/#/settings/delegation')
  await expect(tab(page).getByText('Loading…')).toBeVisible()
  release()
  await expect(tab(page).getByText('Nobody has access to your account.')).toBeVisible()

  await page.unroute('**/jmap/api')
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postData() ?? ''
    if (!body.includes('Delegation/get')) return route.fallback()
    const id = (JSON.parse(body).methodCalls as [string, unknown, string][])[0]?.[2]
    await route.fulfill({
      json: {
        methodResponses: [['error', { type: 'serverFail', description: 'The directory is down' }, id]],
        sessionState: 's',
      },
    })
  })
  await page.goto('/webmail/#/settings/appearance')
  await page.goto('/webmail/#/settings/delegation')
  await expect(tab(page).getByRole('alert')).toContainText('The directory is down')
})

test('WM-DLG-001: opening the Delegation tab by a page load (reload, bookmark) lists the delegates', async ({
  page,
}) => {
  test.fail(true, 'BUG w10-notif-04: a page load on the Delegation tab shows "connect() first" and Loading… for good')
  const { owner, other } = await people()
  await delegate(owner, other, { mailbox: 'lrs' }, 'as')
  await openTab(page, owner)
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await shot(page, 'w10-notif-04')
  await expect(rowOf(page, other)).toBeVisible()
  await expect(tab(page).getByRole('alert')).toHaveCount(0)
})

test('WM-DLG-004: the dialog finds people by name and offers them as buttons', async ({ page }) => {
  const { owner, other } = await people()
  await openTab(page, owner)
  await page.getByRole('button', { name: 'Add a delegate' }).click()
  const add = page.getByRole('dialog', { name: 'Add a delegate' })
  await expect(add.getByLabel('Find a person')).toHaveAttribute('placeholder', 'Name or address')
  await add.getByLabel('Find a person').fill(other.username.split('@')[0] as string)
  await expect(add.getByRole('list', { name: 'People' }).getByRole('button', { name: other.username })).toBeVisible()
})

test('WM-DLG-005: groups, shared accounts and the user themselves are not offered', async ({ page }) => {
  const { owner, other } = await people()
  const stamp = Date.now().toString(36)
  const group = `crew${stamp}@suite.test`
  const shared = `desk${stamp}@suite.test`
  await admin('POST', '/directory/principals', { kind: 'group', name: group, emails: [group] })
  await admin('POST', '/directory/principals', { kind: 'shared', name: shared, emails: [shared], displayName: 'Desk' })
  await openTab(page, owner)
  await page.getByRole('button', { name: 'Add a delegate' }).click()
  const add = page.getByRole('dialog', { name: 'Add a delegate' })
  const people_ = add.getByRole('list', { name: 'People' })
  const search = add.getByLabel('Find a person')
  // a search that finds the aide proves the list has loaded for each query
  for (const [text, absent] of [
    [`aide${other.username.slice(4, 9)}`, undefined],
    [`crew${stamp}`, group],
    [`desk${stamp}`, shared],
    [owner.username, owner.username],
  ] as const) {
    await search.fill(text)
    if (absent === undefined) await expect(people_.getByRole('button')).not.toHaveCount(0)
    else {
      await expect(people_.getByRole('button')).toHaveCount(0)
    }
    await expect(add.getByRole('button', { name: absent ?? '-' })).toHaveCount(0)
  }
  await search.fill(other.username)
  await expect(people_.getByRole('button', { name: other.username })).toBeVisible()
})

test('WM-DLG-006: a person picked gets the default levels, and the search box goes', async ({ page }) => {
  const { owner, other } = await people()
  await openTab(page, owner)
  const dlg = await pick(page, other)
  await expect(dlg.getByLabel('Mail')).toHaveValue('lrs')
  await expect(dlg.getByLabel('Mail').locator('option:checked')).toHaveText('Can view')
  await expect(dlg.getByLabel('Calendars').locator('option:checked')).toHaveText('No access')
  await expect(dlg.getByLabel('Contacts').locator('option:checked')).toHaveText('No access')
  await expect(dlg.getByLabel('Sending').locator('option:checked')).toHaveText('Cannot send for me')
  await expect(dlg.getByLabel('Find a person')).toHaveCount(0)
})

test('WM-DLG-007: Mail offers four levels', async ({ page }) => {
  const { owner, other } = await people()
  await openTab(page, owner)
  expect(await options((await pick(page, other)).getByLabel('Mail'))).toEqual([
    'No access',
    'Can view',
    'Can edit',
    'Can edit and share',
  ])
})

test('WM-DLG-008: Calendars offers six levels', async ({ page }) => {
  const { owner, other } = await people()
  await openTab(page, owner)
  expect(await options((await pick(page, other)).getByLabel('Calendars'))).toEqual([
    'No access',
    'Can view free/busy only',
    'Can view',
    'Can view and respond to invitations',
    'Can edit',
    'Can edit and share',
  ])
})

test('WM-DLG-009: Contacts offers four levels, and the one saved shows in the table', async ({ page }) => {
  const { owner, other } = await people()
  await openTab(page, owner)
  const dlg = await pick(page, other)
  expect(await options(dlg.getByLabel('Contacts'))).toEqual(['No access', 'Can view', 'Can edit', 'Can edit and share'])
  await dlg.getByLabel('Contacts').selectOption({ label: 'Can edit and share' })
  await dlg.getByRole('button', { name: 'Save' }).click()
  await expect(rowOf(page, other).getByRole('cell').nth(2)).toHaveText('Can edit and share')
  expect((await delegations(owner))[0]?.rights.addressbook).toBe('lrwikxtea')
})

test('WM-DLG-010: Sending offers three levels', async ({ page }) => {
  const { owner, other } = await people()
  await openTab(page, owner)
  expect(await options((await pick(page, other)).getByLabel('Sending'))).toEqual([
    'Cannot send for me',
    'Can send as me',
    'Can send on my behalf',
  ])
})

test('WM-DLG-011: Save closes the dialog, fills the row and says "Saved"', async ({ page }) => {
  const { owner, other } = await people()
  await openTab(page, owner)
  const dlg = await pick(page, other)
  await dlg.getByLabel('Mail').selectOption({ label: 'Can view' })
  await dlg.getByLabel('Calendars').selectOption({ label: 'Can edit' })
  await dlg.getByLabel('Sending').selectOption({ label: 'Can send on my behalf' })
  await dlg.getByRole('button', { name: 'Save' }).click()
  await expect(dlg).toHaveCount(0)
  const cells = rowOf(page, other).getByRole('cell')
  await expect(cells).toHaveText([
    'Can view',
    'Can edit',
    'No access',
    'Can send on my behalf',
    `Change ${other.username}`,
  ])
  await expect(tab(page).getByText(`Saved ${other.username}`)).toBeVisible()
  expect(await delegations(owner)).toMatchObject([
    { rights: { mailbox: 'lrs', calendar: 'lrswite012' }, send: 'on-behalf' },
  ])
})

test('WM-DLG-012: Save waits until a person is picked', async ({ page }) => {
  const { owner } = await people()
  await openTab(page, owner)
  await page.getByRole('button', { name: 'Add a delegate' }).click()
  await expect(
    page.getByRole('dialog', { name: 'Add a delegate' }).getByRole('button', { name: 'Save' }),
  ).toBeDisabled()
})

test('WM-DLG-013: Cancel, Escape and the backdrop close the dialog and change nothing', async ({ page }) => {
  const { owner, other } = await people()
  await openTab(page, owner)
  for (const how of ['Cancel', 'Escape', 'backdrop'] as const) {
    const dlg = await pick(page, other)
    await dlg.getByLabel('Mail').selectOption({ label: 'Can edit' })
    if (how === 'Cancel') await dlg.getByRole('button', { name: 'Cancel' }).click()
    else if (how === 'Escape') await page.keyboard.press('Escape')
    else await page.mouse.click(5, 5)
    await expect(dlg, how).toHaveCount(0)
    await expect(tab(page).getByText('Nobody has access to your account.'), how).toBeVisible()
  }
  expect(await delegations(owner)).toEqual([])
})

test('WM-DLG-014: Change opens the dialog with the current levels and a Remove button; saving updates the row', async ({
  page,
}) => {
  const { owner, other } = await people()
  await delegate(owner, other, { mailbox: 'lrswipkte', calendar: 'lrs0' }, 'on-behalf')
  await openTab(page, owner)
  await rowOf(page, other)
    .getByRole('button', { name: `Change ${other.username}` })
    .click()
  const dlg = page.getByRole('dialog', { name: `Delegate: ${other.username}` })
  await expect(dlg.getByLabel('Mail').locator('option:checked')).toHaveText('Can edit')
  await expect(dlg.getByLabel('Calendars').locator('option:checked')).toHaveText('Can view')
  await expect(dlg.getByLabel('Contacts').locator('option:checked')).toHaveText('No access')
  await expect(dlg.getByLabel('Sending').locator('option:checked')).toHaveText('Can send on my behalf')
  await expect(dlg.getByRole('button', { name: 'Remove access' })).toBeVisible()
  await expect(dlg.getByLabel('Find a person')).toHaveCount(0)
  await dlg.getByLabel('Mail').selectOption({ label: 'Can view' })
  await dlg.getByLabel('Sending').selectOption({ label: 'Can send as me' })
  await dlg.getByRole('button', { name: 'Save' }).click()
  await expect(rowOf(page, other).getByRole('cell').nth(0)).toHaveText('Can view')
  await expect(rowOf(page, other).getByRole('cell').nth(3)).toHaveText('Can send as me')
  expect(await delegations(owner)).toMatchObject([{ rights: { mailbox: 'lrs' }, send: 'as' }])
})

test('WM-DLG-015: Remove access empties the list, says "Removed" and takes the From address from the delegate', async ({
  page,
  browser,
  baseURL,
}) => {
  const { owner, other } = await people()
  await delegate(owner, other, { mailbox: 'lrs' }, 'on-behalf')
  const aide = await as(browser, other, baseURL)
  await aide.keyboard.press('c')
  await expect(
    aide.getByRole('region', { name: 'Compose' }).getByLabel('From').locator('option', { hasText: owner.username }),
  ).toHaveCount(1)
  await openTab(page, owner)
  await rowOf(page, other)
    .getByRole('button', { name: `Change ${other.username}` })
    .click()
  await page
    .getByRole('dialog', { name: `Delegate: ${other.username}` })
    .getByRole('button', { name: 'Remove access' })
    .click()
  await expect(tab(page).getByText('Nobody has access to your account.')).toBeVisible()
  await expect(tab(page).getByText(`Removed ${other.username}`)).toBeVisible()
  expect(await delegations(owner)).toEqual([])
  await aide.reload()
  await aide.keyboard.press('c')
  const from = aide.getByRole('region', { name: 'Compose' }).getByLabel('From')
  await expect(from).toBeVisible()
  await expect(from.locator('option', { hasText: owner.username })).toHaveCount(0)
  await aide.context().close()
})

test('WM-DLG-016: a delegation with no rights at all is refused, not "Saved"', async ({ page }) => {
  test.fail(true, 'BUG w10-notif-03: a delegation with no access and no sending says "Saved" but creates nothing')
  const { owner, other } = await people()
  await openTab(page, owner)
  const dlg = await pick(page, other)
  await dlg.getByLabel('Mail').selectOption({ label: 'No access' })
  await dlg.getByRole('button', { name: 'Save' }).click()
  await expect(dlg).toHaveCount(0)
  expect(await delegations(owner)).toEqual([])
  await shot(page, 'w10-notif-03')
  // either a row appears, or the page tells the person nothing was saved: it must not claim "Saved"
  await expect(tab(page).getByText(`Saved ${other.username}`)).toHaveCount(0)
})

test('WM-DLG-017: rights outside the presets show as "Custom access" and are offered as the selection', async ({
  page,
}) => {
  const { owner, other } = await people()
  const account = await accountOf(owner)
  await admin('PUT', `/accounts/${account}/shares/${other.username}`, { rights: { mailbox: 'lr' }, send: 'as' })
  await openTab(page, owner)
  await expect(rowOf(page, other).getByRole('cell').nth(0)).toHaveText('Custom access')
  await rowOf(page, other)
    .getByRole('button', { name: `Change ${other.username}` })
    .click()
  const dlg = page.getByRole('dialog', { name: `Delegate: ${other.username}` })
  await expect(dlg.getByLabel('Mail').locator('option:checked')).toHaveText('Custom access')
})

test('WM-DLG-018: when saving fails the dialog stays open and shows the error', async ({ page }) => {
  const { owner, other } = await people()
  await openTab(page, owner)
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postData() ?? ''
    if (!body.includes('Delegation/set')) return route.fallback()
    const id = (JSON.parse(body).methodCalls as [string, unknown, string][])[0]?.[2]
    await route.fulfill({
      json: {
        methodResponses: [['error', { type: 'serverFail', description: 'The directory is down' }, id]],
        sessionState: 's',
      },
    })
  })
  const dlg = await pick(page, other)
  await dlg.getByRole('button', { name: 'Save' }).click()
  await expect(dlg.getByRole('alert')).toContainText('The directory is down')
  await expect(dlg).toBeVisible()
})

test("WM-DLG-023: a delegate sees their own empty delegation list, not the owner's", async ({ page }) => {
  const { owner, other } = await people()
  await delegate(owner, other, { mailbox: 'lrswipkte' }, 'as')
  await openTab(page, other)
  await expect(tab(page).getByText('Nobody has access to your account.')).toBeVisible()
  await expect(tab(page).getByText(owner.username)).toHaveCount(0)
  expect(await delegations(other)).toEqual([])
  expect(await delegations(owner)).toHaveLength(1)
})

test('WM-DLG-020: a delegate with "send as me" sends as the owner, with no Sender header', async ({
  browser,
  baseURL,
}) => {
  const { owner, other } = await people()
  await delegate(owner, other, { mailbox: 'lrs' }, 'as')
  const aide = await as(browser, other, baseURL)
  await aide.keyboard.press('c')
  const compose = aide.getByRole('region', { name: 'Compose' })
  await compose.getByLabel('From').selectOption({ label: `${owner.username} (shared)` })
  await compose.locator('input[name=to]').fill(other.username)
  await compose.getByLabel('Subject').fill('Sent as the owner')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(aide.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
  await expect.poll(() => fromAndSender(other, 'Sent as the owner')).toEqual([`${owner.username}|`])
  await aide.context().close()
})

/** The shared account's group in the sidebar of `page`, once the account list has caught up with the new delegation. */
async function ownerGroup(page: Page, owner: Who) {
  const group = page.getByRole('region', { name: owner.username })
  await expect(async () => {
    await page.reload()
    await expect(group).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 25_000 })
  return group
}

test("WM-DLG-021: a delegate reads the owner's mail under the owner's name, and acts only as far as the level allows", async ({
  browser,
  baseURL,
}) => {
  const { owner, other } = await people()
  const [viewer, editor] = [other, await newUser('editor')]
  await putMail(owner, 'Owner mail one')
  await delegate(owner, viewer, { mailbox: 'lrs' })
  await delegate(owner, editor, { mailbox: 'lrswipkte' })
  for (const [who, edits] of [
    [viewer, false],
    [editor, true],
  ] as const) {
    const page = await as(browser, who, baseURL)
    const group = await ownerGroup(page, owner)
    await expect(group.locator('[data-shared=Inbox] .count')).toHaveText('1')
    await group.locator('[data-shared=Inbox] .folder-link').click()
    await page.locator('.row', { hasText: 'Owner mail one' }).click()
    await expect(page.locator('.thread-subject')).toHaveText('Owner mail one')
    const toolbar = page.getByRole('toolbar', { name: 'Actions' })
    const count = edits ? 1 : 0
    await expect(toolbar.getByRole('button', { name: 'Archive' }), `${who.username} Archive`).toHaveCount(count)
    await expect(toolbar.getByRole('button', { name: 'Delete' }), `${who.username} Delete`).toHaveCount(count)
    await expect(toolbar.getByRole('button', { name: 'Flag' }), `${who.username} Flag`).toHaveCount(count)
    await page.context().close()
  }
})

test('WM-DLG-022: a delegate with "Can edit" for calendars creates an event in the owner\'s calendar', async ({
  browser,
  baseURL,
}) => {
  const { owner, other } = await people()
  const guest = await newUser('guest')
  await delegate(owner, other, { mailbox: 'lrs', calendar: 'lrswite012' })
  const page = await as(browser, other, baseURL)
  const group = page.getByRole('region', { name: owner.username })
  await expect(async () => {
    await page.goto('/webmail/#/calendar')
    await expect(group).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 25_000 })
  await group.locator('.folder-link').click()
  await expect(page).toHaveURL(/#\/account\/[^/]+\/calendar\//)
  await page
    .locator('.cal-col')
    .nth(2)
    .click({ position: { x: 40, y: 300 } })
  const dlg = page.getByRole('dialog', { name: 'New event' })
  await dlg.getByLabel('Title').fill('Booked by the aide')
  await dlg.getByLabel('Participants').fill(guest.username)
  await dlg.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dlg).toHaveCount(0)
  await expect(page.locator('[aria-label*="Booked by the aide"]').first()).toBeVisible()
  const account = await accountOf(owner)
  const [events] = await jmap(
    owner,
    [['CalendarEvent/query', { accountId: account, filter: { text: 'Booked by the aide' } }, 'q']],
    ['urn:ietf:params:jmap:calendars'],
  )
  expect(events?.ids).toHaveLength(1)
  // the invitation the guest received names the aide as the one who sent it for the owner (RFC 5545 SENT-BY)
  const gaccount = await accountOf(guest)
  const calendars = ['urn:ietf:params:jmap:calendars']
  await expect
    .poll(
      async () =>
        (
          await jmap(
            guest,
            [['CalendarEvent/query', { accountId: gaccount, filter: { text: 'Booked by the aide' } }, 'q']],
            calendars,
          )
        )[0]?.ids.length,
    )
    .toBe(1)
  const [, theirs] = await jmap(
    guest,
    [
      ['CalendarEvent/query', { accountId: gaccount, filter: { text: 'Booked by the aide' } }, 'q'],
      [
        'CalendarEvent/get',
        { accountId: gaccount, '#ids': { resultOf: 'q', name: 'CalendarEvent/query', path: '/ids' } },
        'g',
      ],
    ],
    calendars,
  )
  expect(theirs?.list[0]).toMatchObject({
    organizerCalendarAddress: `mailto:${owner.username}`,
    sentBy: other.username,
  })
  await page.context().close()
})

test('WM-DLG-021: a delegate who can only view is not offered Flag on a message either', async ({
  browser,
  baseURL,
}) => {
  test.fail(
    true,
    'BUG w10-notif-05: the Flag button on a message card shows for a view-only delegate and answers "Flagged 1 conversation; 1 not updated"',
  )
  const { owner, other } = await people()
  const id = await putMail(owner, 'Owner mail two')
  await delegate(owner, other, { mailbox: 'lrs' })
  const page = await as(browser, other, baseURL)
  const group = await ownerGroup(page, owner)
  await group.locator('[data-shared=Inbox] .folder-link').click()
  await page.locator('.row', { hasText: 'Owner mail two' }).click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  const flag = page.locator('.message.expanded .card-tools').getByRole('button', { name: 'Flag' })
  await shot(page, 'w10-notif-05')
  await expect(flag).toHaveCount(0)
  expect(id).toBeTruthy()
})
