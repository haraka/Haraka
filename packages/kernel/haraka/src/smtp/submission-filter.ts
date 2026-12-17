import { randomUUID } from 'node:crypto'
import {
  type DecidedBy,
  type Decision,
  type Kernel,
  type ListenerInfo,
  type ListenerName,
  type Logger,
  resolveScope,
  type SessionId,
} from '#core'
import type { SubmissionFilter } from '#core/submission'
import type { HarakaHooks } from '../hooks.ts'
import { v3PartFilter } from '../legacy/body-filters.ts'
import type { BodyBudget, MessageBody, SpoolSettings } from './body.ts'
import { type FilterOutcome, filterBody } from './body-filter.ts'
import { SmtpSession, type SmtpTransaction } from './state.ts'

/** A body filter refused the message (a plugin crash): it must not be sent. */
export class FilterRefused extends Error {
  readonly decision: Decision
  readonly decidedBy: DecidedBy | null
  constructor(decision: Decision, decidedBy: DecidedBy | null) {
    super(`body filter ${decidedBy?.plugin ?? ''} refused the message`)
    this.decision = decision
    this.decidedBy = decidedBy
  }
}

/** v3 plugins' banner and `add_body_filter`s, then the `body_filter` hook, over the transaction's message. */
export async function runBodyFilters(
  kernel: Kernel<HarakaHooks>,
  txn: SmtpTransaction,
  maxBytes: number,
  signal: AbortSignal,
): Promise<FilterOutcome> {
  const v3 = v3PartFilter(txn.legacy)
  const native = kernel.handles('body_filter', txn)
  if (v3 === null && !native) return 'unchanged'
  return filterBody(txn.body as MessageBody, {
    maxBytes,
    signal,
    filters: async (info, part, tree) => {
      const legacy = v3 && (await v3(part, tree))
      if (!native) return legacy
      return async (given) => {
        const bytes = legacy ? await legacy(given) : given
        const out = await kernel.transform('body_filter', txn, bytes, info)
        if (out.decision) throw new FilterRefused(out.decision, out.decidedBy)
        return out.value
      }
    },
  })
}

export interface SubmissionFilterDeps {
  readonly kernel: Kernel<HarakaHooks>
  readonly sessionOf: WeakMap<object, SmtpSession>
  readonly me: string
  readonly maxBytes: number
  readonly spool: SpoolSettings
  readonly bodies: BodyBudget
  readonly legacyServer: Record<string, unknown>
  readonly log: Logger
}

const LISTENER: ListenerInfo = {
  name: 'jmap' as ListenerName,
  protocol: 'smtp',
  host: '127.0.0.1',
  port: 0,
  implicitTls: false,
}

/**
 * The body filters for a message submitted outside SMTP (JMAP EmailSubmission): a transaction of an authenticated,
 * relaying session from this host, which the `body_filter` handlers see as an SMTP submission's. Only the filters
 * run, no other hook. Its listener is `jmap`: a plugin bound to listeners in config/plugins runs here when bound to it.
 */
export function submissionFilter(deps: SubmissionFilterDeps): SubmissionFilter {
  const scope = resolveScope({ listener: LISTENER.name })
  return {
    async filter(submission, signal = new AbortController().signal) {
      const session = new SmtpSession(randomUUID() as SessionId, {
        protocol: 'smtp',
        listener: LISTENER,
        remote: { ip: '127.0.0.1', port: 0 },
        local: { ip: '127.0.0.1', port: 0, host: deps.me },
        proxy: null,
        tls: null,
        scope,
        host: { respond: () => undefined, disconnect: () => undefined },
        server: deps.legacyServer,
      })
      session.auth = submission.auth
      session.setRelaying(true)
      const txn = session.begin()
      deps.sessionOf.set(txn, session)
      txn.mailFrom = submission.mailFrom
      txn.legacy.rcpt_to = Array.from(submission.rcpts)
      const body = txn.startBody(deps.spool, deps.bodies)
      try {
        if (!body.push(submission.message)) return submission.message
        await txn.finishBody()
        const outcome = await runBodyFilters(deps.kernel, txn, deps.maxBytes, signal as AbortSignal)
        if (outcome !== 'rewritten') {
          if (outcome !== 'unchanged')
            deps.log.child({ conn_id: session.id, txn_id: txn.id }).warn(`body filters ${outcome}: sent as submitted`)
          return submission.message
        }
        return await body.bytes()
      } finally {
        await body.dispose()
      }
    },
  }
}
