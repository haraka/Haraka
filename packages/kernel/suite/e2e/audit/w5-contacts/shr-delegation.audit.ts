import type { Page } from '@playwright/test'
import { bug, delegationCall, evidence, fromAndSender, newGroup, newPerson, principalOf, test } from './shr-support.ts'
import { expect, Jmap, newUser, unique } from './support.ts'

const table = (page: Page) => page.getByRole('table', { name: 'Delegates' })
const none = (page: Page) => page.getByText('Nobody has access to your account.')

async function delegations(
  j: Jmap,
): Promise<{ principalId: string; rights: Record<string, string>; send: string | null }[]> {
  return (await delegationCall(j, 'Delegation/get', { ids: null })).list.filter(
    (x: { principalId: string }) => x.principalId !== 'anyone',
  )
}

/** Leaves Settings and comes back to Delegation, which loads the list again. */
async function reopenDelegation(page: Page): Promise<void> {
  await page.getByRole('button', { name: '← Back to mail' }).click()
  await openDelegation(page)
}

/** Settings → Delegation, the way a person gets there. */
async function openDelegation(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Delegation' }).click()
  await expect(page.getByRole('heading', { name: 'Delegation', level: 2 })).toBeVisible()
}

test('WM-SHR-027: the Delegation tab explains itself, says when nobody has access and lists delegates in a table', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr027')
  const dana = await newPerson('dele', 'Dele Gate')
  const j = await Jmap.as(owner)
  await signIn(owner)
  await openDelegation(page)
  await expect(page.getByRole('heading', { name: 'Delegation', level: 2 })).toBeVisible()
  await expect(
    page.getByText(
      'Give an assistant access to your mail, calendars and contacts, and let them send for you. They use it with their own sign-in.',
    ),
  ).toBeVisible()
  await expect(none(page)).toBeVisible()
  await expect(table(page)).toHaveCount(0)

  await delegationCall(j, 'Delegation/set', {
    create: {
      d: {
        principalId: await principalOf(j, dana.username),
        rights: { mailbox: 'lrs', calendar: 'lrswite012' },
        send: 'on-behalf',
      },
    },
  })
  await reopenDelegation(page)
  await expect(table(page)).toBeVisible()
  await expect(none(page)).toHaveCount(0)
  await expect(table(page).getByRole('columnheader')).toHaveText([
    'Who',
    'Mail',
    'Calendars',
    'Contacts',
    'Sending',
    'Actions',
  ])
  const row = table(page).getByRole('row').filter({ hasText: dana.username })
  await expect(row.getByRole('rowheader')).toHaveText(`Dele Gate <${dana.username}>`)
  await expect(row.getByRole('cell')).toHaveText([
    'Can view',
    'Can edit',
    'No access',
    'Can send on my behalf',
    `Change Dele Gate <${dana.username}>`,
  ])
})

test('WM-SHR-027: a server without delegation says so', async ({ page, signIn }) => {
  const owner = await newUser('shr027u')
  await page.route(/\/(\.well-known\/jmap|jmap\/session)/, async (route) => {
    const res = await route.fetch()
    const session = (await res.json()) as { capabilities: Record<string, unknown> }
    delete session.capabilities['https://harakamail.com/jmap/delegation']
    await route.fulfill({ response: res, json: session })
  })
  await signIn(owner)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Delegation' }).click()
  await expect(page.getByText('This server does not offer delegation.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add a delegate' })).toHaveCount(0)
})

