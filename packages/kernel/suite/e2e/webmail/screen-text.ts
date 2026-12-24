import { expect, type Page } from '@playwright/test'

/**
 * The text a person can read on the page: visible text nodes, the text attributes screen readers and tooltips use, and the
 * options of select lists. `skip` lists selectors whose subtree is the person's own data (a name they typed); an e-mail
 * address or a URL alone in a text is data too.
 */
export async function screenText(page: Page, scope = 'body', skip: readonly string[] = []): Promise<string[]> {
  return page.evaluate(
    ([selector, skipped]) => {
      const root = document.querySelector(selector)
      if (root === null) return []
      const out: string[] = []
      const own = (el: Element) => skipped.some((s) => el.closest(s) !== null)
      const add = (text: string | null | undefined) => {
        const t = (text ?? '').replace(/\s+/g, ' ').trim()
        if (t !== '' && !/^\S+@\S+$/.test(t) && !/^https?:\/\/\S+$/.test(t)) out.push(t)
      }
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if (node.nodeType === Node.TEXT_NODE) {
          const parent = node.parentElement
          if (parent === null || own(parent) || ['SCRIPT', 'STYLE', 'OPTION'].includes(parent.tagName)) continue
          if (parent.checkVisibility()) add(node.textContent)
          continue
        }
        const el = node as Element
        if (own(el)) continue
        if (el.tagName === 'OPTION') {
          if (el.parentElement?.checkVisibility()) add(el.textContent)
          continue
        }
        if (!el.checkVisibility()) continue
        for (const a of ['aria-label', 'title', 'placeholder', 'alt']) add(el.getAttribute(a))
      }
      return out
    },
    [scope, skip] as const,
  )
}

/** English words of the screen before it was translated: none may be left in French. */
export function expectNoEnglish(texts: readonly string[], words: readonly string[]): void {
  const found = words.filter((w) => texts.some((t) => new RegExp(`(?<![\\p{L}-])${w}(?![\\p{L}])`, 'u').test(t)))
  expect(found, `English left on the screen:\n${texts.join('\n')}`).toEqual([])
}

/**
 * Every text of the pseudo-language is wrapped in brackets; a sentence with an element inside has them at its two ends.
 * `tokens` are the names that stay as they are (a protocol, a standard).
 */
export function expectPseudo(texts: readonly string[], tokens: readonly string[] = []): void {
  expect(texts.length).toBeGreaterThan(0)
  const bare = texts.filter((t) => /\p{L}/u.test(t) && !tokens.includes(t) && !t.startsWith('[') && !t.endsWith(']'))
  expect(bare, 'text that bypasses the catalog').toEqual([])
}

/**
 * The screen fits a phone: the page never scrolls sideways, and no button inside `scope` cuts its own text short. Buttons
 * outside it (the shell's rail) belong to other screens; they come back in `cutElsewhere`.
 */
export async function expectFitsWidth(
  page: Page,
  scope = 'body',
): Promise<{ viewport: number; widest: number; cutElsewhere: string[] }> {
  const measured = await page.evaluate((selector) => {
    const root = document.querySelector(selector)
    const cut = [...document.querySelectorAll('button, [role=button], a.button, label.check')]
      .filter((el) => el.checkVisibility() && el.scrollWidth > el.clientWidth + 1)
      .map((el) => [root?.contains(el) === true, (el.textContent ?? '').trim().slice(0, 40)] as const)
    return { viewport: innerWidth, widest: document.documentElement.scrollWidth, cut }
  }, scope)
  expect(measured.widest, 'the page scrolls sideways').toBeLessThanOrEqual(measured.viewport)
  expect(
    measured.cut.filter(([inside]) => inside).map(([, text]) => text),
    'buttons whose text is cut',
  ).toEqual([])
  return {
    viewport: measured.viewport,
    widest: measured.widest,
    cutElsewhere: measured.cut.filter(([inside]) => !inside).map(([, text]) => text),
  }
}
