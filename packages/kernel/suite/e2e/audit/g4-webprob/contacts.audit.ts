import { cardRows, contactsReady, expect, type Json, Jmap, newUser, rowOf, test } from './support.ts'

test.use({ serviceWorkers: 'block' })

const person = (name: string): Json => ({
  name: { full: name, components: [{ kind: 'given', value: name }] },
  emails: { e1: { address: `${name.toLowerCase()}@example.org` } },
})

test('C4: Escape closes the open contact', async ({ page, signIn }) => {
  const user = await newUser('g4c4')
  await (await Jmap.as(user)).createCard(person('Zelda'))
  await signIn(user, '#/contacts')
  await contactsReady(page)
  await rowOf(page, 'Zelda').click()
  await expect(page.getByRole('article', { name: 'Zelda' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('article', { name: 'Zelda' })).toHaveCount(0)
  await expect(page).toHaveURL(/#\/contacts$/)
  await expect(cardRows(page)).toHaveCount(1)
})

test('C4: the help table lists Escape on the Contacts screen', async ({ page, signIn }) => {
  await signIn(await newUser('g4c4h'), '#/contacts')
  await contactsReady(page)
  await page.keyboard.press('?')
  await expect(page.getByRole('dialog').getByText('Close the open contact')).toBeVisible()
})
