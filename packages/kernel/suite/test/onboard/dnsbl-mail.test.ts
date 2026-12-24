import assert from 'node:assert/strict'
import { isAscii } from 'node:buffer'
import { test } from 'node:test'
import type { DirectoryAdmin, Principal } from 'haraka/sasl'
import { dnsblNotice, operatorRecipients } from '../../src/onboard/index.ts'

const listed = {
  address: '8.8.8.8',
  list: 'zen.spamhaus.org',
  listed: true,
  answers: ['127.0.0.2', '127.0.0.10'],
  meanings: ['SBL: a spam source or spam operation', 'PBL: an end-user address range'],
  delist: 'https://check.spamhaus.org/',
}
const delisted = {
  address: '2a00:1450::1',
  list: 'bip.virusfree.cz',
  listed: false,
  answers: [],
  meanings: [],
  delist: 'https://www.virusfree.cz/en/help',
}

const notice = (changes: (typeof listed)[]) =>
  Buffer.from(
    dnsblNotice({
      me: 'mail.example.com',
      to: ['ops@example.com', 'root@example.net'],
      changes,
      date: new Date('2026-12-16T12:00:00Z'),
      messageId: '<dnsbl.1@mail.example.com>',
    }),
  ).toString('latin1')

test('a listing: the subject names it; the body gives the answers, what they mean and where to ask for removal', () => {
  const text = notice([listed])
  const split = text.indexOf('\r\n\r\n')
  const head = text.slice(0, split).replaceAll('\r\n ', ' ')
  const body = text.slice(split)
  assert.match(head, /^From: "Haraka on mail\.example\.com" <MAILER-DAEMON@mail\.example\.com>$/m)
  assert.match(head, /^To: ops@example\.com, root@example\.net$/m)
  assert.match(head, /^Subject: \[mail\.example\.com\] 8\.8\.8\.8 is listed on zen\.spamhaus\.org$/m)
  assert.match(head, /^Date: Wed, 16 Dec 2026 12:00:00 \+0000$/m)
  assert.match(head, /^Message-ID: <dnsbl\.1@mail\.example\.com>$/m)
  assert.match(head, /^Auto-Submitted: auto-generated$/m)
  assert.match(head, /^Content-Type: text\/plain; charset=utf-8$/m)
  assert.match(body, /^LISTED: 8\.8\.8\.8 on zen\.spamhaus\.org$/m)
  assert.match(body, /^ {2}127\.0\.0\.2: SBL: a spam source or spam operation$/m)
  assert.match(body, /^ {2}Removal: https:\/\/check\.spamhaus\.org\/$/m)
  assert.ok(!/[^\r]\n/.test(text), 'CRLF line ends')
  assert.ok(isAscii(Buffer.from(text, 'latin1')), 'ASCII')
})

test('a delisting, and several changes in one mail', () => {
  assert.match(
    notice([delisted]).replaceAll('\r\n ', ' '),
    /^Subject: \[mail\.example\.com\] 2a00:1450::1 is no longer listed on bip\.virusfree\.cz$/m,
  )
  const both = notice([listed, delisted])
  assert.match(both, /^Subject: \[mail\.example\.com\] Blocklists: 1 new listing, 1 delisting$/m)
  assert.match(both, /^NO LONGER LISTED: 2a00:1450::1 on bip\.virusfree\.cz$/m)
  assert.match(notice([listed, listed]), /^Subject: \[mail\.example\.com\] Blocklists: 2 new listings$/m)
})

const principal = (name: string, p: Partial<Principal> = {}): Principal =>
  ({ id: name, kind: 'individual', name, tenant: null, account: null, emails: [], disabled: false, ...p }) as Principal

test('the operators: every enabled principal with the operator role that has an address, over every page', async () => {
  const pages: Record<string, { items: Principal[]; next: string | null }> = {
    '': {
      items: [
        principal('root@example.com', { roles: ['operator'] }),
        principal('ops', { roles: ['operator'], emails: ['ops@example.com', 'ops2@example.com'] }),
        principal('gone@example.com', { roles: ['operator'], disabled: true }),
        principal('boss@acme.test', { roles: ['tenant-admin'], tenant: 'acme' as never }),
      ],
      next: 'p2',
    },
    p2: { items: [principal('noaddress', { roles: ['operator'] }), principal('user@example.com')], next: null },
  }
  const admin = {
    listPrincipals: async (q: { after?: string }) => pages[q.after ?? ''] as never,
  } as unknown as DirectoryAdmin
  assert.deepEqual(await operatorRecipients(admin, 'postmaster@mail.example.com'), [
    'root@example.com',
    'ops@example.com',
  ])
})

test('no operator with an address, or no directory to ask: the postmaster', async () => {
  const empty = { listPrincipals: async () => ({ items: [], next: null }) } as unknown as DirectoryAdmin
  assert.deepEqual(await operatorRecipients(empty, 'postmaster@mail.example.com'), ['postmaster@mail.example.com'])
  assert.deepEqual(await operatorRecipients(undefined, 'postmaster@mail.example.com'), ['postmaster@mail.example.com'])
})
