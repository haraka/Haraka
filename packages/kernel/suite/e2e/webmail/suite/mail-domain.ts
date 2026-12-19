import type { BrowserContext, Page } from '@playwright/test'

/** Alice's mail domain: her booking pages are served under it, and the suite server answers at 127.0.0.1 only. */
export const DOMAIN = 'suite.test'

const port = () => new URL(process.env.WEBMAIL_SUITE_URL as string).port

/** Where the owner's pages are, as the visitor opens them. */
export const bookOrigin = () => `http://${DOMAIN}:${port()}`

/** Lets the browser open the mail domain's address: its requests go to the suite server with the domain as Host. */
export async function reachMailDomain(context: BrowserContext): Promise<void> {
  await context.route(`${bookOrigin()}/**`, async (route) => {
    const url = new URL(route.request().url())
    const response = await route.fetch({
      url: `${process.env.WEBMAIL_SUITE_URL}${url.pathname}${url.search}`,
      headers: { ...route.request().headers(), host: url.host },
      maxRedirects: 0,
    })
    await route.fulfill({ response })
  })
}

/** Requests of the page's browser context to the booking pages, with the mail domain as Host. */
export function bookingApi(page: Page) {
  const headers = { host: `${DOMAIN}:${port()}` }
  return {
    get: (path: string) => page.request.get(path, { headers }),
    post: (path: string, options: { data: unknown }) => page.request.post(path, { ...options, headers }),
  }
}
