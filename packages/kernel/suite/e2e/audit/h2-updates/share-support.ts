import type { Page } from '@playwright/test'
import { accountOf, expect, jmap, newUser, type Who } from './support.ts'

/** A folder for `owner`, and two other people whose names share a prefix. */
export async function setUp(): Promise<{ owner: Who; folder: string; prefix: string; people: Who[] }> {
  const owner = await newUser('ownr')
  const account = await accountOf(owner)
  const folder = `Team ${Date.now().toString(36)}`
  const [made] = await jmap(owner, [
    ['Mailbox/set', { accountId: account, create: { f: { name: folder, parentId: null } } }, 'f'],
  ])
  expect(made?.created?.f, JSON.stringify(made)).toBeTruthy()
  const prefix = `pq${Date.now().toString(36)}`
  return { owner, folder, prefix, people: [await newUser(`${prefix}a`), await newUser(`${prefix}b`)] }
}

/** Counts the Principal/query requests the page makes. */
export function countSearches(page: Page): () => number {
  let n = 0
  page.on('request', (r) => {
    if (r.method() === 'POST' && (r.postData() ?? '').includes('Principal/query')) n++
  })
  return () => n
}
