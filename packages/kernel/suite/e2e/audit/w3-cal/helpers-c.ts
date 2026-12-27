import { mkdirSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { accountOf, ALICE, jmap, type Json, storedEvents } from './support.ts'

const EVIDENCE = '/Users/matt/Dev/research/haraka-e2e-audit-2026/evidence/w3-cal'

/** The screenshot of a bug, taken where the test sees it. */
export async function evidence(page: Page, bugId: string): Promise<void> {
  mkdirSync(EVIDENCE, { recursive: true })
  await page.screenshot({ path: `${EVIDENCE}/${bugId}.png` })
}

/** Removes every stored event whose text matches `text`, for events a test made through the UI. */
export async function removeStored(text: string): Promise<void> {
  const found: Json[] = await storedEvents(ALICE, { text })
  if (found.length === 0) return
  await jmap(ALICE, [
    ['CalendarEvent/set', { accountId: await accountOf(ALICE), destroy: found.map((e) => e.id) }, 'd'],
  ])
}