test('WM-SHR-028: a delegate is found among people, given levels for Mail, Calendars and Contacts and Sending, and saved', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr028')
  const tag = unique('dlg028')
  const bob = await newPerson(`${tag}p`, 'Delly Gate')
  const group = await newGroup(`${tag}g`)
  const j = await Jmap.as(owner)
  await signIn(owner)
  await openDelegation(page)
  await page.getByRole('button', { name: 'Add a delegate' }).click()
  const add = page.getByRole('dialog', { name: 'Add a delegate' })
  // people only: a group that matches is not offered
  await add.getByLabel('Find a person').fill(tag)
  await expect(add.getByRole('listitem')).toHaveCount(1)
  await expect(add.getByRole('button', { name: group.name })).toHaveCount(0)
  await add.getByRole('button', { name: `Delly Gate <${bob.username}>` }).click()
  const dlg = page.getByRole('dialog', { name: `Delegate: Delly Gate <${bob.username}>` })
  await dlg.getByLabel('Mail').selectOption({ label: 'Can edit' })
  await dlg.getByLabel('Calendars').selectOption({ label: 'Can view' })
  await dlg.getByLabel('Contacts').selectOption({ label: 'Can edit and share' })
  await dlg.getByLabel('Sending').selectOption({ label: 'Can send as me' })
  await dlg.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText(`Saved Delly Gate <${bob.username}>`)).toBeVisible()
  const row = table(page).getByRole('row').filter({ hasText: bob.username })
  await expect(row.getByRole('cell')).toHaveText([
    'Can edit',
    'Can view',
    'Can edit and share',
    'Can send as me',
    /^Change/,
  ])
  const [stored] = await delegations(j)
  expect(stored).toMatchObject({
    principalId: await principalOf(j, bob.username),
    rights: { mailbox: 'lrswipkte', calendar: 'lrs0', addressbook: 'lrwikxtea' },
    send: 'as',
  })
})

test('WM-SHR-029: Save waits for a person, Cancel closes, Mail starts at Can view and unknown rights read Custom access', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr029')
  const odd = await newPerson('oddd', 'Odd Delegate')
  const j = await Jmap.as(owner)
  await signIn(owner)
  await openDelegation(page)
  await page.getByRole('button', { name: 'Add a delegate' }).click()
  const add = page.getByRole('dialog', { name: 'Add a delegate' })
  await expect(add.getByRole('button', { name: 'Save' })).toBeDisabled()
  await expect(add.getByLabel('Mail')).toHaveValue('lrs')
  await expect(add.getByLabel('Mail').locator('option:checked')).toHaveText('Can view')
  await expect(add.getByLabel('Calendars').locator('option:checked')).toHaveText('No access')
  await expect(add.getByLabel('Contacts').locator('option:checked')).toHaveText('No access')
  await expect(add.getByLabel('Sending').locator('option:checked')).toHaveText('Cannot send for me')
  await add.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await delegations(j)).toEqual([])

  // rights set elsewhere that match no level
  await delegationCall(j, 'Delegation/set', {
    create: { d: { principalId: await principalOf(j, odd.username), rights: { mailbox: 'lrw' }, send: null } },
  })
  await reopenDelegation(page)
  const row = table(page).getByRole('row').filter({ hasText: odd.username })
  await expect(row.getByRole('cell').first()).toHaveText('Custom access')
  await row.getByRole('button', { name: /^Change/ }).click()
  const dlg = page.getByRole('dialog', { name: /^Delegate:/ })
  await expect(dlg.getByLabel('Mail').locator('option:checked')).toHaveText('Custom access')
  await expect(dlg.getByRole('button', { name: 'Save' })).toBeEnabled()
})

test('WM-SHR-029: saving a delegate with no access and no sending does not say Saved', async ({ page, signIn }) => {
  bug(
    'w5-contacts-SHR-06: the Delegation dialog says "Saved <name>" when nothing was saved (every level No access, Cannot send for me)',
  )
  const owner = await newUser('shr029n')
  const bob = await newPerson('nothing', 'Nada Person')
  const j = await Jmap.as(owner)
  await signIn(owner)
  await openDelegation(page)
  await page.getByRole('button', { name: 'Add a delegate' }).click()
  const add = page.getByRole('dialog', { name: 'Add a delegate' })
  await add.getByLabel('Find a person').fill('Nada Person')
  await add.getByRole('button', { name: `Nada Person <${bob.username}>` }).click()
  const dlg = page.getByRole('dialog', { name: /^Delegate:/ })
  await dlg.getByLabel('Mail').selectOption({ label: 'No access' })
  await dlg.getByRole('button', { name: 'Save' }).click()
  expect(await delegations(j)).toEqual([])
  await expect(page.getByText(/^Saved /)).toBeVisible()
  await evidence(page, 'w5-contacts-SHR-06')
  await expect(page.getByText(/^Saved /)).toHaveCount(0)
})

