import { hasAnyRight, KNOWN_RIGHTS, minusRights, normalizeRights, type Rights, type ShareKind } from 'haraka/core'
import type { SendRight } from 'haraka/core/submission'

/**
 * # The sharing enforcement matrix (docs/reference/sharing.md §6)
 *
 * The security test of the sharing build: one row per (rights × protocol path × operation). `expandMatrix` turns each
 * row into concrete cases; the conformance suite (`conformance/sharing/`) runs every case against a real
 * server and compares the outcome. A row's outcome strings are the exact wire result.
 *
 * For a row `r` on an object of `r.kind` owned by A, with actor B:
 *
 * - `owner`: A does it: allowed.
 * - `grantee`: B holds `setup + requires` (and one letter of `anyOf`): allowed. A `send` row grants `send` instead.
 * - `missing-<x>`: B holds the same less `x`, for each required letter `x` (and with none of `anyOf`): `refused`, or
 *   `hidden` when what is left holds none of `KNOWN_RIGHTS`. A letter the kind's ties put back is skipped.
 * - `none`: B holds nothing: `hidden`.
 * - `group`, `anyone`: the `grantee` grant names a group B is in, or `anyone`: allowed.
 * - `other-tenant`: the `anyone` grant, B in another tenant: `hidden`.
 * - `revoked`: B was allowed, A removes the grant, B tries again on the same connection or session: `hidden`.
 *
 * `account` rows read the account template of `template` (or its `send`) instead of an object ACL.
 */
export type MatrixProtocol = 'imap' | 'jmap' | 'dav' | 'smtp' | 'sieve' | 'mcp'

export interface MatrixRow {
  readonly id: string
  readonly protocol: MatrixProtocol
  readonly kind: ShareKind | 'account'
  /** The operation, in the protocol's own terms. */
  readonly operation: string
  /** Every letter is needed. */
  readonly requires: Rights
  /** At least one of these is needed as well. */
  readonly anyOf?: Rights
  /** Held in every case so the operation can be reached (see the mailbox, select it). Not under test. */
  readonly setup?: Rights
  /** `account` rows: the kind whose template is read. */
  readonly template?: ShareKind
  /** `account` rows about submission: the send right needed. */
  readonly send?: SendRight
  /** The result when B knows the object but lacks a needed right. */
  readonly refused: string
  /** The result when B knows nothing about it; `refused` when absent. */
  readonly hidden?: string
}

const NOPERM = 'NO [NOPERM]'
const NONEXISTENT = 'NO [NONEXISTENT]'
const NEED = '403 need-privileges'

