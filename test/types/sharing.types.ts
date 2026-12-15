// Sharing: the contract fits the RFC shapes and the existing services, and refuses bad shapes.
import type { Principal } from 'haraka-suite/auth'
import type { AccountId, JmapRights, PrincipalId, Right } from 'haraka/core'
import type { CalendarRights, GroupwareStore } from 'haraka-suite/groupware'
import type { AddressBookRights, MailboxRights, PrincipalObject, ShareNotificationObject } from '#suite/jmap/index'
import type {
  AccountShare,
  AccountStore,
  GroupwareView,
  MailView,
  PrincipalResolver,
  SharingPrincipal,
} from 'haraka-suite/store'
import type { MatrixRow } from '../../conformance/sharing/matrix.ts'

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const yes = <T extends true>(t: T) => t

// the core table gives exactly the draft-35 CalendarRights the groupware contract already declared
export const calendarRights = yes<Same<JmapRights<'calendar'>, CalendarRights>>(true)
export const mailboxRights = yes<Same<MailboxRights['mayShare'], boolean>>(true)
export const addressBookRights =
  yes<Same<keyof AddressBookRights, 'mayRead' | 'mayWrite' | 'mayShare' | 'mayDelete'>>(true)

// the directory's principal is what sharing reads
export const fromDirectory = (p: Principal): SharingPrincipal => p

// views are drop-in stores for the protocol code
export const mailView = (v: MailView): AccountStore => v
export const groupwareView = (v: GroupwareView): GroupwareStore => v

export const delegate: AccountShare = {
  grantee: 'p-assistant' as PrincipalId,
  rights: { mailbox: 'lrswipkte', calendar: 'lrswite012' },
  send: 'on-behalf',
}

export const team: AccountShare = {
  grantee: 'anyone',
  // @ts-expect-error only mailbox, calendar and addressbook carry rights
  rights: { tasks: 'lr' },
  send: null,
}

// @ts-expect-error `c` is virtual: parsed away, never stored
export const virtual: Right = 'c'

// @ts-expect-error send rights are `as` or `on-behalf`
export const typo: AccountShare = { grantee: 'anyone', rights: {}, send: 'onbehalf' }

export const principal: PrincipalObject = {
  id: 'Pa',
  type: 'individual',
  name: 'Jane Doe',
  description: null,
  email: 'jane@example.com',
  timeZone: 'Europe/London',
  capabilities: { 'urn:ietf:params:jmap:mail:share': { mayShareWith: true } },
  accounts: null,
}

export const notification: ShareNotificationObject = {
  id: 'n1',
  created: '2026-11-30T00:00:00Z',
  changedBy: { name: 'Bob', email: 'bob@example.com', principalId: 'Pb' },
  objectType: 'Mailbox',
  objectAccountId: 'a1',
  objectId: 'm1',
  oldRights: null,
  newRights: { mayReadItems: true },
  name: 'Reports',
}

export const row: MatrixRow = {
  id: 'x',
  protocol: 'imap',
  kind: 'mailbox',
  operation: 'SELECT',
  requires: 'r',
  // @ts-expect-error refusals are wire text, not booleans
  refused: false,
}

export const resolverAccount = async (r: PrincipalResolver, a: AccountId) => (await r.byAccount(a))?.kind
