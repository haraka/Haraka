import { adminBlocklists } from './blocklists.i18n.ts'
import { type BlocklistRow, type BlocklistStatus, onboardText } from './onboard.ts'

/** Listed pairs that are not muted: the banner's lines, red. */
export const blocklistAlerts = (s: BlocklistStatus): BlocklistRow[] =>
  s.results.filter((r) => r.status === 'listed' && r.mutedUntil === null)

export interface AddressBlocklists {
  readonly address: string
  /** The pairs to show: listed, muted, or not answered; each with its row. */
  readonly rows: readonly BlocklistRow[]
  /** Lists that answered "not listed". */
  readonly clean: number
  /** No check of this address has run yet. */
  readonly unchecked: boolean
}

/** Each checked address with what needs a look first, then how many lists have it clean. */
export function blocklistsByAddress(s: BlocklistStatus): AddressBlocklists[] {
  return s.addresses.map((address) => {
    const mine = s.results.filter((r) => r.address === address)
    const rank = (r: BlocklistRow) => (r.status === 'listed' ? (r.mutedUntil === null ? 0 : 1) : 2)
    return {
      address,
      rows: mine.filter((r) => r.status !== 'clean').sort((a, b) => rank(a) - rank(b)),
      clean: mine.filter((r) => r.status === 'clean').length,
      unchecked: mine.length === 0,
    }
  })
}

/** What each answer means: `127.0.0.2 (SBL: …)`, or the code alone. */
export const answerText = (r: BlocklistRow, t?: Parameters<typeof onboardText>[2]): string =>
  r.answers
    .map((a, i) => {
      const meaning = onboardText(r.meaningTexts?.[i], r.meanings[i] ?? '', t)
      return meaning ? `${a} (${meaning})` : a
    })
    .join(', ')

/** Spamhaus answers public resolvers and heavy users with a refusal, not a listing. */
export const usesSpamhausWithoutKey = (s: BlocklistStatus): boolean =>
  !s.dqs && s.lists.some((l) => l.zone === 'zen.spamhaus.org')

const SKIP_REASONS = {
  range: 'skip.range',
  'not an address': 'skip.notAddress',
  'not public': 'skip.notPublic',
} as const

/** Why an address is not checked; a reason the server adds later shows as it is. */
export const skipReasonText = (reason: string): string =>
  Object.hasOwn(SKIP_REASONS, reason) ? adminBlocklists.t(SKIP_REASONS[reason as keyof typeof SKIP_REASONS]) : reason
