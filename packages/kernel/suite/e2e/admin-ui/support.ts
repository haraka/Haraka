import { expect, type Page } from '@playwright/test'
import { ApiClient } from '../../src/admin-ui/api.ts'
import { AuthClient } from '../../src/admin-ui/auth.ts'
import { DirectoryApi, type Principal } from '../../src/admin-ui/directory.ts'
import { ListsApi } from '../../src/admin-ui/lists.ts'
import { ServerApi } from '../../src/admin-ui/server-api.ts'
import { TodoApi } from '../../src/admin-ui/todo.ts'
import { cookieFetch } from '../../test/admin-ui/support/http.ts'
import { OPERATOR } from '../../test/admin-ui/support/server.ts'

export { OPERATOR }
export { TENANT, TENANT_ADMIN, USER } from '../../test/admin-ui/support/seed.ts'

export const url = () => process.env.ADMIN_E2E_URL as string

export const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`

/** Collects page errors and console errors (CSP violations among them); a test asserts there were none. */
export function watchErrors(page: Page): string[] {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    // Failed API calls the test provokes on purpose log as resource errors with their status.
    if (m.type() === 'error' && !/status of (400|401|403|404|409|503)/.test(m.text())) errors.push(m.text())
  })
  return errors
}

export async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/admin/')
  await page.getByLabel('Username or email').fill(username)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
}

export const nav = (page: Page) => page.getByRole('navigation', { name: 'Sections' })

/** The operator's directory, lists and to-do clients, outside the browser, for test set-up. */
export async function operatorApi(): Promise<{
  directory: DirectoryApi
  lists: ListsApi
  todo: TodoApi
  auth: AuthClient
}> {
  const f = cookieFetch(url())
  const auth = new AuthClient(`${url()}/auth`, f)
  await auth.login(OPERATOR)
  const api = new ApiClient({ base: `${url()}/api/v1`, csrf: auth.csrf, fetch: f })
  return {
    directory: new DirectoryApi(api),
    lists: new ListsApi(api, new ServerApi(api)),
    todo: new TodoApi(api),
    auth,
  }
}

/** A fresh account in the seed tenant's domain. */
export async function newUser(prefix: string, password = 'user-password-1'): Promise<Principal & { password: string }> {
  const { directory } = await operatorApi()
  const name = `${unique(prefix)}@admin.test`
  return { ...(await directory.createPrincipal({ name, emails: [name], password })), password }
}

/** Publishes records in the server's test DNS zone. */
export async function publish(records: readonly { name: string; type: string; value: string }[]): Promise<void> {
  const res = await fetch(`${url()}/__test/dns`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ records }),
  })
  expect(res.ok).toBe(true)
}

/** Stops the server's clock at one instant during `fn`, so TOTP codes made for that instant stay valid. */
export async function withFrozenClock<T>(fn: (at: number) => Promise<T>): Promise<T> {
  const at = Date.now()
  const res = await fetch(`${url()}/__test/clock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ at }),
  })
  expect(res.ok).toBe(true)
  try {
    return await fn(at)
  } finally {
    await fetch(`${url()}/__test/clock`, { method: 'DELETE' })
  }
}

export interface ContrastViolation {
  readonly selector: string
  readonly text: string
  readonly ratio: number
  readonly fg: string
  readonly bg: string
}

/**
 * Alpha-composited WCAG AA (4.5:1) visible-text contrast audit across every visible text-bearing element.
 * Walks ancestor backgrounds and opacities to compute effective composited foreground and background colours.
 */
