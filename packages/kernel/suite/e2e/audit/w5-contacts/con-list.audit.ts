import {
  bugShot,
  type Json,
  cardRows,
  contactsReady,
  expect,
  failJmap,
  Jmap,
  newUser,
  PNG,
  rowOf,
  test,
  withoutCapabilities,
} from './support.ts'

const named = (given: string, surname: string, extra: Json = {}): Json => ({
  name: {
    full: `${given} ${surname}`,
    components: [
      { kind: 'given', value: given },
      { kind: 'surname', value: surname },
    ],
  },
  emails: { e1: { address: `${given}.${surname}@example.org`.toLowerCase() } },
  ...extra,
})

test('WM-CON-001: the Contacts app is in the rail and hidden when the server has no Contacts', async ({
  page,
  signIn,
}) => {
  const user = await newUser('con001')
  await signIn(user)
  await page.getByRole('tab', { name: 'Contacts' }).click()
  await expect(page).toHaveURL(/#\/contacts$/)
  await contactsReady(page)
  await expect(page.getByRole('tab', { name: 'Contacts' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('heading', { name: 'Address books' })).toBeVisible()
  await expect(page.getByLabel('Search contacts')).toBeVisible()
  await expect(page.getByRole('button', { name: 'All contacts' })).toHaveAttribute('aria-current', 'page')

  const off = await await page.context().newPage()
  await withoutCapabilities(off, ['urn:ietf:params:jmap:contacts'])
  await off.goto('/webmail/')
  await expect(off.locator('.app[data-status=ready]')).toBeAttached()
  await expect(off.getByRole('tab', { name: 'Mail' })).toBeVisible()
  await expect(off.getByRole('tab', { name: 'Contacts' })).toHaveCount(0)
})

test('WM-CON-002: g then p opens Contacts from Mail; ignored without Contacts', async ({ page, signIn, context }) => {
  await signIn(await newUser('con002'))
  await expect(page).not.toHaveURL(/contacts/)
  await page.keyboard.press('g')
  await page.keyboard.press('p')
  await expect(page).toHaveURL(/#\/contacts$/)
  await contactsReady(page)

  const off = await context.newPage()
  await withoutCapabilities(off, ['urn:ietf:params:jmap:contacts'])
  await off.goto('/webmail/')
  await expect(off.locator('.app[data-status=ready]')).toBeAttached()
  await off.keyboard.press('g')
  await off.keyboard.press('p')
  await expect(off).not.toHaveURL(/contacts/)
})

test('WM-CON-003: a deep link opens the card and survives a reload', async ({ page, signIn }) => {
  const user = await newUser('con003')
  const jmap = await Jmap.as(user)
  const id = await jmap.createCard(named('Deep', 'Link'))
  await jmap.createCard(named('Other', 'Person'))
  await signIn(user, `#/contacts/${id}`)
  await contactsReady(page)
  await expect(page.getByRole('article', { name: 'Deep Link' })).toBeVisible()
  await expect(rowOf(page, 'Deep Link')).toHaveAttribute('aria-current', 'true')
  await expect(rowOf(page, 'Other Person')).not.toHaveAttribute('aria-current', 'true')
  await page.reload()
  await contactsReady(page)
  await expect(page).toHaveURL(new RegExp(`#/contacts/${id}$`))
  await expect(page.getByRole('article', { name: 'Deep Link' })).toBeVisible()
  await expect(rowOf(page, 'Deep Link')).toHaveAttribute('aria-current', 'true')
})

test('WM-CON-004: letter groups: surname decides, É groups with E, non-letters under #', async ({ page, signIn }) => {
  const user = await newUser('con004')
  const jmap = await Jmap.as(user)
  await jmap.createCard(named('Ann', 'Archer'))
  await jmap.createCard(named('Carol', 'Danvers'))
  await jmap.createCard(named('Éloïse', 'Émond'))
  await jmap.createCard(named('Edgar', 'Eaton'))
  await jmap.createCard({ name: { full: '42 Digits' }, emails: { e: { address: 'digits@example.org' } } })
  await signIn(user, '#/contacts')
  await contactsReady(page)
  const list = page.getByRole('region', { name: 'Contacts' })
  await expect(list.getByRole('region', { name: 'A' })).toContainText('Ann Archer')
  await expect(list.getByRole('region', { name: 'D' })).toContainText('Carol Danvers')
  // É sorts with E: one group holding both, accent-aware (Eaton before Émond)
  const e = list.getByRole('region', { name: 'E', exact: true })
  await expect(e.locator('.card-row')).toHaveText([/Edgar Eaton/, /Éloïse Émond/])
  await expect(list.getByRole('region', { name: '#' })).toContainText('42 Digits')
  // the collation puts the non-letters first
  expect(await list.locator('.letter').allTextContents()).toEqual(['#', 'A', 'D', 'E'])
})

test('WM-CON-005: a row names the contact by full name, given+surname, organisation, email, else (No name)', async ({
  page,
  signIn,
}) => {
  const user = await newUser('con005')
  const jmap = await Jmap.as(user)
  await jmap.createCard({ name: { full: 'Full Name' }, emails: { e: { address: 'full@example.org' } } })
  await jmap.createCard({
    name: {
      components: [
        { kind: 'given', value: 'Gwen' },
        { kind: 'surname', value: 'Parts' },
      ],
    },
    emails: { e: { address: 'gwen@example.org' } },
  })
  await jmap.createCard({ organizations: { o: { name: 'Org Only Ltd' } } })
  await jmap.createCard({ emails: { e: { address: 'mailonly@example.org' } } })
  await jmap.createCard({})
  await signIn(user, '#/contacts')
  await contactsReady(page)
  const row = (name: string) =>
    cardRows(page).filter({ has: page.locator('strong', { hasText: new RegExp(`^${name}$`) }) })
  await expect(row('Full Name').locator('.card-row-sub')).toHaveText('full@example.org')
  await expect(row('Full Name').locator('.avatar')).toHaveText('FN')
  await expect(row('Gwen Parts').locator('.card-row-sub')).toHaveText('gwen@example.org')
  await expect(row('Gwen Parts').locator('.avatar')).toHaveText('GP')
  await expect(row('Org Only Ltd').locator('.card-row-sub')).toHaveText('')
  await expect(row('mailonly@example.org').locator('.card-row-sub')).toHaveText('mailonly@example.org')
  await expect(row('\\(No name\\)')).toHaveCount(1)
})

test('WM-CON-005: a contact with nothing to name shows "?" in its avatar', async ({ page, signIn }) => {
  test.fail(
    true,
    'BUG w5-contacts-01: the avatar of a card with no name shows "NN" (initials of "(No name)"), never "?"',
  )
  const user = await newUser('con005b')
  await (await Jmap.as(user)).createCard({})
  await signIn(user, '#/contacts')
  await contactsReady(page)
  await bugShot(page, 'w5-contacts-01', () =>
    expect(cardRows(page).locator('.avatar')).toHaveText('?', { timeout: 3000 }),
  )
})

test('WM-CON-006: a photo shows in the row (36px) and the card (88px)', async ({ page, signIn }) => {
  const user = await newUser('con006')
  const jmap = await Jmap.as(user)
  const dataUri = `data:image/png;base64,${PNG.toString('base64')}`
  const id = await jmap.createCard(
    named('Data', 'Photo', { media: { photo: { kind: 'photo', uri: dataUri, mediaType: 'image/png' } } }),
  )
  await signIn(user, `#/contacts/${id}`)
  await contactsReady(page)
  const row = rowOf(page, 'Data Photo').locator('img.avatar.photo')
  await expect(row).toHaveAttribute('src', dataUri)
  await expect(row).toHaveAttribute('width', '36')
  await expect(page.getByRole('article', { name: 'Data Photo' }).locator('img.avatar.photo')).toHaveAttribute(
    'width',
    '88',
  )
})

test('WM-CON-006: a photo that has only a blob id is fetched through the client and its object URL revoked', async ({
  page,
  signIn,
}) => {
  const user = await newUser('con006b')
  const jmap = await Jmap.as(user)
  const up = await fetch(`${process.env.WEBMAIL_SUITE_URL}/jmap/upload/${jmap.contacts}/`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${user.username}:${user.password}`).toString('base64')}`,
      'content-type': 'image/png',
    },
    body: new Uint8Array(PNG),
  })
  const { blobId } = (await up.json()) as { blobId: string }
  const first = await jmap.createCard(
    named('Blob', 'Photo', { media: { photo: { kind: 'photo', blobId, mediaType: 'image/png' } } }),
  )
  await jmap.createCard(named('Plain', 'Person'))
  // the server turns a blob photo into a data: URI when it stores the card, so the blob-only shape is what the page is
  // told here: the answers of ContactCard/get lose the `uri`
  await page.route('**/jmap/api', async (route) => {
    const calls = (route.request().postDataJSON() as { methodCalls: [string][] }).methodCalls
    if (!calls.some(([m]) => m === 'ContactCard/get')) return route.fallback()
    const response = await route.fetch()
    const body = (await response.json()) as { methodResponses: [string, Json, string][] }
    for (const [name, result] of body.methodResponses)
      if (name === 'ContactCard/get')
        for (const card of result.list as Json[])
          if (card.media?.photo?.uri) card.media.photo = { kind: 'photo', blobId, mediaType: 'image/png' }
    await route.fulfill({ response, json: body })
  })

  await page.addInitScript(() => {
    const w = window as unknown as { revoked: string[] }
    w.revoked = []
    const revoke = URL.revokeObjectURL.bind(URL)
    URL.revokeObjectURL = (u: string) => {
      w.revoked.push(u)
      revoke(u)
    }
  })
  await signIn(user, `#/contacts/${first}`)
  await contactsReady(page)
  const img = page.getByRole('article', { name: 'Blob Photo' }).locator('img.avatar.photo')
  await expect(img).toHaveAttribute('src', /^blob:/)
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(1)
  await expect(rowOf(page, 'Blob Photo').locator('img.avatar.photo')).toHaveAttribute('src', /^blob:/)
  const shown = await img.getAttribute('src')
  await rowOf(page, 'Plain Person').click()
  await expect(page.getByRole('article', { name: 'Plain Person' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => (window as unknown as { revoked: string[] }).revoked)).toContain(shown)
})

test('WM-CON-007: the list loads (loading then ready); a failed load shows a toast and an empty list', async ({
  page,
  signIn,
  noise,
}) => {
  const user = await newUser('con007')
  const jmap = await Jmap.as(user)
  await jmap.createCard(named('Slow', 'Loader'))
  await signIn(user)
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/api', async (route) => {
    const calls = (route.request().postDataJSON() as { methodCalls: [string][] }).methodCalls
    if (calls.some(([m]) => m === 'ContactCard/query')) await gate
    await route.fallback()
  })
  await page.getByRole('tab', { name: 'Contacts' }).click()
  await expect(page.locator('.contacts-list')).toHaveAttribute('data-status', 'loading')
  release()
  await expect(page.locator('.contacts-list')).toHaveAttribute('data-status', 'ready')
  await expect(rowOf(page, 'Slow Loader')).toBeVisible()

  // a failing ContactCard/query: a toast with the error, no list, no inline error panel
  noise.allow(/./)
  await page.unrouteAll({ behavior: 'wait' })
  await failJmap(page, 'ContactCard/query')
  await page.reload()
  await expect(page.getByRole('status')).toContainText(/made to fail by the test|serverFail|error/i)
  await expect(cardRows(page)).toHaveCount(0)
  await expect(page.locator('.contacts-list .error, .contacts-list [role=alert]')).toHaveCount(0)
})

test('WM-CON-008: no contacts: the list says so and hints c and /', async ({ page, signIn }) => {
  await signIn(await newUser('con008'), '#/contacts')
  await contactsReady(page)
  const list = page.locator('.contacts-list')
  await expect(list.getByText('No contacts yet.')).toBeVisible()
  await expect(list.locator('.empty-hints')).toHaveText(/c\s*New contact\s*·\s*\/\s*Search/)
  await expect(list.locator('.empty-hints kbd')).toHaveText(['c', '/'])
  await expect(cardRows(page)).toHaveCount(0)
})

test('WM-CON-009: a search with no match says so and names the search in the title', async ({ page, signIn }) => {
  const user = await newUser('con009')
  await (await Jmap.as(user)).createCard(named('Some', 'Body'))
  await signIn(user, '#/contacts')
  await contactsReady(page)
  await expect(page.locator('.pane-title')).toHaveText('Contacts')
  await page.getByLabel('Search contacts').fill('nobody-here')
  await expect(page.getByText('No contacts match.')).toBeVisible()
  await expect(page.locator('.pane-title')).toHaveText('Contacts matching “nobody-here”')
  await expect(page.locator('.contacts-list .empty svg, .contacts-list .empty .icon').first()).toBeVisible()
})

test('WM-CON-010: the empty reader pane invites to choose or press c, with three key hints', async ({
  page,
  signIn,
}) => {
  await signIn(await newUser('con010'), '#/contacts')
  await contactsReady(page)
  const pane = page.locator('.empty-reader')
  await expect(pane.getByText('Choose a contact, or press c for a new one.')).toBeVisible()
  await expect(pane.locator('kbd')).toHaveText(['c', '/', '?'])
  await expect(pane).toContainText('New contact')
  await expect(pane).toContainText('Search')
  await expect(pane).toContainText('Shortcuts')
})
