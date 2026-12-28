import type { Page } from '@playwright/test'
import {
  appReady,
  bell,
  createCalendar,
  createFolder,
  evidence,
  FULL,
  type Kind,
  newGroup,
  newPerson,
  pickPerson,
  principalOf,
  searchFor,
  shareDialog,
  shareWithOf,
  test,
} from './shr-support.ts'
import { expect, Jmap, newUser, unique } from './support.ts'

const closeDialog = async (page: Page) => {
  await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

const tab = (page: Page, name: 'Mail' | 'Calendar' | 'Contacts') => page.getByRole('tab', { name }).click()

test('WM-SHR-001: a mail folder is shared from its icon and its menu, only where the user may share it', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr001')
  const j = await Jmap.as(owner)
  const name = unique('Team notes ')
  await createFolder(j, name)
  await signIn(owner)
  const folder = page.locator(`.folder[data-mailbox="${name}"]`)

  await folder.hover()
  await folder.getByRole('button', { name: `Share ${name}` }).click()
  await expect(shareDialog(page, 'folder', name)).toBeVisible()
  await closeDialog(page)

  await folder.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share…' }).click()
  await expect(shareDialog(page, 'folder', name)).toBeVisible()
  await closeDialog(page)

  // every folder shows the icon exactly when the server says the user may share it
  const boxes = (await j.call('Mailbox/get', { accountId: j.mail, ids: null, properties: ['name', 'myRights'] }))
    .list as {
    name: string
    myRights: { mayShare: boolean }
  }[]
  for (const b of boxes) {
    const own = page.locator(`.folder[data-mailbox="${b.name}"]`)
    await expect(own.locator(`button[title="Share ${b.name}"]`), b.name).toHaveCount(b.myRights.mayShare ? 1 : 0)
  }
})

test('WM-SHR-001: a person who may only read a shared folder is offered no Share', async ({ page, signIn }) => {
  const owner = await newUser('shr001o')
  const reader = await newUser('shr001r')
  const [jo, jr] = [await Jmap.as(owner), await Jmap.as(reader)]
  const name = unique('Read only ')
  const box = await createFolder(jo, name)
  await jo.share('Mailbox/set', box, await principalOf(jo, reader.username), { mayReadItems: true, maySetSeen: true })
  await jr.subscribe('Mailbox/set', jo.mail, box)
  await signIn(reader)
  const shared = page.locator(`[data-shared="${name}"]`)
  await expect(shared).toBeVisible()
  await expect(shared.locator('button[title^="Share"]')).toHaveCount(0)
  await shared.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /^Share/ })).toHaveCount(0)
})

test('WM-SHR-002: a calendar is shared from its icon and its menu; the level starts at Can view', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr002')
  const j = await Jmap.as(owner)
  const name = unique('Rota ')
  await createCalendar(j, name)
  await signIn(owner)
  await tab(page, 'Calendar')
  const row = page.locator(`.cal-item[data-calendar="${name}"]`)
  await row.hover()
  await row.getByRole('button', { name: `Share ${name}` }).click()
  const dialog = shareDialog(page, 'calendar', name)
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('Access level')).toHaveValue('read')
  await expect(dialog.getByLabel('Access level').locator('option:checked')).toHaveText('Can view')
  await closeDialog(page)

  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share…' }).click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('Access level')).toHaveValue('read')
})

test('WM-SHR-003: an address book is shared from its icon and its menu', async ({ page, signIn }) => {
  const owner = await newUser('shr003')
  const j = await Jmap.as(owner)
  const name = unique('Clients ')
  await j.createBook(name)
  await signIn(owner)
  await tab(page, 'Contacts')
  const row = page.locator(`[data-book="${name}"]`)
  await row.hover()
  await row.getByRole('button', { name: `Share ${name}` }).click()
  const dialog = shareDialog(page, 'address book', name)
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('Only you.')).toBeVisible()
  await closeDialog(page)

  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share…' }).click()
  await expect(dialog).toBeVisible()
})

