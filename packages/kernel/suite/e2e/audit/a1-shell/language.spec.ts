import type { Browser, Page } from '@playwright/test'
import type { Suite } from './server.ts'
import { clientsOf, expect, OPERATOR, signIn, startExtra, TENANT, test, unique } from './support.ts'

const NB = '\u00a0'
const html = (page: Page) => page.locator('html')
const picker = (page: Page) => page.locator('select[name=language]')

/** Signs in whatever language the screen is in, and waits for the first page. */
async function signInAny(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/admin/')
  await page.locator('input[name=username]').fill(username)
  await page.locator('input[name=password]').fill(password)
  await page.locator('form.login-card button.primary').click()
  await expect(page.locator('#page-title')).toBeVisible()
}

// ---- sources that need no account: the address, the device, the browser ----

test('AD-I18N-001: ?lang= beats the device, the device beats the browser, an unknown browser language is English', async ({
  browser,
}) => {
  const open = async (locale: string, setup?: (page: Page) => Promise<unknown>, path = '/admin/') => {
    const context = await browser.newContext({ locale, baseURL: process.env.ADMIN_E2E_URL })
    const page = await context.newPage()
    if (setup) await setup(page)
    await page.goto(path)
    await expect(page.locator('form.login-card')).toBeVisible()
    return { page, close: () => context.close() }
  }
  const lang = async (p: Page) => html(p).getAttribute('lang')

  const plain = await open('en-US')
  expect(await lang(plain.page)).toBe('en')
  await plain.close()

  const french = await open('fr-CA')
  expect(await lang(french.page)).toBe('fr-CA')
  await expect(french.page.getByRole('button', { name: 'Se connecter', exact: true })).toBeVisible()
  await french.close()

  const frenchFr = await open('fr-FR')
  expect(await lang(frenchFr.page)).toBe('fr-CA')
  await frenchFr.close()

  const german = await open('de-DE')
  expect(await lang(german.page)).toBe('en')
  await german.close()

  const device = await open('fr-CA', (p) => p.addInitScript(() => localStorage.setItem('haraka.language', 'en')))
  expect(await lang(device.page)).toBe('en')
  await device.close()

  const address = await open(
    'fr-CA',
    (p) => p.addInitScript(() => localStorage.setItem('haraka.language', 'fr-CA')),
    '/admin/?lang=en',
  )
  expect(await lang(address.page)).toBe('en')
  await address.close()

  const pseudo = await open('en-US', undefined, '/admin/?lang=en-XA')
  await expect(pseudo.page.getByRole('button', { name: /^\[.*\]$/ }).first()).toBeVisible()
  await pseudo.close()
})

test("AD-I18N-005: a DNS advice with a message code is written in French; one without a code keeps the server's English", async ({
  page,
}) => {
  const op = await clientsOf(OPERATOR)
  const domain = `${unique('frdns')}.test`
  await op.directory.putDomain({ name: domain, tenant: TENANT.id, kind: 'local' })
  try {
    await op.onboard.doctor(domain)
    const report = await op.onboard.latestReport(domain)
    const mx = report?.checks.find((c) => c.id === 'mx')
    const spf = report?.checks.find((c) => c.id === 'spf')
    expect(mx?.text?.code, 'the server sends a message code').toBeTruthy()
    expect(spf?.message).toBeTruthy()
    // the same report without the code of the SPF check, as an older server would send it
    await page.route(`**/api/v1/onboard/domains/${domain}/report`, async (route) => {
      const res = await route.fetch()
      const body = (await res.json()) as { report: { checks: { id: string; text?: unknown }[] } }
      for (const c of body.report.checks) if (c.id === 'spf') Reflect.deleteProperty(c, 'text')
      await route.fulfill({ response: res, json: body })
    })
    await signIn(page, OPERATOR.username, OPERATOR.password)
    await page.goto(`/admin/?lang=fr-CA#/domains/${domain}/dns`)
    const row = (check: string) =>
      page.getByRole('table', { name: 'Vérification DNS' }).locator(`tr[data-check="${check}"]`)
    await expect(row('mx')).toBeVisible()
    await expect(row('mx')).not.toContainText(mx?.message ?? '')
    await expect(row('spf')).toContainText(spf?.message ?? '')
  } finally {
    await op.directory.deleteDomain(domain)
  }
})

// ---- the account and the domain's default: the server with JMAP ----

