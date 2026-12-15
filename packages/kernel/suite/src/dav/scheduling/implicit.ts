import type { Cancellable } from 'haraka/core'
import {
  type GroupwareOrigin,
  type GroupwareParser,
  icalendarCodec,
  type ImipRecipientResult,
  type JCal,
} from '#groupware'
import type { DavPrincipal } from '../resource.ts'
import { calAddress, organizerOf, type SchedulingPlan, withSentBy } from './itip.ts'
import { MAX_SCHEDULE_RECIPIENTS, type Scheduler } from './scheduler.ts'

/** Who a write schedules as: the calendar's owner, and the user acting for it when that is someone else. */
export interface SchedulingAs {
  readonly principal: DavPrincipal
  readonly sentBy: DavPrincipal | null
}

/** A user's calendar user addresses (RFC 6638 §2.4.1): their e-mail addresses as `mailto:`. */
export const myAddresses = (principal: Pick<DavPrincipal, 'emails'>): string[] =>
  principal.emails.map((e) => calAddress(`mailto:${e}`))

/** The RFC 5322 From of a user's iTIP messages: the address they take part with, else their first. */
function fromOf(principal: DavPrincipal, plan: SchedulingPlan, ical: JCal | null): string {
  const mine = myAddresses(principal)
  const organizer = ical && organizerOf(ical)?.address
  const used =
    plan.role === 'organizer'
      ? organizer
      : plan.messages[0]?.ical[2]
          .flatMap((c) => c[1])
          .find((p) => p[0] === 'attendee' && mine.includes(calAddress(p[3])))?.[3]
  const address = calAddress(used ?? mine[0] ?? '')
  return address.startsWith('mailto:') ? address.slice(7) : (principal.emails[0] ?? principal.name)
}

/** Whether a plan names more distinct recipients than one scheduling write may reach. */
export const overRecipientCap = (plan: SchedulingPlan): boolean =>
  new Set(plan.messages.flatMap((m) => m.recipients)).size > MAX_SCHEDULE_RECIPIENTS

/**
 * Sends a plan's messages through the scheduler as `principal` (RFC 6638 §3.2) and returns each recipient's
 * SCHEDULE-STATUS. A message the parser refuses is reported 5.1 for its recipients, a plan over the recipient cap
 * 5.3 for all; sending never fails the write.
 */
export async function sendPlan(
  plan: SchedulingPlan,
  ctx: {
    readonly scheduler: Scheduler
    readonly parser: GroupwareParser
    readonly principal: DavPrincipal
    /** A delegate sending for `principal`: SENT-BY on the iTIP data, the delegate as the message's principal. */
    readonly sentBy?: DavPrincipal | null
    readonly origin: GroupwareOrigin
    readonly window: { start: number; end: number }
    readonly signal?: Cancellable
  },
  object: JCal | null,
): Promise<Map<string, string>> {
  const statuses = new Map<string, string>()
  if (overRecipientCap(plan)) {
    for (const m of plan.messages) for (const r of m.recipients) statuses.set(r, '5.3')
    return statuses
  }
  const from = fromOf(ctx.principal, plan, object)
  const sentBy = ctx.sentBy ? calAddress(`mailto:${ctx.sentBy.emails[0] ?? ctx.sentBy.name}`) : null
  for (const m of plan.messages) {
    let results: readonly ImipRecipientResult[]
    try {
      const ical = sentBy ? withSentBy(m.ical, myAddresses(ctx.principal), sentBy) : m.ical
      const parsed = ctx.parser.parseItip(icalendarCodec.serialize(ical), { window: ctx.window })
      results = await ctx.scheduler.send(
        {
          account: ctx.principal.account,
          principal: (ctx.sentBy ?? ctx.principal).id,
          from,
          to: m.recipients,
          message: ctx.scheduler.message(parsed, `mailto:${from}`),
          origin: ctx.origin,
        },
        ctx.signal,
      )
    } catch (err) {
      if (ctx.signal?.aborted) throw err
      results = m.recipients.map((r) => ({ calendarAddress: r, status: '5.1' as const }))
    }
    for (const r of results) statuses.set(r.calendarAddress, r.status)
  }
  return statuses
}
