import type { Page } from '@playwright/test'
import { expect, Jmap, newUser, test } from './support.ts'

const compose = (page: Page) => page.getByRole('region', { name: 'Compose' })
const to = (page: Page) => compose(page).locator('input[name=to]')
const options = (page: Page) => page.locator('#to-suggestions').getByRole('option')

test('WM-CON-067: a person in a message header has a menu: Write to, Invite, Find mail, Copy, Add to contacts', async ({
  page,
  signIn,
}) => {
  const user = await newUser('con067')
  const jmap = await Jmap.as(user)
  await jmap.putMail('Hello from Dana', { name: 'Dana Scully', email: 'dana@example.org' }, true)
  await signIn(user)
  await page.locator('.row', { hasText: 'Hello from Dana' }).click()
  // the sender's name in the header folds the message; the people are named in Details
  await page.locator('.message.expanded').getByRole('button', { name: 'Details' }).click()
  const person = page.locator('.message.expanded .person', { hasText: 'Dana Scully' })
  await person.click()
  await expect(page.getByRole('menuitem')).toHaveText([
    'Write to',
    'Invite to an event',
    'Find mail',
    'Copy address',
    'Copy name and address',
    'Add to contacts',
  ])
  await page.getByRole('menuitem', { name: 'Write to' }).click()
  await expect(to(page)).toHaveValue('Dana Scully <dana@example.org>, ')
  await compose(page)
    .getByRole('button', { name: /Discard|Close|Cancel/ })
    .first()
    .click()

  await page.goto('/webmail/#/')
  await page.locator('.row', { hasText: 'Hello from Dana' }).click()
  await page.locator('.message.expanded').getByRole('button', { name: 'Details' }).click()
  await person.click()
  await page.getByRole('menuitem', { name: 'Add to contacts', exact: true }).click()
  await expect(page).toHaveURL(/#\/contacts\/.+/)
  await expect(page.getByRole('article', { name: 'Dana Scully' })).toBeVisible()
  await expect(page.getByRole('status')).toContainText('Added Dana Scully to contacts')
  expect((await jmap.cards()).map((c) => c.name.full)).toEqual(['Dana Scully'])
  // the same again reports that she is known
  await page.goBack()
  await page.locator('.message.expanded').getByRole('button', { name: 'Details' }).click()
  await page.locator('.message.expanded .person', { hasText: 'Dana Scully' }).click()
  await page.getByRole('menuitem', { name: 'Add to contacts', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Already in your contacts')
  expect(await jmap.cards()).toHaveLength(1)
})

test('WM-CON-069: suggestions: arrows move, Enter or Tab picks, the next address completes, Esc closes only the list', async ({
  page,
  signIn,
}) => {
  const user = await newUser('con069')
  const jmap = await Jmap.as(user)
  for (const [n, e] of [
    ['Carol Danvers', 'carol@example.org'],
    ['Carla Dunn', 'carla@example.net'],
    ['Carlos Diaz', 'carlos@example.com'],
  ] as const)
    await jmap.createCard({ name: { full: n }, emails: { e1: { address: e } } })
  await signIn(user)
  await page.keyboard.press('c')
  const field = to(page)
  await field.fill('car')
  await expect(options(page)).toHaveCount(3)
  // scores are equal: ordered by address
  await expect(options(page)).toHaveText([/Carla Dunn/, /Carlos Diaz/, /Carol Danvers/])
  await expect(options(page).first()).toHaveAttribute('aria-selected', 'true')
  await field.press('ArrowDown')
  await expect(options(page).nth(1)).toHaveAttribute('aria-selected', 'true')
  await field.press('ArrowDown')
  await field.press('ArrowDown')
  await expect(options(page).first()).toHaveAttribute('aria-selected', 'true')
  await field.press('ArrowUp')
  await expect(options(page).nth(2)).toHaveAttribute('aria-selected', 'true')
  await field.press('Enter')
  await expect(field).toHaveValue('Carol Danvers <carol@example.org>, ')
  await expect(options(page)).toHaveCount(0)
  // the next address in the same field; Tab picks and stays in the field
  await field.pressSequentially('carlo')
  await expect(options(page)).toHaveText([/Carlos Diaz/])
  await field.press('Tab')
  await expect(field).toHaveValue('Carol Danvers <carol@example.org>, Carlos Diaz <carlos@example.com>, ')
  await expect(field).toBeFocused()
  // Escape closes the list and leaves Compose open
  await field.pressSequentially('carla')
  await expect(options(page)).toHaveCount(1)
  await field.press('Escape')
  await expect(options(page)).toHaveCount(0)
  await expect(compose(page)).toBeVisible()
  await expect(field).toHaveValue(/carla$/)
})

test('WM-CON-070: suggestions: mouse pick, at most 6, sent-to ranks over received-from, domain match', async ({
  page,
  signIn,
}) => {
  const user = await newUser('con070')
  const jmap = await Jmap.as(user)
  for (let i = 1; i <= 7; i++)
    await jmap.createCard({ name: { full: `Person ${i}` }, emails: { e1: { address: `p${i}@exa-${i}.example` } } })
  await jmap.putMail('I wrote this', { name: 'Zed Sent', email: 'zed@exa-sent.example' }, false)
  await jmap.putMail('They wrote this', { name: 'Rex Received', email: 'rex@exa-recv.example' }, true)
  await signIn(user)
  await page.keyboard.press('c')
  const field = to(page)
  await field.fill('exa')
  await expect(options(page)).toHaveCount(6)
  // someone I wrote to (3) beats the cards (2), who beat someone who only wrote to me (1, cut off)
  await expect(options(page).first()).toContainText('Zed Sent')
  await expect(options(page).filter({ hasText: 'Rex Received' })).toHaveCount(0)
  await expect(options(page).nth(1)).toContainText('Person 1')
  await options(page).nth(2).click()
  await expect(field).toHaveValue('Person 2 <p2@exa-2.example>, ')
  await expect(field).toBeFocused()
  await expect(options(page)).toHaveCount(0)
})