test('WM-SHR-030: a delegate is changed, then removed; the person loses the address on their next load', async ({
  page,
  signIn,
  open,
}) => {
  const owner = await newUser('shr030')
  const bob = await newPerson('rem', 'Remo Ved')
  const j = await Jmap.as(owner)
  const jb = await Jmap.as(bob)
  await delegationCall(j, 'Delegation/set', {
    create: { d: { principalId: await principalOf(j, bob.username), rights: { mailbox: 'lrs' }, send: 'on-behalf' } },
  })
  await signIn(owner)
  await openDelegation(page)
  const label = `Remo Ved <${bob.username}>`
  const row = table(page).getByRole('row').filter({ hasText: bob.username })
  await row.getByRole('button', { name: `Change ${label}` }).click()
  const dlg = page.getByRole('dialog', { name: `Delegate: ${label}` })
  await expect(dlg.getByLabel('Mail').locator('option:checked')).toHaveText('Can view')
  await expect(dlg.getByLabel('Sending').locator('option:checked')).toHaveText('Can send on my behalf')
  await expect(dlg.getByRole('button', { name: 'Save' })).toBeEnabled()
  await dlg.getByLabel('Mail').selectOption({ label: 'Can edit' })
  await dlg.getByRole('button', { name: 'Save' }).click()
  await expect(row.getByRole('cell').first()).toHaveText('Can edit')
  expect((await delegations(j))[0]?.rights.mailbox).toBe('lrswipkte')

  const other = await open(bob)
  await other.keyboard.press('c')
  const from = other.getByRole('region', { name: 'Compose' }).getByLabel('From')
  await expect(from.locator('option', { hasText: owner.username })).toHaveCount(1)

  await row.getByRole('button', { name: `Change ${label}` }).click()
  await page
    .getByRole('dialog', { name: `Delegate: ${label}` })
    .getByRole('button', { name: 'Remove access' })
    .click()
  await expect(page.getByText(`Removed ${label}`)).toBeVisible()
  await expect(none(page)).toBeVisible()
  await expect(table(page)).toHaveCount(0)
  expect(await delegations(j)).toEqual([])
  await other.reload()
  await other.keyboard.press('c')
  const again = other.getByRole('region', { name: 'Compose' }).getByLabel('From')
  await expect(again).toBeVisible()
  await expect(again.locator('option', { hasText: owner.username })).toHaveCount(0)
  void jb
})

test('WM-SHR-032: a delegation to everyone is not listed', async ({ page, signIn }) => {
  const owner = await newUser('shr032')
  const j = await Jmap.as(owner)
  // every account starts with a free/busy delegation to everyone
  const all = (await delegationCall(j, 'Delegation/get', { ids: null })).list as {
    principalId: string
    rights: unknown
  }[]
  expect(all.map((d) => d.principalId)).toEqual(['anyone'])
  await signIn(owner)
  await openDelegation(page)
  await expect(none(page)).toBeVisible()
  await expect(table(page)).toHaveCount(0)
})

test('WM-SHR-027: the Delegation tab opened by its link shows the list', async ({ page, signIn }) => {
  bug('w5-contacts-SHR-07: opening or reloading #/settings/delegation shows "connect() first" and Loading… for good')
  const owner = await newUser('shr027d')
  await signIn(owner, '#/settings/delegation')
  await expect(page.getByRole('alert').or(none(page))).toBeVisible()
  await evidence(page, 'w5-contacts-SHR-07')
  await expect(none(page)).toBeVisible()
})

test('WM-SHR-031: a delegate sends on behalf: From the owner, Sender the delegate', async ({ open }) => {
  const owner = await newUser('shr031o')
  const bob = await newUser('shr031b')
  const [j, jb] = [await Jmap.as(owner), await Jmap.as(bob)]
  await delegationCall(j, 'Delegation/set', {
    create: { d: { principalId: await principalOf(j, bob.username), rights: { mailbox: 'lrs' }, send: 'on-behalf' } },
  })
  const page = await open(bob)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.getByLabel('From').selectOption({ label: `${owner.username} (shared)` })
  await compose.locator('input[name=to]').fill(bob.username)
  await compose.getByLabel('Subject').fill('Sent for the owner')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
  await expect.poll(() => fromAndSender(jb, 'Sent for the owner')).toEqual([`${owner.username}|${bob.username}`])
})