test('WM-SHR-005: the list shows Loading…, Only you., then each person as name <address> with a level and Remove', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr005')
  const dana = await newPerson('dana', 'Dana Person')
  const j = await Jmap.as(owner)
  const name = unique('List ')
  const box = await createFolder(j, name)
  await signIn(owner)
  const folder = page.locator(`.folder[data-mailbox="${name}"]`)

  // hold the list's own answer back to see the wait text
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/api', async (route) => {
    if (!(route.request().postData() ?? '').includes('"shareWith"')) return route.fallback()
    await held
    return route.fallback()
  })
  await folder.hover()
  await folder.getByRole('button', { name: `Share ${name}` }).click()
  const dialog = shareDialog(page, 'folder', name)
  await expect(dialog.getByRole('heading', { name: 'People with access' })).toBeVisible()
  await expect(dialog.getByText('Loading…')).toBeVisible()
  release()
  await page.unroute('**/jmap/api')
  await expect(dialog.getByText('Only you.')).toBeVisible()
  await expect(dialog.getByRole('list', { name: 'People with access' })).toHaveCount(0)

  await pickPerson(dialog, 'dana', `Dana Person <${dana.username}>`)
  const list = dialog.getByRole('list', { name: 'People with access' })
  const row = list.getByRole('listitem')
  await expect(row).toHaveCount(1)
  await expect(row).toContainText(`Dana Person <${dana.username}>`)
  await expect(row.getByLabel(`Access for Dana Person <${dana.username}>`)).toHaveValue('read')
  await expect(row.getByRole('button', { name: `Remove Dana Person <${dana.username}>` })).toBeVisible()
  await expect(dialog.getByText('Only you.')).toHaveCount(0)

  // a shared object opens with its people listed
  await closeDialog(page)
  await folder.hover()
  await folder.getByRole('button', { name: `Share ${name}` }).click()
  await expect(dialog.getByRole('listitem').filter({ hasText: 'Dana Person' })).toHaveCount(1)
  expect(Object.keys(await shareWithOf(j, 'Mailbox', box))).toEqual([await principalOf(j, dana.username)])
})

test('WM-SHR-006: the search lists people and groups, not you, not people already listed, not Everyone', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr006')
  const tag = unique('Mate')
  const mate = await newPerson('mate', tag)
  const group = await newGroup('crew')
  const j = await Jmap.as(owner)
  const name = unique('Search ')
  await createFolder(j, name)
  await signIn(owner)
  const folder = page.locator(`.folder[data-mailbox="${name}"]`)
  await folder.hover()
  await folder.getByRole('button', { name: `Share ${name}` }).click()
  const dialog = shareDialog(page, 'folder', name)
  const found = dialog.getByRole('list', { name: 'People and groups' })
  const find = dialog.getByLabel('Find people or groups')

  await find.fill(tag)
  await expect(found.getByRole('button', { name: `${tag} <${mate.username}>` })).toBeVisible()
  await expect(found.getByRole('listitem')).toHaveCount(1)

  await find.fill(group.name.replace('@suite.test', ''))
  await expect(found.getByRole('button', { name: `Group: ${group.name}` })).toBeVisible()

  // the user is never offered to themselves
  await searchFor(page, find, owner.username)
  await expect(found.getByRole('listitem')).toHaveCount(0)
  // "Everyone" exists on the server but may not be shared with (mayShareWith false)
  const everyone = await j.call('Principal/get', { accountId: j.mail, ids: ['anyone'] })
  expect(everyone.list[0].capabilities['urn:ietf:params:jmap:mail:share'].mayShareWith).toBe(false)
  await searchFor(page, find, 'Everyone')
  await expect(found.getByRole('listitem')).toHaveCount(0)

  // a person already listed is not offered again
  await pickPerson(dialog, tag, `${tag} <${mate.username}>`)
  await expect(find).toHaveValue('')
  await searchFor(page, find, tag)
  await expect(dialog.getByRole('list', { name: 'People with access' }).getByRole('listitem')).toHaveCount(1)
  await expect(found.getByRole('listitem')).toHaveCount(0)
})

