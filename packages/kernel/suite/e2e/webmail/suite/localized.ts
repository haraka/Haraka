import { type APIRequestContext, expect, type Page, type TestInfo } from '@playwright/test'
import { measureFit } from '../../support/fit.ts'
import { hasWord } from '../../support/screen-text.ts'
import { ALICE } from './global-setup.ts'

/** Everything a person reads inside `roots`: the visible text, and the text of labels, titles and placeholders. */
export async function readable(page: Page, roots: string): Promise<string> {
  return page.evaluate((selector) => {
    const out: string[] = []
    for (const root of document.querySelectorAll<HTMLElement>(selector)) {
      // biome-ignore lint/performance/useDomNodeTextContent: the rendered text is what a person reads
      out.push(root.innerText)
      for (const el of [root, ...root.querySelectorAll<HTMLElement>('[aria-label], [title], [placeholder]')])
        for (const name of ['aria-label', 'title', 'placeholder']) out.push(el.getAttribute(name) ?? '')
    }
    return out.join('\n')
  }, roots)
}

/** The English words of `words` that a screen still shows. */
export async function englishLeft(page: Page, roots: string, words: readonly string[]): Promise<string[]> {
  const text = await readable(page, roots)
  return words.filter((w) => hasWord(text, w))
}

/**
 * The texts inside `roots` that the pseudo-locale did not wrap in brackets. `data` names the elements that hold what a
 * person typed or the server stored (names, addresses, links): those stay as they are. `named` matches elements whose
 * own label is such data.
 */
export async function notPseudo(page: Page, roots: string, data: string, named = ''): Promise<string[]> {
  return page.evaluate(
    ({ roots, data, named }) => {
      const bad: string[] = []
      const check = (text: string, where: string) => {
        const t = text.trim()
        if (/\p{L}/u.test(t) && !(t.startsWith('[') && t.endsWith(']'))) bad.push(`${where}: ${t}`)
      }
      for (const root of document.querySelectorAll<HTMLElement>(roots)) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const el = node.parentElement
          if (el === null || el.closest(data) || !el.checkVisibility()) continue
          check(node.textContent ?? '', 'text')
        }
        for (const el of root.querySelectorAll<HTMLElement>('[aria-label], [title], [placeholder]')) {
          if ((named && el.matches(named)) || el.closest(data) || !el.checkVisibility()) continue
          for (const name of ['aria-label', 'title', 'placeholder']) {
            const value = el.getAttribute(name)
            if (value !== null) check(value, name)
          }
        }
      }
      return bad
    },
    { roots, data, named },
  )
}

/**
 * The page does not scroll sideways and no button, link or chip inside `roots` is cut off. The widths go to the report of the run, so
 * a French screen's room is on record.
 */
export async function fitsWidth(page: Page, info: TestInfo, screen: string, roots: string): Promise<void> {
  const fit = await measureFit(page, 'button, a.button, .chip, summary', roots)
  info.annotations.push({ type: 'width', description: `${screen}: page ${fit.page} of ${fit.window}` })
  expect(fit.page, `${screen}: the page scrolls sideways`).toBeLessThanOrEqual(fit.window)
  expect(fit.clipped, `${screen}: text is cut off`).toEqual([])
}

/** A signed-in webmail in `lang`, on `hash`. The sign-in page is English; `?lang=` is the explicit choice and is never remembered. */
export async function openIn(page: Page, lang: string, hash: string): Promise<void> {
  await page.goto(`/webmail/?lang=${lang}${hash}`)
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(page.locator('html')).toHaveAttribute('lang', lang)
}

const CONTACTS = 'urn:ietf:params:jmap:contacts'

interface JmapResult {
  readonly list?: { readonly id: string; readonly isDefault: boolean }[]
  readonly created?: { readonly c: { readonly id: string } }
}

/** A JMAP call as Alice, signed in with her password. */
async function jmap(
  request: APIRequestContext,
  method: string,
  args: (accountId: string) => Record<string, unknown>,
): Promise<JmapResult> {
  const headers = { authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}` }
  const session = (await (await request.get('/jmap/session', { headers })).json()) as {
    apiUrl: string
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts[CONTACTS] as string
  const res = await request.post(session.apiUrl, {
    headers,
    data: {
      using: ['urn:ietf:params:jmap:core', CONTACTS],
      methodCalls: [[method, { accountId, ...args(accountId) }, 'a']],
    },
  })
  expect(res.ok()).toBe(true)
  const body = (await res.json()) as { methodResponses: [string, JmapResult, string][] }
  return body.methodResponses[0]?.[1] ?? {}
}

/** A contact with every field the card shows, made without the editor (a phone has no way to open the new-contact editor). */
export async function seedContact(request: APIRequestContext, card: Record<string, unknown>): Promise<string> {
  const books = await jmap(request, 'AddressBook/get', () => ({ ids: null }))
  const book = books.list?.find((b) => b.isDefault)?.id as string
  const made = await jmap(request, 'ContactCard/set', () => ({
    create: { c: { '@type': 'Card', version: '2.0', kind: 'individual', addressBookIds: { [book]: true }, ...card } },
  }))
  return made.created?.c.id as string
}

/** Cleanup after a test; a failure of the test itself stays the error to read. */
export async function destroyContact(request: APIRequestContext, id: string): Promise<void> {
  await jmap(request, 'ContactCard/set', () => ({ destroy: [id] })).catch(() => undefined)
}

/** Brings the folders drawer on screen on a phone, where the sidebar is off to the side until the first button of the top bar opens it. */
export async function revealSidebar(page: Page, sidebar: string): Promise<void> {
  const onScreen = () =>
    page.evaluate((selector) => {
      const box = document.querySelector(selector)?.getBoundingClientRect()
      return box !== undefined && box.right > 0 && box.left < innerWidth
    }, sidebar)
  if (await onScreen()) return
  await page.getByRole('banner').getByRole('button').first().click()
  await expect.poll(onScreen).toBe(true)
}

/** Removes the messages of Alice's account with `subject`: a test that sends mail leaves nothing behind for the next spec. */
export async function destroyMessages(request: APIRequestContext, subject: string): Promise<void> {
  const headers = { authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}` }
  const session = (await (await request.get('/jmap/session', { headers })).json()) as {
    apiUrl: string
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail']
  const res = await request.post(session.apiUrl, {
    headers,
    data: {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: [
        ['Email/query', { accountId, filter: { subject } }, 'q'],
        ['Email/set', { accountId, '#destroy': { resultOf: 'q', name: 'Email/query', path: '/ids' } }, 's'],
      ],
    },
  })
  expect(res.ok()).toBe(true)
}
