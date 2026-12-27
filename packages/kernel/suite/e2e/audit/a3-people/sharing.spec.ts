import { expect, type Locator, type Page, test } from '@playwright/test'
import {
  Mailbox,
  OPERATOR,
  operatorApi,
  person,
  post,
  signIn,
  TENANT,
  TENANT_ADMIN,
  unique,
  url,
  watchErrors,
} from './support.ts'
import { sendMail } from '../../../test/admin-ui/support/smtp.ts'

const toast = (page: Page, text: string | RegExp) => page.getByRole('status').filter({ hasText: text })
const asOperator = (page: Page) => signIn(page, OPERATOR.username, OPERATOR.password)
const accountPage = (page: Page, id: string) => page.goto(`/admin/#/accounts/${encodeURIComponent(id)}`)
const mxPort = () => Number(process.env.ADMIN_E2E_MX)

async function sharedMailbox(prefix: string) {
  const { directory } = await operatorApi()
  const name = `${unique(prefix)}@admin.test`
  return directory.createPrincipal({ kind: 'shared', name, emails: [name] })
}

const optionsOf = (select: Locator) => select.locator('option').allTextContents()

test.describe('sharing', () => {
  test('AD-SHR-002: access goes to a person, a group or everyone in the tenant, and those people then reach the mailbox', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const box = await sharedMailbox('team')
    const ann = await person('ann')
    const bob = await person('bob')
    const groupName = `${unique('crew')}@admin.test`
    await directory.createPrincipal({ kind: 'group', name: groupName, emails: [groupName], members: [bob.id] })
    const outsider = await person('outsider')
    await asOperator(page)
    await accountPage(page, box.id)
    const card = page.getByRole('region', { name: 'Who can use this mailbox' })
    const table = card.getByRole('table', { name: 'Access' })

    // a person
    await card.getByLabel('Person or group (address)').fill(ann.name)
    await card.getByRole('button', { name: 'Save access' }).click()
    await expect(toast(page, `Saved access for ${ann.name}`)).toBeVisible()
    const annRow = table.getByRole('row').filter({ hasText: ann.name })
    await expect(annRow).toContainText('Can read, file and delete')
    await expect(annRow).toContainText('Can view')
    await expect(annRow).toContainText('Send as this account')
    // a group
    await card.getByLabel('Person or group (address)').fill(groupName)
    await card.getByRole('button', { name: 'Save access' }).click()
    await expect(table.getByRole('row').filter({ hasText: `Group ${groupName}` })).toBeVisible()
    // everyone in the tenant: the address is not needed
    await card.getByRole('checkbox', { name: 'Everyone in the tenant instead' }).check()
    await card.getByLabel('Mail').selectOption({ label: 'Can read' })
    await card.getByRole('button', { name: 'Save access' }).click()
    await expect(table.getByRole('row').filter({ hasText: 'Everyone in the tenant' })).toContainText('Can read')

    // the server stored it: each of them reads what arrives in the shared mailbox, a person of another tenant does not
    await sendMail({ port: mxPort(), from: 'outside@ext.test', to: [box.name], subject: 'for the team' })
    for (const who of [ann, bob, outsider]) await new Mailbox(who).waitFor('for the team', box.account as string)
    const acme = (await directory.principals({ search: 'worker@acme.test' })).items[0]
    expect(acme?.tenant).toBe(TENANT.id)
    await expect(
      new Mailbox({ name: 'worker@acme.test', password: 'worker-password' }).messages(box.account as string),
    ).resolves.toEqual([])
    expect(errors).toEqual([])
  })

  test('AD-SHR-003: each kind offers its levels in plain words; rights set elsewhere read as Custom', async ({
    page,
  }) => {
    const { directory, sharing } = await operatorApi()
    const box = await sharedMailbox('levels')
    const ann = await person('lvl')
    await asOperator(page)
    await accountPage(page, box.id)
    const card = page.getByRole('region', { name: 'Who can use this mailbox' })
    await expect(card).toContainText('Members use this mailbox with their own sign-in; it has no password of its own.')
    expect(await optionsOf(card.getByLabel('Mail'))).toEqual([
      'No access',
      'Can read',
      'Can read, file and delete',
      'Full control, including sharing',
    ])
    expect(await optionsOf(card.getByLabel('Calendars'))).toEqual([
      'No access',
      'Can see free/busy only',
      'Can view',
      'Can edit and respond to invitations',
      'Full control, including sharing',
    ])
    expect(await optionsOf(card.getByLabel('Contacts'))).toEqual([
      'No access',
      'Can view',
      'Can edit',
      'Full control, including sharing',
    ])
    expect(await optionsOf(card.getByLabel('Sending'))).toEqual([
      'Cannot send',
      'Send as this account',
      'Send on behalf of this account',
    ])
    // free/busy and full control through the page
    await card.getByLabel('Person or group (address)').fill(ann.name)
    await card.getByLabel('Mail').selectOption({ label: 'Full control, including sharing' })
    await card.getByLabel('Calendars').selectOption({ label: 'Can see free/busy only' })
    await card.getByLabel('Contacts').selectOption({ label: 'Full control, including sharing' })
    await card.getByLabel('Sending').selectOption({ label: 'Cannot send' })
    await card.getByRole('button', { name: 'Save access' }).click()
    const row = card.getByRole('row').filter({ hasText: ann.name })
    await expect(row).toContainText('Full control, including sharing')
    await expect(row).toContainText('Can see free/busy only')
    await expect(row).toContainText('Cannot send')
    // rights letters no level matches show as they are, and stay when the row is opened for change
    await sharing.setShare(box.account as string, ann.id, { rights: { mailbox: 'lrswi' }, send: null })
    await page.reload()
    const custom = card.getByRole('row').filter({ hasText: ann.name })
    await expect(custom).toContainText('Custom (lrswi)')
    await custom.getByRole('button', { name: `Change access for ${ann.name}` }).click()
    expect(await optionsOf(card.getByLabel('Mail'))).toContain('Custom (lrswi)')
    await expect(card.getByLabel('Mail')).toHaveValue('lrswi')
    await directory.deletePrincipal(box.id)
  })

  test('AD-SHR-004: the sending right decides whether the delegate may send as the account, and how the mail reads', async ({
    page,
  }) => {
    const { sharing } = await operatorApi()
    const box = await sharedMailbox('send')
    const dee = await person('dee')
    const rec = await person('rec')
    await asOperator(page)
    await accountPage(page, box.id)
    const card = page.getByRole('region', { name: 'Who can use this mailbox' })
    const give = async (right: string) => {
      const row = card.getByRole('row').filter({ hasText: dee.name })
      if (await row.count()) await row.getByRole('button', { name: `Change access for ${dee.name}` }).click()
      else await card.getByLabel('Person or group (address)').fill(dee.name)
      await card.getByLabel('Sending').selectOption({ label: right })
      await card.getByRole('button', { name: 'Save access' }).click()
      await expect(card.getByRole('row').filter({ hasText: dee.name })).toContainText(right)
    }
    const send = (subject: string) =>
      sendMail({
        port: Number(process.env.ADMIN_E2E_SUBMISSION),
        from: box.name,
        to: [rec.name],
        auth: { username: dee.name, password: dee.password },
        subject,
      })
    await give('Cannot send')
    await expect(send('refused')).rejects.toThrow(/not an address you may send as/)
    await give('Send as this account')
    await send('as the account')
    await give('Send on behalf of this account')
    await send('on behalf')
    const asAccount = await new Mailbox(rec).waitFor('as the account', undefined, ['From', 'Sender'])
    expect(asAccount.headers.From).toContain(box.name)
    expect(asAccount.headers.Sender).toBeNull()
    const onBehalf = await new Mailbox(rec).waitFor('on behalf', undefined, ['From', 'Sender'])
    expect(onBehalf.headers.From).toContain(box.name)
    expect(onBehalf.headers.Sender).toContain(dee.name)
    expect(await new Mailbox(rec).subjects()).not.toContain('refused')
    expect(sharing).toBeDefined()
  })

  test('AD-SHR-005: Change opens the form for that row, Cancel goes back, saving every level at "No access" removes the share', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const box = await sharedMailbox('change')
    const ann = await person('chg')
    await asOperator(page)
    await accountPage(page, box.id)
    const card = page.getByRole('region', { name: 'Who can use this mailbox' })
    await card.getByLabel('Person or group (address)').fill(ann.name)
    await card.getByRole('button', { name: 'Save access' }).click()
    const row = card.getByRole('row').filter({ hasText: ann.name })
    await expect(row).toBeVisible()
    await expect(card.getByRole('heading', { name: 'Give access' })).toBeVisible()

    await row.getByRole('button', { name: `Change access for ${ann.name}` }).click()
    await expect(card.getByRole('heading', { name: `Change access for ${ann.name}` })).toBeVisible()
    await expect(card.getByLabel('Person or group (address)')).toHaveCount(0)
    await expect(card.getByLabel('Mail')).toHaveValue('lrswipkte')
    await card.getByLabel('Mail').selectOption({ label: 'Can read' })
    await card.getByRole('button', { name: 'Cancel' }).click()
    await expect(card.getByRole('heading', { name: 'Give access' })).toBeVisible()
    await expect(row).toContainText('Can read, file and delete')

    await row.getByRole('button', { name: `Change access for ${ann.name}` }).click()
    await card.getByLabel('Mail').selectOption({ label: 'Can read' })
    await card.getByRole('button', { name: 'Save access' }).click()
    await expect(toast(page, `Saved access for ${ann.name}`)).toBeVisible()
    await expect(row).toContainText('Can read')
    await expect(row).not.toContainText('file and delete')

    await row.getByRole('button', { name: `Change access for ${ann.name}` }).click()
    await card.getByLabel('Mail').selectOption({ label: 'No access' })
    await card.getByLabel('Calendars').selectOption({ label: 'No access' })
    await card.getByLabel('Contacts').selectOption({ label: 'No access' })
    await card.getByLabel('Sending').selectOption({ label: 'Cannot send' })
    await card.getByRole('button', { name: 'Save access' }).click()
    await expect(toast(page, `Removed access for ${ann.name}`)).toBeVisible()
    await expect(row).toHaveCount(0)
    expect(Object.values((await new Mailbox(ann).session()).accounts).map((a) => a.name)).not.toContain(box.name)

    // Remove asks first, and removes everything
    await card.getByLabel('Person or group (address)').fill(ann.name)
    await card.getByRole('button', { name: 'Save access' }).click()
    await row.getByRole('button', { name: 'Remove' }).click()
    await expect(row).toContainText(`Remove all access for ${ann.name}?`)
    await row.getByRole('button', { name: 'Confirm' }).click()
    await expect(toast(page, `Removed access for ${ann.name}`)).toBeVisible()
    await expect(row).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test('AD-SHR-006: refusals name what is allowed: empty, unknown, another tenant, a list, the owner, nothing chosen', async ({
    page,
  }) => {
    const { directory } = await operatorApi()
    const box = await sharedMailbox('refuse')
    const other = unique('x').toLowerCase()
    await directory.putTenant({ id: other, name: 'Elsewhere' })
    await directory.putDomain({ name: `${other}.test`, tenant: other, kind: 'local' })
    const stranger = await directory.createPrincipal({
      name: `s@${other}.test`,
      emails: [`s@${other}.test`],
      tenant: other,
    })
    const list = `${unique('lst')}@admin.test`
    await directory.createPrincipal({ kind: 'list', name: list, emails: [list] })
    await asOperator(page)
    await accountPage(page, box.id)
    const card = page.getByRole('region', { name: 'Who can use this mailbox' })
    const alert = card.getByRole('alert')
    const save = card.getByRole('button', { name: 'Save access' })
    const who = card.getByLabel('Person or group (address)')
    await who.fill('')
    await save.click()
    await expect(alert).toHaveText('Enter the address of a person or a group.')
    await who.fill('not an address')
    await save.click()
    await expect(alert).toHaveText('Enter the address of a person or a group.')
    for (const target of [stranger.name, `nobody-${unique('n')}@admin.test`, list]) {
      await who.fill(target)
      await save.click()
      await expect(alert).toHaveText(
        `${target} cannot be given access: only people and groups of this account's tenant can.`,
      )
    }
    // nothing chosen: no level, no send right
    const me = await person('refuse-ok')
    await who.fill(me.name)
    await card.getByLabel('Mail').selectOption({ label: 'No access' })
    await card.getByLabel('Calendars').selectOption({ label: 'No access' })
    await card.getByLabel('Sending').selectOption({ label: 'Cannot send' })
    await save.click()
    await expect(alert).toHaveText('Choose some access or a send right.')
    expect((await (await operatorApi()).sharing.shares(box.account as string)).items.map((s) => s.grantee)).toEqual([
      'anyone',
    ])

    // the owner of a person's account
    await accountPage(page, me.id)
    const delegation = page.getByRole('region', { name: 'Delegation' })
    await delegation.getByLabel('Person or group (address)').fill(me.name)
    await delegation.getByLabel('Mail').selectOption({ label: 'Can read' })
    await delegation.getByRole('button', { name: 'Save access' }).click()
    await expect(delegation.getByRole('alert')).toContainText('owner')
    await directory.deletePrincipal(stranger.id)
    await directory.deleteDomain(`${other}.test`)
    await directory.deleteTenant(other)
  })

  test('AD-SHR-007: "each person keeps their own" and "everyone shares one" read/unread state decide what a colleague sees', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const box = await sharedMailbox('seen')
    const { sharing } = await operatorApi()
    const dee = await person('seen-dee')
    const eve = await person('seen-eve')
    for (const p of [dee, eve])
      await sharing.setShare(box.account as string, p.id, { rights: { mailbox: 'lrswipkte' }, send: null })
    await asOperator(page)
    await accountPage(page, box.id)
    const card = page.getByRole('region', { name: 'Who can use this mailbox' })
    // set before anyone has opened the mailbox
    await expect(card.getByLabel('Everyone shares one read/unread state')).toBeChecked()
    await card.getByLabel('Each person keeps their own read/unread state').check()
    await card.getByRole('button', { name: 'Save read/unread setting' }).click()
    await expect(toast(page, 'Saved the read/unread setting')).toBeVisible()
    await page.reload()
    await expect(card.getByLabel('Each person keeps their own read/unread state')).toBeChecked()
    const markSeen = async (reader: { name: string; password: string }, account: string, subject: string) => {
      const mail = new Mailbox(reader)
      const m = await mail.waitFor(subject, account)
      await mail.markSeen(account, m.id)
    }
    const seenBy = async (reader: { name: string; password: string }, account: string, subject: string) =>
      (await new Mailbox(reader).waitFor(subject, account)).seen
    await sendMail({ port: mxPort(), from: 'outside@ext.test', to: [box.name], subject: 'per person' })
    await markSeen(dee, box.account as string, 'per person')
    expect(await seenBy(dee, box.account as string, 'per person')).toBe(true)
    expect(await seenBy(eve, box.account as string, 'per person')).toBe(false)

    // a team mailbox starts on one shared state
    const team = await sharedMailbox('seen-default')
    for (const p of [dee, eve])
      await sharing.setShare(team.account as string, p.id, { rights: { mailbox: 'lrswipkte' }, send: null })
    await sendMail({ port: mxPort(), from: 'outside@ext.test', to: [team.name], subject: 'one state' })
    await markSeen(dee, team.account as string, 'one state')
    expect(await seenBy(eve, team.account as string, 'one state')).toBe(true)
    expect(errors).toEqual([])
  })

  test('AD-SHR-008: on a person the card is "Delegation", empty at first, and a delegate reads the mail and sends on behalf', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const boss = await person('boss')
    const pa = await person('pa')
    const rec = await person('rec')
    await post(rec, [boss.name], 'For the boss')
    await new Mailbox(boss).waitFor('For the boss')
    await asOperator(page)
    await accountPage(page, boss.id)
    const card = page.getByRole('region', { name: 'Delegation' })
    await expect(card).toContainText(`People who may use ${boss.name}'s mail, calendars and contacts, and send for it.`)
    // nobody but the tenant's free/busy default (the same row a shared mailbox starts with)
    await expect(card.getByRole('table', { name: 'Access' }).getByRole('row')).toHaveCount(2)
    await expect(card.getByRole('row').filter({ hasText: 'Everyone in the tenant' })).toContainText(
      'Can see free/busy only',
    )
    await expect(page.getByRole('region', { name: 'Who can use this mailbox' })).toHaveCount(0)
    await card.getByLabel('Person or group (address)').fill(pa.name)
    await card.getByLabel('Mail').selectOption({ label: 'Can read' })
    await card.getByLabel('Sending').selectOption({ label: 'Send on behalf of this account' })
    await card.getByRole('button', { name: 'Save access' }).click()
    await expect(card.getByRole('row').filter({ hasText: pa.name })).toContainText('Can read')
    expect((await new Mailbox(pa).messages(boss.account as string)).map((m) => m.subject)).toContain('For the boss')
    await sendMail({
      port: Number(process.env.ADMIN_E2E_SUBMISSION),
      from: boss.name,
      to: [rec.name],
      auth: { username: pa.name, password: pa.password },
      subject: 'sent for the boss',
    })
    const got = await new Mailbox(rec).waitFor('sent for the boss', undefined, ['Sender'])
    expect(got.from).toBe(boss.name)
    expect(got.headers.Sender).toContain(pa.name)
    expect(errors).toEqual([])
  })

  test("AD-SHR-009: a tenant admin shares its own tenant's accounts and is refused another tenant's", async ({
    browser,
  }) => {
    const { directory } = await operatorApi()
    const tenant = unique('y').toLowerCase()
    await directory.putTenant({ id: tenant, name: 'Yonder' })
    await directory.putDomain({ name: `${tenant}.test`, tenant, kind: 'local' })
    const foreign = await directory.createPrincipal({ name: `f@${tenant}.test`, emails: [`f@${tenant}.test`], tenant })
    const mine = await directory.createPrincipal({
      kind: 'shared',
      name: `${unique('tshared')}@${TENANT.domain}`,
      emails: [`${unique('tshared')}@${TENANT.domain}`],
      tenant: TENANT.id,
    })
    const worker = (await directory.principals({ search: 'worker@acme.test' })).items[0]
    const context = await browser.newContext({ baseURL: url() })
    const page = await context.newPage()
    const errors = watchErrors(page)
    await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
    await accountPage(page, mine.id)
    const card = page.getByRole('region', { name: 'Who can use this mailbox' })
    await card.getByLabel('Person or group (address)').fill(worker?.name as string)
    await card.getByRole('button', { name: 'Save access' }).click()
    await expect(card.getByRole('row').filter({ hasText: 'worker@acme.test' })).toContainText(
      'Can read, file and delete',
    )
    await card.getByLabel('Each person keeps their own read/unread state').check()
    await card.getByRole('button', { name: 'Save read/unread setting' }).click()
    await expect(toast(page, 'Saved the read/unread setting')).toBeVisible()
    expect(errors).toEqual([])

    const asAdmin = await operatorApi(TENANT_ADMIN)
    await expect(asAdmin.sharing.shares(foreign.account as string)).rejects.toMatchObject({ status: 404 })
    await expect(
      asAdmin.sharing.setShare(foreign.account as string, worker?.id as string, {
        rights: { mailbox: 'lr' },
        send: null,
      }),
    ).rejects.toMatchObject({ status: 404 })
    await expect(asAdmin.sharing.setSeen(foreign.account as string, 'shared')).rejects.toMatchObject({ status: 404 })
    await context.close()
    await directory.deletePrincipal(mine.id)
    await directory.deletePrincipal(foreign.id)
    await directory.deleteDomain(`${tenant}.test`)
    await directory.deleteTenant(tenant)
  })

  test('AD-SHR-007 (switched after use): changing the read/unread mode of a mailbox already in use applies', async ({
    page,
  }) => {
    test.fail(true, 'BUG a3-people-01: a read/unread mode saved after the mailbox was first opened is not applied')
    const box = await sharedMailbox('seen-late')
    const { sharing } = await operatorApi()
    const dee = await person('late-dee')
    const eve = await person('late-eve')
    for (const p of [dee, eve])
      await sharing.setShare(box.account as string, p.id, { rights: { mailbox: 'lrswipkte' }, send: null })
    // both colleagues open the mailbox while it is still on the team default (one shared state)
    await sendMail({ port: mxPort(), from: 'outside@ext.test', to: [box.name], subject: 'before the change' })
    await new Mailbox(dee).waitFor('before the change', box.account as string)
    await new Mailbox(eve).waitFor('before the change', box.account as string)
    await asOperator(page)
    await accountPage(page, box.id)
    const card = page.getByRole('region', { name: 'Who can use this mailbox' })
    await card.getByLabel('Each person keeps their own read/unread state').check()
    await card.getByRole('button', { name: 'Save read/unread setting' }).click()
    await expect(toast(page, 'Saved the read/unread setting')).toBeVisible()
    await sendMail({ port: mxPort(), from: 'outside@ext.test', to: [box.name], subject: 'after the change' })
    const mail = new Mailbox(dee)
    const m = await mail.waitFor('after the change', box.account as string)
    await mail.markSeen(box.account as string, m.id)
    expect((await new Mailbox(eve).waitFor('after the change', box.account as string)).seen).toBe(false)
  })
})