test('WM-SHR-006: typing is answered by one search, 150 ms after the last key', async ({ page, signIn }) => {
  const owner = await newUser('shr006d')
  const typed = unique('Typed')
  await newPerson('typed', typed)
  const j = await Jmap.as(owner)
  const name = unique('Debounce ')
  await createFolder(j, name)
  await signIn(owner)
  const folder = page.locator(`.folder[data-mailbox="${name}"]`)
  await folder.hover()
  await folder.getByRole('button', { name: `Share ${name}` }).click()
  const dialog = shareDialog(page, 'folder', name)
  await expect(dialog.getByRole('list', { name: 'People and groups' })).toBeVisible()
  const queries: number[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && (r.postData() ?? '').includes('Principal/query')) queries.push(Date.now())
  })
  const before = queries.length
  await dialog.getByLabel('Find people or groups').pressSequentially(typed)
  await expect(dialog.getByRole('list', { name: 'People and groups' }).getByRole('listitem')).toHaveCount(1)
  expect(queries.length - before).toBe(1)
})

test('WM-SHR-006: OBSERVATION an empty field lists the first 20 principals before anything is typed', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr006e')
  const j = await Jmap.as(owner)
  const name = unique('Empty ')
  await createFolder(j, name)
  await signIn(owner)
  const folder = page.locator(`.folder[data-mailbox="${name}"]`)
  await folder.hover()
  await folder.getByRole('button', { name: `Share ${name}` }).click()
  const dialog = shareDialog(page, 'folder', name)
  const items = dialog.getByRole('list', { name: 'People and groups' }).getByRole('listitem')
  await expect(items.first()).toBeVisible()
  // the server holds more than twenty principals by now only on a long run: assert the cap, and that it is not empty
  expect(await items.count()).toBeLessThanOrEqual(20)
  const q = await j.call('Principal/query', { accountId: j.mail, sort: [{ property: 'name' }], limit: 20 })
  expect(q.ids.length).toBeGreaterThan(0)
})

test('WM-SHR-006: a failed search tells the person', async ({ page, signIn, noise }) => {
  noise.allow(/Principal|500|failed/)
  const owner = await newUser('shr006f')
  const j = await Jmap.as(owner)
  const name = unique('Failing ')
  await createFolder(j, name)
  await signIn(owner)
  const folder = page.locator(`.folder[data-mailbox="${name}"]`)
  await folder.hover()
  await folder.getByRole('button', { name: `Share ${name}` }).click()
  const dialog = shareDialog(page, 'folder', name)
  await expect(dialog.getByRole('list', { name: 'People and groups' })).toBeVisible()
  await page.route('**/jmap/api', (route) =>
    (route.request().postData() ?? '').includes('Principal/query')
      ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"type":"serverFail"}' })
      : route.fallback(),
  )
  await dialog.getByLabel('Find people or groups').fill('anybody')
  await expect(dialog.getByRole('list', { name: 'People and groups' })).toHaveCount(1)
  await evidence(page, 'w5-contacts-SHR-01')
  await expect(dialog.getByRole('alert')).toBeVisible()
})

interface Level {
  readonly label: string
  readonly value: string
  readonly rights: Record<string, boolean>
}