// biome-ignore format: one row per line reads as the table it is
export const ENFORCEMENT_MATRIX: readonly MatrixRow[] = [
  // IMAP, a mailbox in "Other Users/<owner>/" or "Shared Folders/<owner>/"
  { id: 'imap.list', protocol: 'imap', kind: 'mailbox', operation: 'LIST "" "*" shows it', requires: 'l', refused: 'not listed' },
  { id: 'imap.lsub', protocol: 'imap', kind: 'mailbox', operation: 'LIST (SUBSCRIBED) "" "*" shows it after SUBSCRIBE', requires: 'l', refused: 'not listed' },
  { id: 'imap.subscribe', protocol: 'imap', kind: 'mailbox', operation: 'SUBSCRIBE', requires: 'l', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.status', protocol: 'imap', kind: 'mailbox', operation: 'STATUS (MESSAGES UNSEEN)', requires: 'r', setup: 'l', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.select', protocol: 'imap', kind: 'mailbox', operation: 'SELECT', requires: 'r', setup: 'l', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.examine', protocol: 'imap', kind: 'mailbox', operation: 'EXAMINE', requires: 'r', setup: 'l', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.select.read-write', protocol: 'imap', kind: 'mailbox', operation: 'SELECT answers [READ-WRITE]', requires: '', anyOf: 'iwte', setup: 'lr', refused: '[READ-ONLY]' },
  { id: 'imap.fetch.seen', protocol: 'imap', kind: 'mailbox', operation: 'FETCH BODY[] sets \\Seen', requires: 's', setup: 'lr', refused: '\\Seen not set, OK' },
  { id: 'imap.store.seen', protocol: 'imap', kind: 'mailbox', operation: 'STORE +FLAGS (\\Seen)', requires: 's', setup: 'lr', refused: NOPERM },
  { id: 'imap.store.deleted', protocol: 'imap', kind: 'mailbox', operation: 'STORE +FLAGS (\\Deleted)', requires: 't', setup: 'lr', refused: NOPERM },
  { id: 'imap.store.keyword', protocol: 'imap', kind: 'mailbox', operation: 'STORE +FLAGS (\\Flagged $Label)', requires: 'w', setup: 'lr', refused: NOPERM },
  { id: 'imap.store.mixed', protocol: 'imap', kind: 'mailbox', operation: 'STORE +FLAGS (\\Seen \\Flagged) stores \\Flagged', requires: 'w', setup: 'lrs', refused: '\\Flagged not stored, OK' },
  { id: 'imap.append', protocol: 'imap', kind: 'mailbox', operation: 'APPEND', requires: 'i', refused: NOPERM, hidden: 'NO [TRYCREATE]' },
  { id: 'imap.append.seen', protocol: 'imap', kind: 'mailbox', operation: 'APPEND (\\Seen) keeps \\Seen', requires: 's', setup: 'lri', refused: '\\Seen not stored, OK' },
  { id: 'imap.append.deleted', protocol: 'imap', kind: 'mailbox', operation: 'APPEND (\\Deleted) keeps \\Deleted', requires: 't', setup: 'lri', refused: '\\Deleted not stored, OK' },
  { id: 'imap.append.keyword', protocol: 'imap', kind: 'mailbox', operation: 'APPEND ($Label) keeps $Label', requires: 'w', setup: 'lri', refused: '$Label not stored, OK' },
  { id: 'imap.copy.into', protocol: 'imap', kind: 'mailbox', operation: 'COPY from an own mailbox into it', requires: 'i', refused: NOPERM, hidden: 'NO [TRYCREATE]' },
  { id: 'imap.copy.from', protocol: 'imap', kind: 'mailbox', operation: 'COPY from it into an own mailbox', requires: 'r', setup: 'l', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.move.from', protocol: 'imap', kind: 'mailbox', operation: 'MOVE from it into an own mailbox', requires: 'te', setup: 'lr', refused: NOPERM },
  { id: 'imap.expunge', protocol: 'imap', kind: 'mailbox', operation: 'EXPUNGE', requires: 'e', setup: 'lrt', refused: NOPERM },
  { id: 'imap.close', protocol: 'imap', kind: 'mailbox', operation: 'CLOSE expunges', requires: 'e', setup: 'lrt', refused: 'nothing expunged, OK' },
  { id: 'imap.create.child', protocol: 'imap', kind: 'mailbox', operation: 'CREATE <it>/Child', requires: 'k', setup: 'l', refused: NOPERM },
  { id: 'imap.delete', protocol: 'imap', kind: 'mailbox', operation: 'DELETE', requires: 'x', setup: 'l', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.rename', protocol: 'imap', kind: 'mailbox', operation: 'RENAME to a sibling (account template has k)', requires: 'x', setup: 'l', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.myrights', protocol: 'imap', kind: 'mailbox', operation: 'MYRIGHTS', requires: '', anyOf: KNOWN_RIGHTS, refused: NONEXISTENT },
  { id: 'imap.getacl', protocol: 'imap', kind: 'mailbox', operation: 'GETACL', requires: 'a', setup: 'l', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.listrights', protocol: 'imap', kind: 'mailbox', operation: 'LISTRIGHTS <it> someone', requires: 'a', setup: 'l', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.setacl', protocol: 'imap', kind: 'mailbox', operation: 'SETACL <it> colleague lr', requires: 'a', setup: 'lr', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.setacl.beyond', protocol: 'imap', kind: 'mailbox', operation: 'SETACL <it> colleague lrw (grants w)', requires: 'aw', setup: 'lr', refused: NOPERM },
  { id: 'imap.deleteacl', protocol: 'imap', kind: 'mailbox', operation: 'DELETEACL <it> colleague', requires: 'a', setup: 'l', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.metadata.get', protocol: 'imap', kind: 'mailbox', operation: 'GETMETADATA <it> /shared/comment', requires: 'l', anyOf: 'rswip', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.metadata.set', protocol: 'imap', kind: 'mailbox', operation: 'SETMETADATA <it> (/private/comment "x")', requires: 'l', anyOf: 'rswip', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.notify', protocol: 'imap', kind: 'mailbox', operation: 'IDLE on it sees EXISTS after the owner appends', requires: 'r', setup: 'l', refused: 'no update' },
  { id: 'imap.quotaroot', protocol: 'imap', kind: 'mailbox', operation: "GETQUOTAROOT names the owner's root", requires: 'r', setup: 'l', refused: NOPERM, hidden: NONEXISTENT },
  { id: 'imap.create.top', protocol: 'imap', kind: 'account', template: 'mailbox', operation: 'CREATE "Other Users/<owner>/New"', requires: 'k', refused: NOPERM },

  // Sieve and SMTP
  { id: 'sieve.fileinto', protocol: 'sieve', kind: 'mailbox', operation: 'fileinto "Other Users/<owner>/<it>" in the actor\'s script', requires: 'p', refused: 'kept in INBOX' },
  { id: 'smtp.from.as', protocol: 'smtp', kind: 'account', send: 'as', operation: "submission with From: the owner's address", requires: '', refused: '550 5.7.1' },
  { id: 'smtp.from.on-behalf', protocol: 'smtp', kind: 'account', send: 'on-behalf', operation: "submission with From: the owner's address and Sender: the actor's", requires: '', refused: '550 5.7.1' },

  // JMAP Mail in the owner's account
  { id: 'jmap.mailbox.get', protocol: 'jmap', kind: 'mailbox', operation: 'Mailbox/get lists it', requires: 'l', refused: 'notFound' },
  { id: 'jmap.mailbox.sharewith.get', protocol: 'jmap', kind: 'mailbox', operation: 'Mailbox/get shareWith is not null', requires: 'a', setup: 'l', refused: 'shareWith null', hidden: 'notFound' },
  { id: 'jmap.mailbox.sharewith.set', protocol: 'jmap', kind: 'mailbox', operation: 'Mailbox/set shareWith { colleague: mayReadItems }', requires: 'a', setup: 'lr', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.mailbox.sharewith.beyond', protocol: 'jmap', kind: 'mailbox', operation: 'Mailbox/set shareWith { colleague: maySetKeywords }', requires: 'aw', setup: 'l', refused: 'forbidden' },
  { id: 'jmap.mailbox.rename', protocol: 'jmap', kind: 'mailbox', operation: 'Mailbox/set name', requires: 'x', setup: 'l', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.mailbox.child', protocol: 'jmap', kind: 'mailbox', operation: 'Mailbox/set create with parentId it', requires: 'k', setup: 'l', refused: 'forbidden', hidden: 'invalidProperties' },
  { id: 'jmap.mailbox.destroy', protocol: 'jmap', kind: 'mailbox', operation: 'Mailbox/set destroy', requires: 'x', setup: 'l', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.mailbox.subscribe', protocol: 'jmap', kind: 'mailbox', operation: 'Mailbox/set isSubscribed (per user)', requires: 'l', refused: 'notFound' },
  { id: 'jmap.email.query', protocol: 'jmap', kind: 'mailbox', operation: 'Email/query inMailbox it', requires: 'r', setup: 'l', refused: 'no ids', hidden: 'no ids' },
  { id: 'jmap.email.get', protocol: 'jmap', kind: 'mailbox', operation: 'Email/get of an email only in it', requires: 'r', setup: 'l', refused: 'notFound' },
  { id: 'jmap.email.blob', protocol: 'jmap', kind: 'mailbox', operation: 'download the blob of an email only in it', requires: 'r', setup: 'l', refused: '404' },
  { id: 'jmap.email.seen', protocol: 'jmap', kind: 'mailbox', operation: 'Email/set keywords/$seen', requires: 's', setup: 'lr', refused: 'forbidden' },
  { id: 'jmap.email.keyword', protocol: 'jmap', kind: 'mailbox', operation: 'Email/set keywords/$flagged', requires: 'w', setup: 'lr', refused: 'forbidden' },
  { id: 'jmap.email.add', protocol: 'jmap', kind: 'mailbox', operation: 'Email/set mailboxIds adds it', requires: 'i', setup: 'l', refused: 'forbidden', hidden: 'invalidProperties' },
  { id: 'jmap.email.remove', protocol: 'jmap', kind: 'mailbox', operation: 'Email/set mailboxIds removes it', requires: 'te', setup: 'lr', refused: 'forbidden' },
  { id: 'jmap.email.destroy', protocol: 'jmap', kind: 'mailbox', operation: 'Email/set destroy of an email only in it', requires: 'te', setup: 'lr', refused: 'forbidden' },
  { id: 'jmap.email.import', protocol: 'jmap', kind: 'mailbox', operation: 'Email/import into it', requires: 'i', setup: 'l', refused: 'forbidden', hidden: 'invalidProperties' },
  { id: 'jmap.email.copy.from', protocol: 'jmap', kind: 'mailbox', operation: 'Email/copy from the owner account into the own', requires: 'r', setup: 'l', refused: 'notFound' },
  { id: 'jmap.email.copy.into', protocol: 'jmap', kind: 'mailbox', operation: 'Email/copy from the own account into it', requires: 'i', setup: 'l', refused: 'forbidden', hidden: 'invalidProperties' },
  { id: 'jmap.mailbox.top', protocol: 'jmap', kind: 'account', template: 'mailbox', operation: 'Mailbox/set create with parentId null (mayCreateTopLevelMailbox)', requires: 'k', refused: 'forbidden', hidden: 'accountNotFound' },
  { id: 'jmap.submission.as', protocol: 'jmap', kind: 'account', send: 'as', operation: "EmailSubmission/set with an Identity of the owner's account", requires: '', refused: 'forbiddenFrom', hidden: 'accountNotFound' },
  { id: 'jmap.submission.on-behalf', protocol: 'jmap', kind: 'account', send: 'on-behalf', operation: 'EmailSubmission/set adds Sender: the actor', requires: '', refused: 'forbiddenFrom', hidden: 'accountNotFound' },
  { id: 'mcp.mail.read', protocol: 'mcp', kind: 'mailbox', operation: "mail_search with the owner's account", requires: 'r', setup: 'l', refused: 'no results' },
  { id: 'mcp.mail.send-as', protocol: 'mcp', kind: 'account', send: 'as', operation: "mail_send from the owner's address (scope mail:send)", requires: '', refused: 'tool error forbiddenFrom' },

  // JMAP Calendars and Contacts
  { id: 'jmap.calendar.get', protocol: 'jmap', kind: 'calendar', operation: 'Calendar/get lists it', requires: 'l', refused: 'notFound' },
  { id: 'jmap.calendar.sharewith', protocol: 'jmap', kind: 'calendar', operation: 'Calendar/set shareWith { colleague: mayReadItems }', requires: 'a', setup: 'lr', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.calendar.destroy', protocol: 'jmap', kind: 'calendar', operation: 'Calendar/set destroy', requires: 'x', setup: 'l', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.calendar.per-user', protocol: 'jmap', kind: 'calendar', operation: 'Calendar/set color (per user)', requires: 'l', refused: 'notFound' },
  { id: 'jmap.event.get', protocol: 'jmap', kind: 'calendar', operation: 'CalendarEvent/get', requires: 'r', setup: 'l', refused: 'notFound' },
  { id: 'jmap.event.create', protocol: 'jmap', kind: 'calendar', operation: 'CalendarEvent/set create in it', requires: 'iwte', setup: 'l', refused: 'forbidden', hidden: 'invalidProperties' },
  { id: 'jmap.event.update', protocol: 'jmap', kind: 'calendar', operation: 'CalendarEvent/set title', requires: 'iwte', setup: 'lr', refused: 'forbidden' },
  { id: 'jmap.event.update-own', protocol: 'jmap', kind: 'calendar', operation: 'CalendarEvent/set title of an event the actor owns', requires: '2', setup: 'lr', refused: 'forbidden' },
  { id: 'jmap.event.destroy', protocol: 'jmap', kind: 'calendar', operation: 'CalendarEvent/set destroy', requires: 'iwte', setup: 'lr', refused: 'forbidden' },
  { id: 'jmap.event.per-user', protocol: 'jmap', kind: 'calendar', operation: 'CalendarEvent/set alerts (per user)', requires: 's', setup: 'lr', refused: 'forbidden' },
  { id: 'jmap.event.rsvp', protocol: 'jmap', kind: 'calendar', operation: "CalendarEvent/set the owner's participationStatus", requires: '1', setup: 'lr', refused: 'forbidden' },
  { id: 'jmap.availability', protocol: 'jmap', kind: 'calendar', operation: 'Principal/getAvailability of the owner counts its events', requires: '0', refused: 'no busy periods' },
  { id: 'jmap.calendar.create', protocol: 'jmap', kind: 'account', template: 'calendar', operation: 'Calendar/set create (mayCreateCalendar)', requires: 'k', refused: 'forbidden', hidden: 'accountNotFound' },
  { id: 'jmap.addressbook.get', protocol: 'jmap', kind: 'addressbook', operation: 'AddressBook/get lists it', requires: 'l', refused: 'notFound' },
  { id: 'jmap.card.get', protocol: 'jmap', kind: 'addressbook', operation: 'ContactCard/get', requires: 'r', setup: 'l', refused: 'notFound' },
  { id: 'jmap.card.write', protocol: 'jmap', kind: 'addressbook', operation: 'ContactCard/set update', requires: 'iwte', setup: 'lr', refused: 'forbidden' },
  { id: 'jmap.addressbook.sharewith', protocol: 'jmap', kind: 'addressbook', operation: 'AddressBook/set shareWith', requires: 'a', setup: 'lr', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.addressbook.destroy', protocol: 'jmap', kind: 'addressbook', operation: 'AddressBook/set destroy', requires: 'x', setup: 'l', refused: 'forbidden', hidden: 'notFound' },

  // CalDAV / CardDAV on the owner's URLs (and the same through the mount in the actor's own home)
  { id: 'dav.home.list', protocol: 'dav', kind: 'calendar', operation: "PROPFIND Depth 1 on the owner's home lists it", requires: 'l', refused: 'not listed' },
  { id: 'dav.collection.propfind', protocol: 'dav', kind: 'calendar', operation: 'PROPFIND Depth 0 on it', requires: 'r', setup: 'l', refused: NEED, hidden: '404' },
  { id: 'dav.object.get', protocol: 'dav', kind: 'calendar', operation: 'GET an event', requires: 'r', setup: 'l', refused: NEED, hidden: '404' },
  { id: 'dav.report', protocol: 'dav', kind: 'calendar', operation: 'REPORT calendar-query / sync-collection', requires: 'r', setup: 'l', refused: NEED, hidden: '404' },
  { id: 'dav.put.new', protocol: 'dav', kind: 'calendar', operation: 'PUT a new event (bind)', requires: 'i', setup: 'lr', refused: NEED },
  { id: 'dav.put.update', protocol: 'dav', kind: 'calendar', operation: 'PUT a changed event (write-content)', requires: 'w', setup: 'lr', refused: NEED },
  { id: 'dav.put.own', protocol: 'dav', kind: 'calendar', operation: 'PUT a changed event the actor organizes (mayWriteOwn)', requires: '2', setup: 'lr', refused: NEED },
  { id: 'dav.put.per-user', protocol: 'dav', kind: 'calendar', operation: 'PUT changing only its VALARMs', requires: 's', setup: 'lr', refused: NEED },
  { id: 'dav.delete.object', protocol: 'dav', kind: 'calendar', operation: 'DELETE an event (unbind)', requires: 'te', setup: 'lr', refused: NEED },
  { id: 'dav.proppatch.per-user', protocol: 'dav', kind: 'calendar', operation: 'PROPPATCH displayname / calendar-color (per user)', requires: 'l', refused: '404' },
  { id: 'dav.proppatch.owner', protocol: 'dav', kind: 'calendar', operation: 'PROPPATCH calendar-description', requires: 'x', setup: 'l', refused: NEED, hidden: '404' },
  { id: 'dav.delete.collection', protocol: 'dav', kind: 'calendar', operation: "DELETE it at the owner's URL", requires: 'x', setup: 'l', refused: NEED, hidden: '404' },
  { id: 'dav.acl.read', protocol: 'dav', kind: 'calendar', operation: 'PROPFIND DAV:acl / DAV:invite', requires: 'a', setup: 'lr', refused: 'property 403' },
  { id: 'dav.share', protocol: 'dav', kind: 'calendar', operation: 'POST share-resource (or CS:share) granting read', requires: 'a', setup: 'lr', refused: NEED, hidden: '404' },
  { id: 'dav.card.put', protocol: 'dav', kind: 'addressbook', operation: 'PUT a new vCard', requires: 'i', setup: 'lr', refused: NEED },
  { id: 'dav.card.get', protocol: 'dav', kind: 'addressbook', operation: 'GET a vCard', requires: 'r', setup: 'l', refused: NEED, hidden: '404' },
  { id: 'dav.mkcalendar', protocol: 'dav', kind: 'account', template: 'calendar', operation: "MKCALENDAR in the owner's home", requires: 'k', refused: NEED, hidden: '404' },
  { id: 'dav.inbox', protocol: 'dav', kind: 'account', template: 'calendar', operation: "PROPFIND the owner's scheduling inbox", requires: 'r', refused: '404' },
  { id: 'dav.schedule.reply', protocol: 'dav', kind: 'account', template: 'calendar', operation: "PUT the owner's PARTSTAT on an invitation (REPLY with SENT-BY)", requires: '1', refused: NEED, hidden: '404' },
  { id: 'dav.schedule.invite', protocol: 'dav', kind: 'account', template: 'calendar', operation: "PUT an event the owner organizes (REQUEST with SENT-BY)", requires: 'iw', refused: NEED, hidden: '404' },
  { id: 'dav.freebusy', protocol: 'dav', kind: 'calendar', operation: 'outbox POST VFREEBUSY for the owner counts its events', requires: '0', refused: 'not counted' },
]

/**
 * The Files rows (CORE.md Appendix A). A directory's rights apply to the files in it. Kept apart from `ENFORCEMENT_MATRIX` until
 * the WebDAV and JMAP adapters have operations for them: those suites require one per row of the main table.
 */
// biome-ignore format: one row per line reads as the table it is
export const FILES_MATRIX: readonly MatrixRow[] = [
  // JMAP FileNode, in the owner's account
  { id: 'jmap.filenode.get', protocol: 'jmap', kind: 'files', operation: 'FileNode/get returns the directory', requires: 'l', refused: 'notFound' },
  { id: 'jmap.filenode.get.content', protocol: 'jmap', kind: 'files', operation: 'FileNode/get returns its properties (null without r)', requires: 'r', setup: 'l', refused: 'properties null' },
  { id: 'jmap.filenode.query', protocol: 'jmap', kind: 'files', operation: 'FileNode/query with parentId lists its children', requires: 'l', refused: 'no ids' },
  { id: 'jmap.filenode.blob', protocol: 'jmap', kind: 'files', operation: 'download the blob of a file in it', requires: 'r', setup: 'l', refused: '404', hidden: '404' },
  { id: 'jmap.filenode.create', protocol: 'jmap', kind: 'files', operation: 'FileNode/set create with parentId it', requires: 'i', setup: 'l', refused: 'forbidden', hidden: 'invalidProperties' },
  { id: 'jmap.filenode.content', protocol: 'jmap', kind: 'files', operation: 'FileNode/set blobId of a file in it', requires: 'w', setup: 'lr', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.filenode.rename', protocol: 'jmap', kind: 'files', operation: 'FileNode/set name of a file in it', requires: 'x', setup: 'lr', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.filenode.move.in', protocol: 'jmap', kind: 'files', operation: 'FileNode/set parentId it on an own node', requires: 'i', setup: 'l', refused: 'forbidden', hidden: 'invalidProperties' },
  { id: 'jmap.filenode.move.out', protocol: 'jmap', kind: 'files', operation: 'FileNode/set parentId on a file in it, to an own directory', requires: 'x', setup: 'lr', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.filenode.destroy', protocol: 'jmap', kind: 'files', operation: 'FileNode/set destroy of a file in it (goes to the owner\'s Trash)', requires: 'x', setup: 'lr', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.filenode.copy.from', protocol: 'jmap', kind: 'files', operation: 'FileNode/copy of a file in it into an own account', requires: 'r', setup: 'l', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.filenode.copy.into', protocol: 'jmap', kind: 'files', operation: 'FileNode/copy from an own account into it', requires: 'i', setup: 'l', refused: 'forbidden', hidden: 'invalidProperties' },
  { id: 'jmap.filenode.sharewith.get', protocol: 'jmap', kind: 'files', operation: 'FileNode/get shareWith is not null', requires: 'a', setup: 'l', refused: 'shareWith null', hidden: 'notFound' },
  { id: 'jmap.filenode.sharewith.set', protocol: 'jmap', kind: 'files', operation: 'FileNode/set shareWith { colleague: mayRead }', requires: 'a', setup: 'lr', refused: 'forbidden', hidden: 'notFound' },
  { id: 'jmap.filenode.sharewith.beyond', protocol: 'jmap', kind: 'files', operation: 'FileNode/set shareWith { colleague: mayModifyContent }', requires: 'aw', setup: 'l', refused: 'forbidden', hidden: 'forbidden' },
  // WebDAV, below /dav/files/<own account>/Shared with me/<name> (owner's account, the sharee's rights)
  { id: 'dav.files.list', protocol: 'dav', kind: 'files', operation: 'PROPFIND Depth 1 on it', requires: 'l', refused: NEED, hidden: '404' },
  { id: 'dav.files.get', protocol: 'dav', kind: 'files', operation: 'GET a file in it', requires: 'r', setup: 'l', refused: NEED, hidden: '404' },
  { id: 'dav.files.put.new', protocol: 'dav', kind: 'files', operation: 'PUT a new file in it', requires: 'i', setup: 'lr', refused: NEED },
  { id: 'dav.files.put.update', protocol: 'dav', kind: 'files', operation: 'PUT over a file in it', requires: 'w', setup: 'lr', refused: NEED },
  { id: 'dav.files.mkcol', protocol: 'dav', kind: 'files', operation: 'MKCOL in it', requires: 'i', setup: 'l', refused: NEED },
  { id: 'dav.files.delete', protocol: 'dav', kind: 'files', operation: 'DELETE a file in it (goes to the owner\'s Trash)', requires: 'x', setup: 'lr', refused: NEED },
  { id: 'dav.files.move.out', protocol: 'dav', kind: 'files', operation: 'MOVE a file in it to an own directory', requires: 'x', setup: 'lr', refused: NEED },
  { id: 'dav.files.move.in', protocol: 'dav', kind: 'files', operation: 'MOVE an own file into it', requires: 'i', setup: 'l', refused: NEED },
  { id: 'dav.files.copy.from', protocol: 'dav', kind: 'files', operation: 'COPY a file in it to an own directory', requires: 'r', setup: 'l', refused: NEED, hidden: '404' },
  { id: 'dav.files.copy.into', protocol: 'dav', kind: 'files', operation: 'COPY an own file into it', requires: 'i', setup: 'l', refused: NEED },
  { id: 'dav.files.proppatch', protocol: 'dav', kind: 'files', operation: 'PROPPATCH a dead property of a file in it', requires: 'w', setup: 'lr', refused: NEED },
  { id: 'dav.files.lock', protocol: 'dav', kind: 'files', operation: 'LOCK a file in it', requires: 'w', setup: 'lr', refused: NEED },
]

export type MatrixActor =
  | 'owner'
  | 'grantee'
  | `missing-${string}`
  | 'none'
  | 'group'
  | 'anyone'
  | 'other-tenant'
  | 'revoked'

export interface MatrixCase {
  readonly row: MatrixRow
  readonly actor: MatrixActor
  /** What B is granted (the object ACL, or the account template's kind); null: nothing. */
  readonly grant: Rights | null
  /** `account` send rows: the send right granted. */
  readonly send: SendRight | null
  /** `allowed`, or the row's refusal text. */
  readonly expect: string
}

/** Every case of every row (see the header). */
export function expandMatrix(rows: readonly MatrixRow[] = ENFORCEMENT_MATRIX): readonly MatrixCase[] {
  const cases: MatrixCase[] = []
  for (const row of rows) {
    const kind = row.kind === 'account' ? (row.template ?? 'mailbox') : row.kind
    const base = `${row.setup ?? ''}${row.requires}`
    const anyOf = row.anyOf ? [...row.anyOf] : ['']
    const full = normalizeRights(kind, `${base}${anyOf[0]}`)
    const hidden = row.hidden ?? row.refused
    const send = row.send ?? null
    const add = (actor: MatrixActor, grant: Rights | null, expect: string, sent: SendRight | null = null) =>
      cases.push({ row, actor, grant, send: sent, expect })
    add('owner', null, 'allowed')
    if (send) {
      add('grantee', null, 'allowed', send)
      add('none', null, hidden)
      add('revoked', null, hidden, send)
      continue
    }
    for (const letter of anyOf) add('grantee', normalizeRights(kind, `${base}${letter}`), 'allowed')
    const refusedOrHidden = (grant: Rights) => (hasAnyRight(grant, KNOWN_RIGHTS) ? row.refused : hidden)
    for (const letter of row.requires) {
      const grant = normalizeRights(kind, minusRights(full, letter))
      if (!grant.includes(letter)) add(`missing-${letter}`, grant, refusedOrHidden(grant))
    }
    if (row.anyOf) {
      const grant = normalizeRights(kind, minusRights(full, row.anyOf))
      add(`missing-${row.anyOf}`, grant, refusedOrHidden(grant))
    }
    add('none', null, hidden)
    add('group', full, 'allowed')
    add('anyone', full, 'allowed')
    add('other-tenant', full, hidden)
    add('revoked', full, hidden)
  }
  return cases
}

const cell = (s: string) => s.replaceAll('|', '\\|')

/** The matrix as the Markdown table in docs/reference/sharing.md §6. */
export function matrixMarkdown(rows: readonly MatrixRow[] = ENFORCEMENT_MATRIX): string {
  const lines = [
    '| id | object | operation | needs | setup | refused | hidden |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const r of rows) {
    const object = r.kind === 'account' ? `account (${r.template ?? 'send'})` : r.kind
    const needs = r.send
      ? `send ${r.send}`
      : [r.requires, r.anyOf ? `one of ${r.anyOf}` : ''].filter(Boolean).join(' + ')
    lines.push(
      `| ${[r.id, object, r.operation, needs, r.setup ?? '', r.refused, r.hidden ?? r.refused].map(cell).join(' | ')} |`,
    )
  }
  return `${lines.join('\n')}\n`
}