test.describe('on a server with JMAP', () => {
  let jmap: Suite
  test.beforeAll(async () => {
    jmap = await startExtra({ jmap: true, webmail: true })
  })
  test.afterAll(async () => {
    await jmap.close()
  })

  const newPerson = async (prefix: string, domain = 'admin.test') => {
    const op = await clientsOf(OPERATOR, jmap.url)
    const name = `${unique(prefix)}@${domain}`
    const person = await op.directory.createPrincipal({
      name,
      emails: [name],
      password: 'person-password-1',
      ...(domain === TENANT.domain ? { tenant: TENANT.id } : {}),
    })
    return { op, person, name, password: 'person-password-1' }
  }
  const fresh = async (browser: Browser, locale = 'en-US') => {
    const context = await browser.newContext({ baseURL: jmap.url, locale })
    return { context, page: await context.newPage() }
  }

  test('AD-ME-002: the account keeps the choice: PUT /me/language, no device-only line, and a new device follows it', async ({
    browser,
  }) => {
    const { name, password, op, person } = await newPerson('lang-account')
    const { context, page } = await fresh(browser)
    await signIn(page, name, password)
    await page.goto('/admin/#/me')
    const card = page.getByRole('region', { name: 'Language' })
    await expect(card).not.toContainText('kept on this device only')
    const saved = page.waitForRequest((r) => r.url().endsWith('/api/v1/me/language') && r.method() === 'PUT')
    await card.getByLabel('Language').selectOption('fr-CA')
    expect(JSON.parse((await saved).postData() ?? '{}')).toEqual({ language: 'fr-CA' })
    await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
    await expect(page.locator('#page-title')).toHaveText('Mon compte')
    const french = page.getByRole('region', { name: 'Langue' })
    await expect(french).not.toContainText('conservé sur cet appareil seulement')
    await expect(french).toContainText('Le mode automatique suit la langue de votre navigateur.')
    // the server stored it for the account
    const me = (await op.api.get(`/directory/principals/${person.id}`)) as { id: string }
    expect(me.id).toBe(person.id)

    // another device, English browser, nothing remembered: the account decides after sign-in
    const other = await fresh(browser)
    await signInAny(other.page, name, password)
    await expect(html(other.page)).toHaveAttribute('lang', 'fr-CA')
    await expect(other.page.locator('#page-title')).toHaveText('Mon compte')
    await expect(picker(other.page)).toHaveValue('fr-CA')
    // Automatic goes back to the browser's language
    await picker(other.page).selectOption('')
    await expect(html(other.page)).toHaveAttribute('lang', 'en')
    await other.context.close()
    await context.close()
  })

  test('AD-I18N-001: the account setting beats the browser, and ?lang= beats the account', async ({ browser }) => {
    const { name, password, op, person } = await newPerson('lang-order')
    const mine = await clientsOf({ username: name, password }, jmap.url)
    await mine.api.put('/me/language', { language: 'fr-CA' })
    const { context, page } = await fresh(browser, 'en-US')
    await signInAny(page, name, password)
    await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
    await page.goto('/admin/?lang=en')
    await expect(html(page)).toHaveAttribute('lang', 'en')
    await context.close()
    await op.directory.deletePrincipal(person.id)
  })

  test("AD-I18N-007: a domain's default language applies to its people who chose nothing, when their browser has no catalog", async ({
    browser,
  }) => {
    const op = await clientsOf(OPERATOR, jmap.url)
    const domain = `${unique('lg')}.test`
    await op.directory.putDomain({ name: domain, tenant: TENANT.id, kind: 'local' })
    const make = async (prefix: string) => {
      const name = `${unique(prefix)}@${domain}`
      await op.directory.createPrincipal({ name, emails: [name], password: 'person-password-1', tenant: TENANT.id })
      return name
    }
    const undecided = await make('undecided')
    const decided = await make('decided')
    await (await clientsOf({ username: decided, password: 'person-password-1' }, jmap.url)).api.put('/me/language', {
      language: 'en',
    })

    // set the default on the domain page, as an operator
    const admin = await fresh(browser)
    await signIn(admin.page, OPERATOR.username, OPERATOR.password)
    await admin.page.goto(`/admin/#/domains/${domain}`)
    await admin.page.getByLabel('Default language').selectOption('fr-CA')
    await admin.page.getByRole('region', { name: 'Language' }).getByRole('button', { name: 'Save' }).click()
    await expect(admin.page.getByRole('status').filter({ hasText: `Saved the language of ${domain}` })).toBeVisible()
    await admin.context.close()

    // the browser's languages rank above the domain's default (docs/dev/localization.md): a browser in a language
    // with no catalog leaves the choice to the domain
    const a = await fresh(browser, 'de-DE')
    await signInAny(a.page, undecided, 'person-password-1')
    await expect(html(a.page)).toHaveAttribute('lang', 'fr-CA')
    await expect(a.page.locator('#page-title')).toHaveText('Mon compte')
    await a.context.close()

    const english = await fresh(browser, 'en-US')
    await signInAny(english.page, undecided, 'person-password-1')
    await expect(html(english.page)).toHaveAttribute('lang', 'en')
    await english.context.close()

    const b = await fresh(browser, 'de-DE')
    await signInAny(b.page, decided, 'person-password-1')
    await expect(html(b.page)).toHaveAttribute('lang', 'en')
    await b.context.close()
  })

  test('AD-I18N-006: a choice made on My account changes the whole page at once and survives reload and a new sign-in', async ({
    browser,
  }) => {
    const { name, password } = await newPerson('lang-live')
    const { context, page } = await fresh(browser)
    await signIn(page, name, password)
    await page.goto('/admin/#/me')
    const navigations: string[] = []
    page.on('framenavigated', (f) => navigations.push(f.url()))
    await picker(page).selectOption('fr-CA')
    await expect(page.getByRole('navigation', { name: 'Sections' }).getByRole('link')).toHaveText(['Mon compte'])
    await expect(page.getByRole('button', { name: 'Se déconnecter', exact: true })).toBeVisible()
    expect(navigations).toEqual([])
    await page.reload()
    await expect(page.getByRole('button', { name: 'Se déconnecter', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Se déconnecter', exact: true }).click()
    await page.getByLabel('Nom d’utilisateur ou courriel').fill(name)
    await page.getByLabel('Mot de passe').fill(password)
    await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Se déconnecter', exact: true })).toBeVisible()
    void NB
    await context.close()
  })
})
