import { expect, type APIRequestContext, type Page } from '@playwright/test'

/**
 * `defaultLanguage`: what the server's session names as the default language of the user (their domain's, else the
 * server's). `calendar`: the fake offers the calendars capability with one empty calendar.
 */
export async function reset(
  request: APIRequestContext,
  count = 60,
  options: {
    defaultLanguage?: string
    calendar?: boolean
    snooze?: boolean
    quotaPercent?: number | false
    labels?: Record<string, { name: string; color: string; icon: string }>
  } = {},
): Promise<void> {
  const r = await request.post('/__test/reset', { data: { count, ...options } })
  expect(r.ok()).toBe(true)
}

export interface ServerState {
  outbox: { from: string; rcpt: string[]; subject: string }[]
  pushStreams: number
  vacation: Record<string, unknown>
  webmailSettings: { appearance: Record<string, unknown>; labels: Record<string, Record<string, unknown>> }
  identities: Record<string, unknown>[]
  emails: {
    id: string
    messageId: string
    subject: string
    mailboxes: string[]
    keywords: Record<string, true>
    attachments: string[]
    text: string | null
    html: string | null
  }[]
}

export async function serverState(request: APIRequestContext): Promise<ServerState> {
  return (await (await request.get('/__test/state')).json()) as ServerState
}

/** Collects console errors and page errors; a test can assert there were none. */
export function watchErrors(page: Page): string[] {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    // The session probe before sign-in is an expected 401.
    if (m.type() === 'error' && !/401/.test(m.text())) errors.push(m.text())
  })
  return errors
}

export async function login(page: Page, username = 'alice@example.com', password = 'alice-password'): Promise<void> {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(username)
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
}

/**
 * Makes the device remember a language before the app starts, as an earlier choice would (`localStorage`). It runs at
 * every navigation of the page, so a later pick in the app is put back on reload.
 */
export async function seedDeviceLanguage(page: Page, language: string): Promise<void> {
  await page.addInitScript((value) => localStorage.setItem('haraka.language', value), language)
}

export const rows = (page: Page) => page.locator('.row:not(.placeholder)')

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
