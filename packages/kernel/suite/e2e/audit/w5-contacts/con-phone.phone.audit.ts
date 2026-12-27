import { fitsPhone } from '../../webmail/phone.ts'
import { bugShot, cardRows, contactsReady, expect, type Json, Jmap, newUser, rowOf, test } from './support.ts'

test.use({ serviceWorkers: 'block' })

const person = (name: string, extra: Json = {}): Json => ({
  name: {
    full: name,
    components: [
      { kind: 'given', value: name.split(' ')[0] },
      { kind: 'surname', value: name.split(' ')[1] },
    ],
  },
  emails: { e1: { address: `${name.split(' ')[0]?.toLowerCase()}@example.org` } },
  ...extra,
})

test('WM-CON-072: New contact opens the editor on a phone', async ({ page, signIn }) => {
  test.fail(
    true,
    'BUG w5-contacts-04: on a phone New contact opens an editor in the hidden reader column: nothing appears',
  )
  await signIn(await newUser('con072'), '#/contacts')
  await contactsReady(page)
  await page.getByRole('button', { name: 'New contact' }).tap()
  await bugShot(page, 'w5-contacts-04', () =>
    expect(page.getByRole('form', { name: 'Edit contact' })).toBeVisible({ timeout: 3000 }),
  )
})

test('WM-CON-073: on a phone a card can be edited and deleted: the editor fills the screen, its buttons are reachable', async ({
  page,
  signIn,
}) => {
  const user = await newUser('con073')
  const jmap = await Jmap.as(user)
  await jmap.createCard(person('Phone Person'))
  await signIn(user, '#/contacts')
  await contactsReady(page)
  await rowOf(page, 'Phone Person').tap()
  const card = page.getByRole('article', { name: 'Phone Person' })
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: 'Edit' }).tap()
  const form = page.getByRole('form', { name: 'Edit contact' })
  await expect(form).toBeVisible()
  const box = await form.boundingBox()
  const viewport = page.viewportSize()
  expect(box?.width).toBeLessThanOrEqual(viewport?.width ?? 0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
  await form.getByLabel('Organisation').fill('Phone Ltd')
  await form.getByRole('button', { name: 'Save' }).scrollIntoViewIfNeeded()
  await expect(form.getByRole('button', { name: 'Save' })).toBeInViewport()
  await expect(form.getByRole('button', { name: 'Cancel' })).toBeInViewport()
  await form.getByRole('button', { name: 'Save' }).tap()
  await expect(card).toContainText('Phone Ltd')
  expect(Object.values<Json>((await jmap.cards())[0]?.organizations)[0]?.name).toBe('Phone Ltd')

  await card.getByRole('button', { name: 'Delete' }).tap()
  const dialog = page.getByRole('dialog', { name: 'Delete Phone Person?' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Delete' })).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport({ ratio: 1 })
  await dialog.getByRole('button', { name: 'Delete' }).tap()
  await expect(cardRows(page)).toHaveCount(0)
  expect(await jmap.cards()).toEqual([])
})

test('WM-CON-074: the row menu is bound to contextmenu: it opens when the browser sends one on a long press', async ({
  page,
  signIn,
}) => {
  // Playwright's emulated touch (CDP on Android, synthetic events on iOS) does not turn a long press into a
  // contextmenu event, so the event a real browser sends is dispatched: whether iOS sends one is a manual check
  const user = await newUser('con074')
  await (await Jmap.as(user)).createCard(person('Long Press'))
  await signIn(user, '#/contacts')
  await contactsReady(page)
  await rowOf(page, 'Long Press').dispatchEvent('contextmenu')
  await expect(page.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible()
  await page.getByRole('menuitem', { name: 'Open', exact: true }).tap()
  await expect(page.getByRole('article', { name: 'Long Press' })).toBeVisible()
})

test('WM-CON-010: on a phone the empty reader pane is not shown', async ({ page, signIn }) => {
  await signIn(await newUser('con010p'), '#/contacts')
  await contactsReady(page)
  await expect(page.locator('.contacts-list')).toBeVisible()
  await expect(page.locator('.empty-reader')).toBeHidden()
})

test('WM-CON-073: the list, the card and the editor fit a phone in light and dark with tappable controls', async ({
  page,
  signIn,
}, info) => {
  const user = await newUser('con073b')
  const jmap = await Jmap.as(user)
  await jmap.createCard(person('Phone Fit', { phones: { p1: { number: '+44 20 7946 0000' } } }))
  await signIn(user, '#/contacts')
  await contactsReady(page)
  await fitsPhone(page, info, 'contacts-list', [page.getByRole('button', { name: 'New contact' })])
  await rowOf(page, 'Phone Fit').tap()
  const card = page.getByRole('article', { name: 'Phone Fit' })
  await expect(card).toBeVisible()
  await fitsPhone(page, info, 'contact-card', [
    card.getByRole('button', { name: 'Edit' }),
    card.getByRole('button', { name: 'Delete' }),
    card.getByRole('button', { name: 'Write', exact: true }),
  ])
  await card.getByRole('button', { name: 'Edit' }).tap()
  const form = page.getByRole('form', { name: 'Edit contact' })
  await expect(form).toBeVisible()
  await fitsPhone(page, info, 'contact-editor', [
    form.getByRole('button', { name: 'Save' }),
    form.getByRole('button', { name: 'Cancel' }),
  ])
})

test('WM-CON-029: on a phone Write opens Compose', async ({ page, signIn }) => {
  test.fail(
    true,
    "BUG w5-contacts-03: Write, the email link and the row menu's Write to open no compose window on the Contacts screen",
  )
  const user = await newUser('con029p')
  const id = await (await Jmap.as(user)).createCard(person('Write Phone'))
  await signIn(user, `#/contacts/${id}`)
  await expect(page.getByRole('article', { name: 'Write Phone' })).toBeVisible()
  await page.getByRole('article', { name: 'Write Phone' }).getByRole('button', { name: 'Write', exact: true }).tap()
  await bugShot(page, 'w5-contacts-03-phone', () =>
    expect(page.getByRole('region', { name: 'Compose' }).locator('input[name=to]')).toHaveValue(
      'Write Phone <write@example.org>, ',
      { timeout: 3000 },
    ),
  )
})