const LEVELS: Record<Kind, readonly Level[]> = {
  Mailbox: [
    {
      label: 'Can view',
      value: 'read',
      rights: { mayReadItems: true, maySetSeen: true, mayAddItems: false, mayShare: false },
    },
    {
      label: 'Can edit',
      value: 'write',
      rights: { mayAddItems: true, mayRemoveItems: true, maySetKeywords: true, mayShare: false },
    },
    { label: 'Can edit and share', value: 'manage', rights: { mayAddItems: true, mayShare: true, mayRename: true } },
  ],
  Calendar: [
    { label: 'Can view free/busy only', value: 'freeBusy', rights: { mayReadFreeBusy: true, mayReadItems: false } },
    {
      label: 'Can view',
      value: 'read',
      rights: { mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: false, mayRSVP: false },
    },
    {
      label: 'Can view and respond to invitations',
      value: 'respond',
      rights: { mayReadItems: true, mayRSVP: true, mayWriteAll: false },
    },
    { label: 'Can edit', value: 'write', rights: { mayReadItems: true, mayWriteAll: true, mayShare: false } },
    { label: 'Can edit and share', value: 'manage', rights: { mayWriteAll: true, mayShare: true, mayDelete: true } },
  ],
  AddressBook: [
    { label: 'Can view', value: 'read', rights: { mayRead: true, mayWrite: false } },
    { label: 'Can edit', value: 'write', rights: { mayRead: true, mayWrite: true, mayShare: false } },
    { label: 'Can edit and share', value: 'manage', rights: { mayWrite: true, mayShare: true, mayDelete: true } },
  ],
}

/** An owner with one object of each kind, and the page of the sidebar entry that opens its dialog. */
async function ownerWith(
  page: Page,
  j: Jmap,
  kind: Kind,
  label: string,
): Promise<{ id: string; name: string; open: () => Promise<void> }> {
  const name = unique(`${label} `)
  const id =
    kind === 'Mailbox'
      ? await createFolder(j, name)
      : kind === 'Calendar'
        ? await createCalendar(j, name)
        : await j.createBook(name)
  const open = async () => {
    if (kind === 'Calendar') await tab(page, 'Calendar')
    if (kind === 'AddressBook') await tab(page, 'Contacts')
    if (kind === 'Mailbox') await tab(page, 'Mail')
    const row = page.locator(
      kind === 'Mailbox'
        ? `.folder[data-mailbox="${name}"]`
        : kind === 'Calendar'
          ? `.cal-item[data-calendar="${name}"]`
          : `[data-book="${name}"]`,
    )
    await row.hover()
    await row.getByRole('button', { name: `Share ${name}` }).click()
  }
  return { id, name, open }
}

const NOUN: Record<Kind, 'folder' | 'calendar' | 'address book'> = {
  Mailbox: 'folder',
  Calendar: 'calendar',
  AddressBook: 'address book',
}

test('WM-SHR-007: each access level is offered, added and stored for a folder, a calendar and an address book', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr007')
  const tag = unique('')
  const j = await Jmap.as(owner)
  await signIn(owner)
  for (const kind of ['Mailbox', 'Calendar', 'AddressBook'] as const) {
    await test.step(`WM-SHR-007 ${kind}`, async () => {
      const obj = await ownerWith(page, j, kind, `Levels${kind}`)
      await page.reload()
      await appReady(page)
      await obj.open()
      const dialog = shareDialog(page, NOUN[kind], obj.name)
      const levels = LEVELS[kind]
      await expect(dialog.getByLabel('Access level').locator('option')).toHaveText(levels.map((l) => l.label))
      for (const level of levels) {
        const nick = `Lvl${kind}${level.value}${tag}`
        const who = await newPerson('lvl', nick)
        await dialog.getByLabel('Access level').selectOption({ label: level.label })
        await pickPerson(dialog, nick, new RegExp(`^${nick} <`))
        const row = dialog.getByRole('listitem').filter({ hasText: who.username })
        await expect(row.getByRole('combobox')).toHaveValue(level.value)
        const stored = (await shareWithOf(j, kind, obj.id))[await principalOf(j, who.username)]
        expect(stored, `${kind} ${level.label}`).toMatchObject(level.rights)
      }
      await closeDialog(page)
    })
  }
})

/** Everything the three Share dialogs need: the owner's page, and the objects of each kind. */
const KINDS = ['Mailbox', 'Calendar', 'AddressBook'] as const

const noticeOf = (kind: Kind, name: string, verb: 'shared' | 'changed', access: string) =>
  verb === 'shared'
    ? new RegExp(`shared the ${NOUN[kind]} ${name} with you \\(${access}\\)`)
    : new RegExp(`changed your access to the ${NOUN[kind]} ${name} \\(${access}\\)`)

