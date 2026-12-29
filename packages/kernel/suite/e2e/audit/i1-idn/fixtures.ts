import { expect, type Page, test as base } from '@playwright/test'
import { type Api, apiAs, type Bed, IDN, startBed } from '../../../test/idn/support/bed.ts'

export { expect, IDN }

/** Marks the running test as a known bug: it asserts the correct behaviour and must fail until the bug is fixed. IDN_SHOW_BUGS=1 shows the real failure. */
export function knownBug(id: string, what: string): void {
  if (!process.env.IDN_SHOW_BUGS) test.fail(true, `BUG ${id}: ${what}`)
}
export type { Api, Bed }

export const ANNA = { username: 'anna@xn--bcher-kva.example', password: 'anna-idn-password-1' }
export const BEN = { username: 'ben@xn--bcher-kva.example', password: 'ben-idn-password-1' }

export interface WorkerFixtures {
  bed: Bed
}

/** A suite with the IDN `bücher.example` (stored as its A-label) and two accounts on it. */
export const test = base.extend<object, WorkerFixtures>({
  bed: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a function uses from its first parameter
    async ({}, use) => {
      const bed = await startBed()
      const op = bed.operator
      await op.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
      for (const who of [ANNA, BEN]) {
        const name = who.username.split('@')[0] as string
        await op.directory.createPrincipal({
          kind: 'individual',
          name,
          emails: [who.username],
          password: who.password,
        })
      }
      await use(bed)
      await bed.close()
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  baseURL: async ({ bed }, use) => use(bed.url),
})

export async function webmailSignIn(page: Page, who: { username: string; password: string }): Promise<void> {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

export async function adminSignIn(page: Page, who: { username: string; password: string }): Promise<void> {
  await page.goto('/admin/')
  await page.getByLabel('Username or email').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
}

export { apiAs }
