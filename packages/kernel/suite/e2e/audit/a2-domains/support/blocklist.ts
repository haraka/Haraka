import type { Page } from '@playwright/test'
import { publish } from '../fixtures.ts'
import type { AuditSuite } from './suite.ts'

export const ADDRESS = '203.0.114.7'
export const CLEAN = '203.0.114.9'
export const V6 = '2a02:26f0::1'
export const ZEN = 'zen.spamhaus.org'
export const ZEN_REMOVAL = 'https://check.spamhaus.org/'

/** The sending addresses the blocklist specs configure: two public ones, a private one and an IPv6 one. */
export const options = { ipv4: [ADDRESS, CLEAN, '10.0.0.1'], ipv6: [V6] }

/** The DNS name a blocklist is asked for an IPv4 address: its octets reversed under the list's zone. */
const queried = (ip: string, zone: string) => `${ip.split('.').reverse().join('.')}.${zone}`

/** 203.0.114.7 is on Spamhaus (SBL); the same list refuses to answer for 203.0.114.9 (open resolver). */
export async function listings(suite: AuditSuite, extra: { name: string; type: string; value: string }[] = []) {
  await publish(suite, [
    { name: queried(ADDRESS, ZEN), type: 'A', value: '127.0.0.2' },
    { name: queried(CLEAN, ZEN), type: 'A', value: '127.255.255.254' },
    ...extra,
  ])
}

export const card = (page: Page) => page.getByRole('region', { name: 'Blocklists' })
export const banner = (page: Page) => page.getByRole('complementary', { name: 'Blocklist status' })
export const row = (page: Page, address: string, list: string) =>
  card(page).locator(`tr[data-address="${address}"][data-list="${list}"]`)
export const utc = (d: number) => new Date(d).toISOString().slice(0, 16).replace('T', ' ')