export async function assertWcagContrast(page: Page, name: string, minRatio = 4.5): Promise<void> {
  const violations = await page.evaluate(async (threshold: number) => {
    for (const anim of document.getAnimations()) {
      try {
        anim.finish()
      } catch {
        // ignore infinite animations
      }
    }
    await new Promise<void>((r) => requestAnimationFrame(() => r()))
    type Rgba = [number, number, number, number]
    const parseColor = (s: string): Rgba | null => {
      const rgb = s.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/)
      if (rgb && rgb[1] !== undefined && rgb[2] !== undefined && rgb[3] !== undefined) {
        let a = 1
        if (rgb[4] !== undefined) a = rgb[4].endsWith('%') ? Number.parseFloat(rgb[4]) / 100 : Number.parseFloat(rgb[4])
        return [Number.parseFloat(rgb[1]), Number.parseFloat(rgb[2]), Number.parseFloat(rgb[3]), a]
      }
      const srgb = s.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)/)
      if (srgb && srgb[1] !== undefined && srgb[2] !== undefined && srgb[3] !== undefined) {
        let a = 1
        if (srgb[4] !== undefined)
          a = srgb[4].endsWith('%') ? Number.parseFloat(srgb[4]) / 100 : Number.parseFloat(srgb[4])
        return [Number.parseFloat(srgb[1]) * 255, Number.parseFloat(srgb[2]) * 255, Number.parseFloat(srgb[3]) * 255, a]
      }
      return null
    }
    const over = (fg: Rgba, bg: [number, number, number]): [number, number, number] => {
      const a = Math.max(0, Math.min(1, fg[3]))
      return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)]
    }
    const lum = ([r, g, b]: [number, number, number]): number => {
      const lin = (c: number) => {
        const v = c / 255
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }
    const fmt = ([r, g, b]: [number, number, number]) => `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`

    const out: ContrastViolation[] = []
    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'OPTION', 'OPTGROUP', 'TITLE', 'SVG'])
    for (const el of document.querySelectorAll('*')) {
      if (skipTags.has(el.tagName) || el.closest('svg, dialog:not([open])')) continue
      // Skip disabled controls (exempt under WCAG 2.1 SC 1.4.3 inactive UI components)
      if (el.closest('[disabled], [aria-disabled="true"]')) continue
      const hasDirectText = Array.from(el.childNodes).some(
        (n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim().length > 0,
      )
      if (!hasDirectText) continue
      const rect = el.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) continue

      // Collect chain from documentElement down to el, checking visibility & opacity along the way
      const chain: Element[] = []
      let cur: Element | null = el
      let hidden = false
      while (cur) {
        const cs = getComputedStyle(cur)
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number.parseFloat(cs.opacity) <= 0.01) {
          hidden = true
          break
        }
        chain.push(cur)
        cur = cur.parentElement
      }
      if (hidden) continue
      chain.reverse()

      let bg: [number, number, number] = [255, 255, 255]
      let effOpacity = 1
      for (const node of chain) {
        const cs = getComputedStyle(node)
        const op = Number.parseFloat(cs.opacity)
        effOpacity *= Number.isFinite(op) ? op : 1
        const c = parseColor(cs.backgroundColor)
        if (c && c[3] > 0) bg = over([c[0], c[1], c[2], c[3] * effOpacity], bg)
      }

      const cs = getComputedStyle(el)
      const fgParsed = parseColor(cs.color)
      if (!fgParsed) continue
      const fg = over([fgParsed[0], fgParsed[1], fgParsed[2], fgParsed[3] * effOpacity], bg)
      const l1 = lum(fg)
      const l2 = lum(bg)
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
      if (ratio < threshold) {
        const cls =
          typeof el.className === 'string' && el.className.trim()
            ? `.${el.className.trim().split(/\s+/).join('.')}`
            : ''
        out.push({
          selector: `${el.tagName.toLowerCase()}${cls}`,
          text: (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40),
          ratio: Number(ratio.toFixed(2)),
          fg: fmt(fg),
          bg: fmt(bg),
        })
      }
    }
    return out
  }, minRatio)
  expect(
    violations,
    `${name}: WCAG AA contrast violations (<${minRatio}:1):
${violations.map((v) => `  ${v.selector} "${v.text}" -> ${v.ratio}:1 (${v.fg} on ${v.bg})`).join('\n')}`,
  ).toEqual([])
}
