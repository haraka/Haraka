import type { CoreHooks } from '#core'
import type { MimeBody, MimeNeeds } from '@haraka/message-index'
import type { OutboundHooks } from '#queue'
import type { SmtpHooks, SmtpNeeds } from './smtp/hooks.ts'

export type * from './smtp/hooks.ts'

/**
 * Every hook the MTA fires, composed explicitly (decisions-needed #2). A name two maps define differently is a
 * compile error here. haraka-suite adds its own (`SuiteHooks`); a third-party protocol package composes its own:
 * `definePluginFor<HarakaHooks & MyHooks>()`.
 */
export interface HarakaHooks extends CoreHooks, SmtpHooks<MimeBody>, OutboundHooks {}

/** What a check may declare in `needs`. */
export interface HarakaNeeds extends SmtpNeeds<MimeBody>, MimeNeeds {}
