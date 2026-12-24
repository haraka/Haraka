import type { Page } from '@playwright/test'

/**
 * The texts in `roots` that the pseudo-language did not wrap in brackets. A text is what an element holds around its own
 * elements: a sentence with a name in bold is one text, read without the name. `data` names the elements that hold what
 * a person or the server wrote (names, addresses, scope names), which stay as they are.
 */
export async function unwrapped(page: Page, roots: string, data: string): Promise<string[]> {
  return page.evaluate(
    ({ roots, data }) => {
      const bad: string[] = []
      const check = (text: string, where: string) => {
        const t = text.replace(/\s+/g, ' ').trim()
        if (/\p{L}/u.test(t) && !(t.startsWith('[') && t.endsWith(']'))) bad.push(`${where}: ${t}`)
      }
      for (const root of document.querySelectorAll<HTMLElement>(roots)) {
        for (const el of [root, ...root.querySelectorAll<HTMLElement>('*')]) {
          if (el.closest(data) || !el.checkVisibility() || ['SCRIPT', 'STYLE'].includes(el.tagName)) continue
          if (![...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && /\p{L}/u.test(n.textContent ?? '')))
            continue
          const copy = el.cloneNode(true) as HTMLElement
          for (const inner of copy.querySelectorAll(`${data}, input, select`)) inner.remove()
          check(copy.textContent ?? '', el.tagName.toLowerCase())
        }
        for (const el of root.querySelectorAll<HTMLElement>('[aria-label], [title], [placeholder]'))
          if (!el.closest(data) && el.checkVisibility())
            for (const name of ['aria-label', 'title', 'placeholder']) {
              const value = el.getAttribute(name)
              if (value !== null) check(value, name)
            }
      }
      return bad
    },
    { roots, data },
  )
}