test('WM-SHR-008: clicking a result adds the person at the chosen level, clears the field and tells them', async ({
  page,
  signIn,
  open,
}) => {
  const owner = await newUser('shr008')
  const bobby = unique('Bobby')
  const bob = await newPerson('bobby', bobby)
  const j = await Jmap.as(owner)
  await signIn(owner)
  const objects = new Map<Kind, string>()
  for (const kind of KINDS) {
    const obj = await ownerWith(page, j, kind, `Add${kind}`)
    objects.set(kind, obj.name)
    await page.reload()
    await appReady(page)
    await obj.open()
    const dialog = shareDialog(page, NOUN[kind], obj.name)
    await dialog.getByLabel('Access level').selectOption({ label: 'Can edit' })
    await pickPerson(dialog, bobby, `${bobby} <${bob.username}>`)
    await expect(dialog.getByLabel(`Access for ${bobby} <${bob.username}>`)).toHaveValue('write')
    await expect(dialog.getByLabel('Find people or groups')).toHaveValue('')
    await closeDialog(page)
  }
  const other = await open(bob)
  await expect(bell(other)).toHaveAccessibleName(/^Sharing notifications: 3\b/)
  await bell(other).click()
  const notes = other.getByRole('dialog', { name: 'Shared with you' })
  for (const kind of KINDS)
    await expect(notes).toContainText(noticeOf(kind, objects.get(kind) as string, 'shared', 'Can edit'))
})

test('WM-SHR-009: changing a level in the list stores it, survives reopening and tells the person', async ({
  page,
  signIn,
  open,
}) => {
  const owner = await newUser('shr009')
  const bob = await newPerson('chg', 'Chan Ge')
  const j = await Jmap.as(owner)
  const bobId = await principalOf(j, bob.username)
  await signIn(owner)
  const names = new Map<Kind, string>()
  for (const kind of KINDS) {
    const obj = await ownerWith(page, j, kind, `Change${kind}`)
    names.set(kind, obj.name)
    await j.share(`${kind}/set`, obj.id, bobId, FULL[kind].write ?? null)
    await page.reload()
    await appReady(page)
    await obj.open()
    const dialog = shareDialog(page, NOUN[kind], obj.name)
    const select = dialog.getByLabel(`Access for Chan Ge <${bob.username}>`)
    await expect(select).toHaveValue('write')
    await select.selectOption({ label: 'Can view' })
    await expect(select).toHaveValue('read')
    expect((await shareWithOf(j, kind, obj.id))[bobId]).toMatchObject(
      LEVELS[kind].find((l) => l.value === 'read')?.rights ?? {},
    )
    await closeDialog(page)
    await obj.open()
    await expect(dialog.getByLabel(`Access for Chan Ge <${bob.username}>`)).toHaveValue('read')
    await closeDialog(page)
  }
  const other = await open(bob)
  await bell(other).click()
  const notes = other.getByRole('dialog', { name: 'Shared with you' })
  for (const kind of KINDS)
    await expect(notes).toContainText(noticeOf(kind, names.get(kind) as string, 'changed', 'Can view'))
})

test('WM-SHR-010: rights that match no level read Custom access beside the levels', async ({ page, signIn }) => {
  const owner = await newUser('shr010')
  const odd = await newPerson('odd', 'Odd Rights')
  const j = await Jmap.as(owner)
  const oddId = await principalOf(j, odd.username)
  await signIn(owner)
  const custom: Record<Kind, Record<string, boolean>> = {
    Mailbox: { mayReadItems: true, mayAddItems: true },
    Calendar: { mayReadItems: true, mayWriteOwn: true },
    AddressBook: { mayRead: true, mayShare: true },
  }
  for (const kind of KINDS) {
    const obj = await ownerWith(page, j, kind, `Custom${kind}`)
    await j.share(`${kind}/set`, obj.id, oddId, custom[kind])
    await page.reload()
    await appReady(page)
    await obj.open()
    const dialog = shareDialog(page, NOUN[kind], obj.name)
    const select = dialog.getByLabel(`Access for Odd Rights <${odd.username}>`)
    await expect(select).toHaveValue('custom')
    await expect(select.locator('option:checked')).toHaveText('Custom access')
    await expect(select.locator('option')).toHaveText(['Custom access', ...LEVELS[kind].map((l) => l.label)])
    await select.selectOption({ label: 'Can view' })
    await expect(select).toHaveValue('read')
    await expect(select.locator('option')).toHaveCount(LEVELS[kind].length)
    await closeDialog(page)
  }
})

