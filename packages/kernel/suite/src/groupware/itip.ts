import { createServiceRef } from 'haraka/core'
import type {
  AccountId,
  BaseCtx,
  Cancellable,
  ContextKind,
  DecideSpec,
  MailboxId,
  ObserveSpec,
  PrincipalId,
  QueueId,
  TransformSpec,
  Uid,
} from 'haraka/core'
import type { CollectionId, ObjectId } from './ids.ts'
import type { ItipMethodName, LocalDateTime } from './jscalendar.ts'
import type { ParsedItip } from './parsed.ts'
import type { GroupwareOrigin } from './store.ts'

/** RFC 5546 §3.6 / RFC 6638 §3.2.9 request-status codes the scheduler reports per recipient. */
export type ScheduleStatus =
  /** Pending: queued for iMIP. */
  | '1.0'
  /** Sent (delivered to a local inbox, or handed to the queue). */
  | '1.1'
  | '1.2'
  | '2.0'
  /** Invalid calendar user. */
  | '3.7'
  /** No scheduling privileges. */
  | '3.8'
  /** Could not deliver (no route, outbound refused). */
  | '5.1'
  /** Invalid date/time. */
  | '5.2'
  /** No scheduling support for the user (e.g. iMIP disabled). */
  | '5.3'

/**
 * One iTIP message (RFC 5546), outgoing or incoming. `recurrenceIds` lists the instances it concerns: `[null]` is the
 * whole series.
 */
export interface ItipMessage {
  readonly method: ItipMethodName
  readonly uid: string
  readonly sequence: number
  readonly recurrenceIds: readonly (LocalDateTime | null)[]
  /** ORGANIZER cal-address, lower-cased. */
  readonly organizer: string
  /** The cal-address the message is from: the organizer for REQUEST/ADD/CANCEL/DECLINECOUNTER, an attendee otherwise. */
  readonly from: string
  /** The parsed `text/calendar` body; `parsed.ical` is what goes on the wire. */
  readonly parsed: ParsedItip
  /** COMMENT, for JMAP CalendarEventNotification `comment`. */
  readonly comment: string | null
}

export interface ImipOutbound {
  readonly account: AccountId
  readonly principal: PrincipalId | null
  /** The RFC 5322 From mailbox; must be one of the principal's addresses (no spoofing, RFC 6047 §5). */
  readonly from: string
  /** Recipient cal-addresses; `mailto:` ones go by iMIP, local ones straight to their inbox. */
  readonly to: readonly string[]
  readonly message: ItipMessage
  readonly origin: GroupwareOrigin
}

export interface ImipRecipientResult {
  readonly calendarAddress: string
  readonly status: ScheduleStatus
  /** Set when the message went into the outbound queue. */
  readonly queueId?: QueueId
}

/**
 * An iTIP message found in a delivered mail: a `text/calendar` part with METHOD (RFC 6047 §2.4). Built by the delivery
 * step after the copy was stored.
 */
export interface ImipInbound {
  readonly account: AccountId
  /** The envelope recipient that resolved to `account`. */
  readonly recipient: string
  readonly sender: {
    readonly envelopeFrom: string
    readonly headerFrom: string
    /** DMARC pass, or a DKIM signature aligned with `headerFrom` (07 mailauth findings); RFC 6047 §5 spoofing. */
    readonly aligned: boolean
  }
  readonly message: ItipMessage
  /** Where the mail itself was stored, for clients that act on it. */
  readonly stored: { readonly mailbox: MailboxId; readonly uid: Uid } | null
}

export type ImipInboundResult =
  | {
      readonly outcome: 'applied'
      readonly collection: CollectionId
      readonly id: ObjectId
      readonly name: string
    }
  /** A new invitation kept in the scheduling inbox for the user (CalDAV inbox, JMAP CalendarEventNotification). */
  | { readonly outcome: 'pending'; readonly name: string }
  | {
      readonly outcome: 'ignored'
      readonly reason:
        | 'disabled'
        | 'policy'
        | 'not-aligned'
        | 'no-match'
        | 'not-participant'
        | 'stale'
        | 'unsupported-method'
        | 'invalid'
    }

/**
 * Scheduling over mail (RFC 6047) for DAV implicit scheduling (RFC 6638), JMAP `sendSchedulingMessages` and the
 * delivery step. Outgoing messages leave through the outbound queue; local recipients are delivered internally.
 */
export interface ImipService {
  send(outbound: ImipOutbound, signal?: Cancellable): Promise<readonly ImipRecipientResult[]>
  /**
   * Applies REPLY to the organizer's event (PARTSTAT, scheduleSequence/scheduleUpdated), REQUEST/ADD/CANCEL to the
   * attendee's copy, REFRESH by re-sending. Never throws for a bad message: that is `ignored`.
   */
  receive(inbound: ImipInbound, signal?: Cancellable): Promise<ImipInboundResult>
}

export const imipServiceRef = createServiceRef<ImipService>('groupware.imip')

/** One iMIP message, sent or received. */
export interface ImipEvent {
  readonly account: AccountId
  readonly direction: 'outbound' | 'inbound'
  readonly origin: GroupwareOrigin
}

export interface ImipCtx<C> extends BaseCtx<C> {
  /** The iMIP message being sent or received. */
  readonly imip: ImipEvent
}

/** For the iMIP scheduling hooks of haraka-suite. */
export interface ImipContext extends ContextKind<ImipCtx<unknown>, ImipEvent> {}

/**
 * Plugin hooks of the scheduling service. `haraka` composes them into `HarakaHooks` like the other packages' maps.
 * The inbound pair runs inside the delivery step's `delivered_local` handling, after the mail is stored, so a refused
 * or failed iTIP update never affects delivery.
 */
export interface ImipHooks {
  /** Before sending: change recipients or content; `discard` sends nothing (recipients get 5.3), `reject` fails the write. */
  imip_send: TransformSpec<ImipContext, ImipOutbound, [], 'discard' | 'reject'>
  imip_sent: ObserveSpec<ImipContext, [outbound: ImipOutbound, results: readonly ImipRecipientResult[]]>
  /**
   * Before an incoming message changes a calendar. `accept` applies it even where `dav.ini [scheduling] inbound`
   * would not (a new invitation from a trusted sender); `discard` leaves the calendar untouched. No decision: config.
   */
  imip_receive: DecideSpec<ImipContext, [inbound: ImipInbound], 'accept' | 'discard'>
  imip_received: ObserveSpec<ImipContext, [inbound: ImipInbound, result: ImipInboundResult]>
}
