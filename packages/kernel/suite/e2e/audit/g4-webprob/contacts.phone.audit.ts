import { Finger } from '../../webmail/touch.ts'
import { contactsReady, expect, type Json, Jmap, newUser, rowOf, test } from './support.ts'

test.use({ serviceWorkers: 'block' })

const person = (name: string): Json => ({
  name: { full: name, components: [{ kind: 'given', value: name }] },
  emails: { e1: { address: `${name.toLowerCase()}@example.org` } },
})

test('C2: an open contact has a Back button on a phone', async ({ page, signIn }) => {
  const user = await newUser('g4c2')
  await (await Jmap.as(user)).createCard(person('Zelda'))
  await signIn(user, '#/contacts')
  await contactsReady(page)
  await rowOf(page, 'Zelda').tap()
  const card = page.getByRole('article', { name: 'Zelda' })
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: 'Back' }).tap()
  await expect(card).toHaveCount(0)
  await expect(rowOf(page, 'Zelda')).toBeVisible()
})

test('C12: a long press on a contact row opens its menu', async ({ page, signIn, browserName }) => {
  const user = await newUser('g4c12')
  await (await Jmap.as(user)).createCard(person('Zelda'))
  await signIn(user, '#/contacts')
  await contactsReady(page)
  const box = await rowOf(page, 'Zelda').boundingBox()
  const finger = await Finger.down(page, browserName, { x: (box?.x ?? 0) + 40, y: (box?.y ?? 0) + 20 })
  await page.waitForTimeout(700)
  await expect(page.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible()
  await finger.up()
})
