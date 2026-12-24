import { expect, type Page } from '@playwright/test'
import { operatorApi, unique } from './support.ts'
import { TENANT } from './support.ts'

/** The hash of every admin screen, with the items it shows made first; `cleanup` removes them. */
export async function adminScreens(): Promise<{ screens: Record<string, string>; cleanup: () => Promise<void> }> {
  const { directory } = await operatorApi()
  const person = await directory.createPrincipal({
    name: `${unique('sw')}@${TENANT.domain}`,
    emails: [`${unique('sw')}@${TENANT.domain}`],
    displayName: 'Marie Tremblay',
    password: 'sweep-password-1',
  })
  const group = await directory.createPrincipal({
    kind: 'group',
    name: `${unique('sg')}@${TENANT.domain}`,
    emails: [`${unique('sg')}@${TENANT.domain}`],
    members: [person.id],
  })
  const list = await directory.createPrincipal({
    kind: 'list',
    name: `${unique('sl')}@${TENANT.domain}`,
    emails: [`${unique('sl')}@${TENANT.domain}`],
    members: [person.id],
  })
  const shared = await directory.createPrincipal({
    kind: 'shared',
    name: `${unique('ss')}@${TENANT.domain}`,
    emails: [`${unique('ss')}@${TENANT.domain}`],
  })
  const domain = TENANT.domain
  const screens = {
    dashboard: '#/dashboard',
    menu: '#/dashboard',
    domains: '#/domains',
    domain: `#/domains/${domain}`,
    'domain setup': `#/domains/${domain}/setup`,
    'domain dns': `#/domains/${domain}/dns`,
    'domain publish': `#/domains/${domain}/publish`,
    accounts: '#/accounts',
    account: `#/accounts/${person.id}`,
    'shared mailbox': `#/accounts/${shared.id}`,
    groups: '#/groups',
    group: `#/groups/${group.id}`,
    list: `#/groups/${list.id}`,
    aliases: '#/aliases',
    tenants: '#/tenants',
    queue: '#/queue',
    bulk: '#/bulk',
    bans: '#/bans',
    certificates: '#/certificates',
    retention: '#/retention',
    suppression: '#/suppression',
    egress: '#/egress',
    shaping: '#/shaping',
    me: '#/me',
  }
  return {
    screens,
    cleanup: async () => {
      for (const principal of [shared, list, group, person]) await directory.deletePrincipal(principal.id)
    },
  }
}

/** Shows `screen` in `lang`, the operator already signed in. */
export async function showAdmin(page: Page, lang: string, screens: Readonly<Record<string, string>>, screen: string) {
  await page.goto(`/admin/?lang=${lang}${screens[screen]}`)
  await expect(page.locator('header.topbar')).toBeVisible()
  await expect(page.locator('main#main')).toBeVisible()
  if (screen === 'menu') {
    const menu = page.locator('.menu-button')
    if (await menu.isVisible()) await menu.click()
  }
  await page.waitForTimeout(400)
}

/** What a person or the server wrote: names, addresses, ids, values. The pseudo-language leaves it as it is. */
export const DATA: readonly string[] = [
  '.brand-name',
  '.who',
  '.avatar',
  'code',
  '.mono',
  '.check-name',
  '.check-detail',
  // the labels of DNS records are protocol names
  '.record-title',
]

/** Names that stay as they are: an acronym, a protocol, and the names of the things the operator made. */
export const TOKENS: readonly string[] = [
  'DNS',
  'acme',
  'Acme Inc',
  'Acme Inc (acme)',
  'Marie Tremblay',
  'IMAP',
  'POP3',
  'SMTP',
  'HTTP',
  'FILES',
  'RSA (rsa-sha256)',
  'Ed25519 (ed25519-sha256)',
  'ip1',
  'ip2',
  'mail.example.com mta-sts.example.com',
  'invalid_recipient',
  'mailbox_full',
  'spam',
  'reputation',
  'policy',
  'rate_limit',
  'dns',
  'auth',
  'greylist',
  'transient',
  'content',
  'virus',
  'other',
  // delivery classes and queue kinds, as the queue names them
  'remote',
  'local',
  'dsn',
  'report',
  'bulk',
  'default',
  'google',
  'run',
  'retention',
]

/** Text the server wrote in English by design: host names, an address with a name, the audit trail's detail. */
export const isServerText = (text: string): boolean =>
  /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(text) ||
  /<[^<>\s]+@[^<>\s]+>$/.test(text) ||
  /^[a-z-]+: \d+ messages in \d+ accounts, \d+ errors$/.test(text)
