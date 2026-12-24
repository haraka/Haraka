import { expect, type Page } from '@playwright/test'

/** A small Android, an iPhone, a large Android and a desktop. */
export const WIDTHS = [360, 390, 412, 1400] as const

/** What must show its whole text: a control, a tab, a rail tab, a chip, a table header. */
export const CLIPPABLE =
  'button, [role=tab], a.rail-app, a.button, a.skip, summary, .chip, label.check, th, .cal-allday .gutter, .cal-head .zone'

export interface Fit {
  /** Width of the document. */
  readonly page: number
  /** Width of the window. */
  readonly window: number
  /** Elements inside `scope` whose text overflows their box: `text (scrollWidth > clientWidth)`. */
  readonly clipped: readonly string[]
  /** The same elements outside `scope`. */
  readonly outside: readonly string[]
}

/** The widest thing on the page, and the visible elements of `selector` whose own text overflows their box. */
export async function measureFit(page: Page, selector = CLIPPABLE, scope = 'body'): Promise<Fit> {
  return page.evaluate(
    ([clippable, within]) => {
      const inside: string[] = []
      const outside: string[] = []
      for (const el of document.querySelectorAll<HTMLElement>(clippable)) {
        // the title of an event is the person's own and ends in an ellipsis by design
        if (el.matches('.event-bar, .month-event') || !el.checkVisibility() || el.scrollWidth <= el.clientWidth + 1)
          continue
        const name = el.textContent?.trim() || el.getAttribute('aria-label') || el.className
        ;(el.closest(within) === null ? outside : inside).push(
          `${name.slice(0, 40)} (${el.scrollWidth} > ${el.clientWidth})`,
        )
      }
      return {
        page: document.documentElement.scrollWidth,
        window: document.documentElement.clientWidth,
        clipped: inside,
        outside,
      }
    },
    [selector, scope] as const,
  )
}

/** The problems of a measured screen, one line each; empty when it fits. */
export function fitProblems(fit: Fit): string[] {
  return [
    ...(fit.page > fit.window ? [`the page scrolls sideways: ${fit.page} > ${fit.window}`] : []),
    ...[...fit.clipped, ...fit.outside].map((c) => `cut: ${c}`),
  ]
}

/** `visit` shows one screen of an app at the page's current width. Problems come back as `width screen: problem`. */
export async function sweepWidths(
  page: Page,
  screens: readonly string[],
  visit: (screen: string) => Promise<void>,
  widths: readonly number[] = WIDTHS,
): Promise<string[]> {
  const problems: string[] = []
  for (const width of widths) {
    await page.setViewportSize({ width, height: width < 600 ? 800 : 900 })
    for (const screen of screens) {
      await visit(screen)
      for (const problem of fitProblems(await measureFit(page))) problems.push(`${width} px, ${screen}: ${problem}`)
    }
  }
  return problems
}

export const expectFits = (problems: readonly string[]): void => expect(problems, 'what does not fit').toEqual([])
