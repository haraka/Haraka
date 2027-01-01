import { expect, newUser, test } from './support.ts'

test.use({ serviceWorkers: 'block' })

/** After sign-in, so the route comes before the WebKit cookie route `signIn` installs: the later route runs first. */
async function withoutAdminUrl(page: import('@playwright/test').Page): Promise<void> {
  await page.route('**/webmail/config.json', async (route) => {
    const res = await route.fetch()
    await route.fulfill({ response: res, json: { ...(await res.json()), adminUrl: '' } })
  })
  await page.reload()
}

const HINT = /ask the operator of this server/
const FRENCH_HINT = /adressez-vous à la personne qui exploite ce serveur/

test('D15: Appearance says the theme and the language follow the account', async ({ page, signIn }) => {
  await signIn(await newUser('h1d15'), '#/settings/appearance')
  await expect(
    page.getByText('Your appearance choices and your language follow your account to every device.'),
  ).toBeVisible()
})

test('D15: the hint is in French', async ({ page, signIn }) => {
  await signIn(await newUser('h1d15f'), '?lang=fr-CA#/settings/appearance')
  await expect(
    page.getByText('Vos choix d’apparence et votre langue suivent votre compte sur tous vos appareils.'),
  ).toBeVisible()
})

test('D19: with the admin UI reachable, Settings shows no hint and the menu links to the account page', async ({
  page,
  signIn,
}) => {
  await signIn(await newUser('h1d19a'), '#/settings/sessions')
  await expect(page.getByRole('button', { name: 'Sign out everywhere' }).last()).toBeVisible()
  await expect(page.getByText(HINT)).toHaveCount(0)
  await page.getByRole('button', { name: /^Account / }).click()
  await expect(page.getByRole('menuitem', { name: 'Account & security' })).toBeVisible()
})

for (const tab of ['sessions', 'apps']) {
  test(`D19: with no admin URL the ${tab} tab names the operator`, async ({ page, signIn }) => {
    await signIn(await newUser('h1d19b'), `#/settings/${tab}`)
    await withoutAdminUrl(page)
    await expect(page.getByText(HINT)).toBeVisible()
    await expect(page.getByText(HINT)).toContainText('password')
    await expect(page.getByText(HINT)).toContainText('passkeys')
    await page.getByRole('button', { name: /^Account / }).click()
    await expect(page.getByRole('menuitem', { name: 'Account & security' })).toHaveCount(0)
  })
}

test('D19: an admin UI the page cannot reach gets the same hint', async ({ page, signIn, noise }) => {
  noise.allow(/ERR_FAILED|Blocked by Web Inspector/)
  await signIn(await newUser('h1d19c'), '#/settings/appearance')
  await page.route('**/admin/config.json', (route) => route.abort())
  await page.goto('/webmail/#/settings/sessions')
  await expect(page.getByText(HINT)).toBeVisible()
})

test('D19: the hint is in French', async ({ page, signIn }) => {
  await signIn(await newUser('h1d19d'), '?lang=fr-CA#/settings/sessions')
  await withoutAdminUrl(page)
  await expect(page.getByText(FRENCH_HINT)).toBeVisible()
})