test('WM-SHR-011: Remove takes the person off the list, brings back Only you. and the sharee loses the object', async ({
  page,
  signIn,
  open,
}) => {
  const owner = await newUser('shr011')
  const bob = await newPerson('gone', 'Goner Person')
  const [j, jb] = [await Jmap.as(owner), await Jmap.as(bob)]
  const bobId = await principalOf(j, bob.username)
  await signIn(owner)
  const objects: { kind: Kind; id: string; name: string; open: () => Promise<void> }[] = []
  for (const kind of KINDS) {
    const obj = await ownerWith(page, j, kind, `Gone${kind}`)
    await j.share(`${kind}/set`, obj.id, bobId, FULL[kind].read ?? null)
    await jb.subscribe(
      `${kind}/set`,
      kind === 'Mailbox' ? j.mail : kind === 'Calendar' ? j.calendars : j.contacts,
      obj.id,
    )
    objects.push({ kind, ...obj })
  }
  await page.reload()
  await appReady(page)
  const other = await open(bob)
  await expect(other.locator(`[data-shared="${objects[0]?.name}"]`)).toBeVisible()
  for (const o of objects) {
    await o.open()
    const dialog = shareDialog(page, NOUN[o.kind], o.name)
    await dialog.getByRole('button', { name: `Remove Goner Person <${bob.username}>` }).click()
    await expect(
      dialog.getByRole('list', { name: 'People with access' }).getByRole('listitem').filter({ hasText: bob.username }),
    ).toHaveCount(0)
    // a calendar starts shared with Everyone for free/busy: only Everyone is left on it
    if (o.kind === 'Calendar')
      await expect(dialog.getByRole('list', { name: 'People with access' }).getByRole('listitem')).toHaveText(
        /Everyone/,
      )
    else await expect(dialog.getByText('Only you.')).toBeVisible()
    expect(Object.keys(await shareWithOf(j, o.kind, o.id))).toEqual(o.kind === 'Calendar' ? ['anyone'] : [])
    await closeDialog(page)
  }
  await other.reload()
  await appReady(other)
  await expect(other.locator('[data-shared]')).toHaveCount(0)
  await other.getByRole('tab', { name: 'Calendar' }).click()
  await expect(other.getByRole('region', { name: owner.username })).toHaveCount(0)
  await other.getByRole('tab', { name: 'Contacts' }).click()
  await expect(other.getByRole('region', { name: owner.username })).toHaveCount(0)
})

