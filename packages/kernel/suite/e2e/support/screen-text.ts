import { expect, type Locator, type Page } from '@playwright/test'
import { measureFit } from './fit.ts'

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

const isLetter = (c: string | undefined): boolean => c !== undefined && /\p{L}/u.test(c)

/** Whether `word` stands in `text` with no letter or hyphen before it and no letter after it; an index loop, so no pattern backtracks. */
export function hasWord(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1))
    if (!isLetter(text[at - 1]) && text[at - 1] !== '-' && !isLetter(text[at + word.length])) return true
  return false
}

/** English words of the screen before it was translated: none may be left in French. */
export function expectNoEnglish(texts: readonly string[], words: readonly string[]): void {
  const found = words.filter((w) => texts.some((t) => hasWord(t, w)))
  expect(found, `English left on the screen:\n${texts.join('\n')}`).toEqual([])
}

/**
 * What a person reads in `scope`: visible text nodes and the text attributes of the scope and its elements, minus what
 * `skip` (a selector) names: the brand, the person's name, data the server wrote.
 */
export async function visibleTexts(scope: Locator, skip = ''): Promise<string[]> {
  return scope.evaluateAll((roots, skipSelector) => {
    const skipped = ['script', 'style', skipSelector].filter(Boolean).join(', ')
    const keep = (el: Element | null): boolean => {
      if (!el || el.closest(skipped)) return false
      const style = getComputedStyle(el)
      return style.visibility !== 'hidden' && style.display !== 'none' && el.getClientRects().length > 0
    }
    const out: string[] = []
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = (n.textContent ?? '').trim()
        if (text && keep(n.parentElement)) out.push(text)
      }
      for (const el of [root, ...root.querySelectorAll('[aria-label], [title], [placeholder]')])
        for (const attr of ['aria-label', 'title', 'placeholder']) {
          const value = el.getAttribute(attr)
          if (value && keep(el)) out.push(value)
        }
    }
    return out
  }, skip)
}

/** `expectNoEnglish` over the text of the elements of `scope`. */
export async function expectNoEnglishIn(scope: Locator, words: readonly string[], skip = ''): Promise<void> {
  expectNoEnglish(await visibleTexts(scope, skip), words)
}

const FORMATTED_WORDS = new Set(
  [
    'am pm at gmt utc now ago noon midnight today yesterday tomorrow',
    'sun mon tue wed thu fri sat sunday monday tuesday wednesday thursday friday saturday',
    'jan feb mar apr jun jul aug sep sept oct nov dec january february march april june july august september',
    'october november december',
  ]
    .join(' ')
    .split(' '),
)

const FORMATTED_UNITS = new Set(
  'second seconds minute minutes hour hours day days week weeks month months year years'.split(' '),
)

/** A date, a time or a relative time: `Intl` has no data for the pseudo-locale, so these come out in English. */
export function isFormatted(text: string): boolean {
  const words = text.split(/[\s,.:–-]+/).filter(Boolean)
  const counted = words.some((w) => /^\d+$/.test(w))
  return (
    words.length > 0 &&
    words.every(
      (w) =>
        w.length === 1 ||
        /^\d+(st|nd|rd|th)?$/.test(w) ||
        w.includes('/') ||
        FORMATTED_WORDS.has(w.toLowerCase()) ||
        (counted && FORMATTED_UNITS.has(w.toLowerCase())),
    )
  )
}

/**
 * The texts that show English letters but are no catalog message. The pseudo-language wraps a message in brackets, and
 * a piece of a sentence around an element has no unaccented letter left.
 */
export function bareTexts(texts: readonly string[], tokens: readonly string[] = []): string[] {
  return texts.filter(
    (t) => /[A-Za-z]/.test(t) && !tokens.includes(t) && !t.startsWith('[') && !t.endsWith(']') && !isFormatted(t),
  )
}

/**
 * Every text of the pseudo-language is wrapped in brackets; a sentence with an element inside has them at its two ends.
 * `tokens` are the names that stay as they are (a protocol, a standard).
 */
export function expectPseudo(texts: readonly string[], tokens: readonly string[] = []): void {
  expect(texts.length).toBeGreaterThan(0)
  expect(bareTexts(texts, tokens), 'text that bypasses the catalog').toEqual([])
}

/**
 * The screen fits a phone: the page never scrolls sideways, and no button inside `scope` cuts its own text short. Buttons
 * outside it (the shell's rail) belong to other screens; they come back in `cutElsewhere`.
 */
export async function expectFitsWidth(
  page: Page,
  scope = 'body',
): Promise<{ viewport: number; widest: number; cutElsewhere: string[] }> {
  const fit = await measureFit(page, 'button, [role=button], a.button, label.check', scope)
  expect(fit.page, 'the page scrolls sideways').toBeLessThanOrEqual(fit.window)
  expect(fit.clipped, 'buttons whose text is cut').toEqual([])
  return { viewport: fit.window, widest: fit.page, cutElsewhere: [...fit.outside] }
}