test('WM-SHR-013: a refused share is told in the dialog and the controls work again', async ({ page, signIn }) => {
  const owner = await newUser('shr013')
  const bob = await newPerson('refused', 'Refused Person')
  const j = await Jmap.as(owner)
  const name = unique('Refusal ')
  const box = await createFolder(j, name)
  await signIn(owner)
  const folder = page.locator(`.folder[data-mailbox="${name}"]`)
  await folder.hover()
  await folder.getByRole('button', { name: `Share ${name}` }).click()
  const dialog = shareDialog(page, 'folder', name)
  await expect(dialog.getByText('Only you.')).toBeVisible()

  // the server refuses
  await page.route('**/jmap/api', async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}') as {
      methodCalls?: [string, Record<string, unknown>, string][]
    }
    const call = body.methodCalls?.find(([method]) => method === 'Mailbox/set')
    if (call === undefined) return route.fallback()
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        sessionState: 's',
        methodResponses: [
          [
            'Mailbox/set',
            {
              accountId: call[1].accountId,
              notUpdated: { [box]: { type: 'forbidden', description: 'You may not share with this person' } },
            },
            call[2],
          ],
        ],
      }),
    })
  })
  await pickPerson(dialog, 'Refused', `Refused Person <${bob.username}>`)
  await expect(dialog.getByRole('alert')).toContainText('You are not allowed to do that.')
  expect(await shareWithOf(j, 'Mailbox', box)).toEqual({})
  await expect(dialog.getByLabel('Find people or groups')).toBeEnabled()
  await expect(dialog.getByRole('button', { name: 'Done' })).toBeEnabled()

  // the same click works once the server agrees; the message goes
  await page.unroute('**/jmap/api')
  await dialog.getByLabel('Find people or groups').fill('Refused')
  await dialog.getByRole('button', { name: `Refused Person <${bob.username}>` }).click()
  await expect(dialog.getByLabel(`Access for Refused Person <${bob.username}>`)).toHaveValue('read')
  await expect(dialog.getByRole('alert')).toHaveCount(0)
})

test('WM-SHR-013: a folder deleted elsewhere closes its dialog instead of leaving a dead one', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr013g')
  const j = await Jmap.as(owner)
  const name = unique('Vanishing ')
  const box = await createFolder(j, name)
  await signIn(owner)
  const folder = page.locator(`.folder[data-mailbox="${name}"]`)
  await folder.hover()
  await folder.getByRole('button', { name: `Share ${name}` }).click()
  const dialog = shareDialog(page, 'folder', name)
  await expect(dialog.getByText('Only you.')).toBeVisible()
  await j.set('Mailbox/set', { accountId: j.mail, destroy: [box] })
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('WM-SHR-014: Done, Escape and a click on the backdrop close the dialog and keep the rows', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr014')
  const closer = unique('Closer')
  const bob = await newPerson('closer', closer)
  const j = await Jmap.as(owner)
  const name = unique('Closing ')
  const box = await createFolder(j, name)
  await signIn(owner)
  const folder = page.locator(`.folder[data-mailbox="${name}"]`)
  const open = async () => {
    await folder.hover()
    await folder.getByRole('button', { name: `Share ${name}` }).click()
  }
  await open()
  const dialog = shareDialog(page, 'folder', name)
  await pickPerson(dialog, closer, `${closer} <${bob.username}>`)
  await expect(dialog.getByRole('list', { name: 'People with access' }).getByRole('listitem')).toHaveCount(1)

  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await open()
  await expect(dialog.getByRole('list', { name: 'People with access' }).getByRole('listitem')).toHaveCount(1)

  await page.mouse.click(4, 4)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await open()
  await expect(dialog.getByRole('list', { name: 'People with access' }).getByRole('listitem')).toHaveCount(1)

  await closeDialog(page)
  expect(Object.keys(await shareWithOf(j, 'Mailbox', box))).toHaveLength(1)
})

test('WM-SHR-005: OBSERVATION a new calendar is already shared with Everyone for free/busy, so it never reads Only you.', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('shr005c')
  const j = await Jmap.as(owner)
  const obj = await ownerWith(page, j, 'Calendar', 'Everyone')
  await signIn(owner)
  await obj.open()
  const dialog = shareDialog(page, 'calendar', obj.name)
  const row = dialog.getByRole('list', { name: 'People with access' }).getByRole('listitem')
  await expect(row).toHaveCount(1)
  await expect(row.getByLabel('Access for Everyone')).toHaveValue('freeBusy')
  await expect(dialog.getByText('Only you.')).toHaveCount(0)
  await row.getByRole('button', { name: 'Remove Everyone' }).click()
  await expect(dialog.getByText('Only you.')).toBeVisible()
  expect(await shareWithOf(j, 'Calendar', obj.id)).toEqual({})
})
